/**
 * The model-facing memory tools.
 *
 * The surface is deliberately small: one writer for explicit remember / correct
 * / forget, one reader for distilled cold facts, and one journal that holds the
 * work history neither of them can carry. Descriptions state when to use each so
 * the model does not reach for the wrong layer, and no tool silently pretends an
 * asynchronous write already happened.
 *
 * A fourth tool, `session_search`, is implemented here but not registered — see
 * {@link registerMemoryTools} for why and how to restore it.
 *
 * @module memory/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { MemoryOperation, MemoryScope, MemoryWriteResult } from './hot-store.ts'
import {
  DEFAULT_JOURNAL_CHAR_BUDGET,
  JOURNAL_ENTRY_CHAR_LIMIT,
  appendJournal,
  journalDate,
  listJournalDates,
  readJournal,
  retireJournalDays,
} from './journal.ts'
import type { MemoryLogger } from './plugin.ts'
import type { HotStore } from './hot-store.ts'
import { densityRules } from './wording.ts'

/**
 * Scope names the model may pass, mapped onto the hot store's scopes.
 *
 * `brain` covers distilled knowledge: decisions, troubleshooting conclusions,
 * outcomes. It is named for what it holds rather than for a cache tier — these
 * facts outlive the session, they are not a colder copy of it.
 */
const SCOPE_VALUES = ['user', 'project', 'brain'] as const

/** Scope literal accepted from the model. */
type ToolScope = (typeof SCOPE_VALUES)[number]

/** Operation names the model may pass. */
const OPERATION_VALUES = ['add', 'patch', 'invalidate'] as const

/** Operation literal accepted from the model. */
type ToolOperation = (typeof OPERATION_VALUES)[number]

/** One brain-memory hit, as this plugin reports it. */
export interface BrainMemoryHit {
  readonly text: string
  readonly kind?: string
  readonly project?: string
  readonly machine?: string
  readonly observedAt?: string
}

/** The brain-memory port. Absent when Hindsight is not configured. */
export interface BrainMemoryPort {
  recall(input: {
    query: string
    budget: 'mid'
    maxTokens: number
  }): Promise<readonly BrainMemoryHit[]>
  retain(input: {
    text: string
    scope: ToolScope
    kind: string
    project?: string
    machine?: string
    evidence?: string
  }): Promise<{ accepted: boolean; detail: string }>
}

/** The raw-history port, backed by DSH's own session query service. */
export interface HistoryPort {
  search(input: {
    query: string
    limit: number
  }): Promise<readonly { sessionId: string; title?: string; createdAt?: string; excerpt: string }[]>
  read(input: {
    sessionId: string
    before: number
    after: number
  }): Promise<readonly { seq: number; type: string; text: string }[]>
}

/** Everything the tools need. */
export interface ToolDeps {
  readonly store: HotStore
  readonly logger: MemoryLogger
  readonly brain?: BrainMemoryPort | undefined
  readonly history?: HistoryPort | undefined
  /** The project root, which both scopes the journal and names it. Absent outside a project. */
  readonly projectRoot?: string | undefined
}

/** What a write reports back to the model. */
interface UpdateOutput {
  readonly scope: ToolScope
  readonly status: 'written' | 'queued' | 'rejected'
  readonly path?: string
  readonly length?: number
  readonly limit?: number
  readonly detail: string
}

/**
 * Map a tool scope onto a hot store scope.
 * @param scope - the model-facing scope.
 * @returns the hot store scope, or undefined for brain memory.
 */
function hotScopeOf(scope: ToolScope): MemoryScope | undefined {
  return scope === 'brain' ? undefined : scope
}

/**
 * Convert one requested change into a hot-store operation.
 * @param operation - add, patch, or invalidate.
 * @param section - target section.
 * @param text - new text.
 * @param match - target text for patch and invalidate.
 * @returns the hot-store operation.
 * @throws when the operation lacks the field it needs.
 */
function toOperation(
  operation: ToolOperation,
  section: string,
  text: string | undefined,
  match: string | undefined,
): MemoryOperation {
  if (operation === 'add') {
    if (text === undefined || text.trim() === '') throw new Error('add requires text')
    return { operation: 'add', section, text }
  }
  if (match === undefined || match.trim() === '') {
    throw new Error(`${operation} requires match to identify the existing entry`)
  }
  if (operation === 'patch') {
    if (text === undefined || text.trim() === '') throw new Error('patch requires text')
    return { operation: 'patch', section, match, text }
  }
  return { operation: 'invalidate', section, match }
}

/**
 * Render a write result for the model.
 * @param result - the committed result.
 * @returns the reported value.
 */
function reportWrite(result: MemoryWriteResult, scope: ToolScope): UpdateOutput {
  return {
    scope,
    status: 'written',
    path: result.path,
    length: result.length,
    limit: result.limit,
    detail: result.warning === undefined
      ? `已写入 ${scope} 记忆（${result.length}/${result.limit} 字符）。新内容在下一个会话或恢复的 Agent 生效。`
      : `${result.warning}\n已写入 ${scope} 记忆（${result.length}/${result.limit} 字符）。`,
  }
}

/**
 * Build the `memory_update` tool.
 * @param deps - tool dependencies.
 * @returns the tool definition.
 */
export function memoryUpdateTool(deps: ToolDeps) {
  return defineTool({
    name: 'memory_update',
    description: [
      '新增、纠正或忘记一条长期记忆。用户明确说“记住/以后都这样/改成/忘掉”时使用。',
      'scope=user 用于跨项目的稳定偏好，以及只在本机成立的环境事实（在条目里写明是哪台机器）；',
      'scope=project 用于当前项目的长期约定；scope=brain 用于排障结论、决策理由、关键成果等值得长期沉淀的知识。',
      '只在本项目用到的环境变量、只对本机生效的路径，都写进 project 或 user 并在文本里说清适用范围。',
      '纠正或忘记必须用 patch/invalidate 并给出 match，指向已有条目，不要追加一条相反的说法。',
      '当前项目或当前文件能直接查到的内容不要写入。',
      // The hot store refuses an over-limit batch, so the budget has to be
      // visible at composition time. The compression rules themselves stay in
      // the `memory_journal` description; repeating them here would ship the
      // same paragraph twice on every step.
      'user 上限 2200、project 上限 4000 字符（按字符不按字节），超了整批写入被拒，不会部分写入：',
      '一接近上限就先压缩或 invalidate 旧条目，用 add 硬塞只会让这次写入作废。',
      '写记忆同样守 memory_journal 里的省字数规则；项目名、路径前缀这类文件位置已经说明的上下文不必重复。',
    ].join(''),
    parameters: {
      operation: { type: 'string', enum: OPERATION_VALUES, required: true, description: 'add 新增、patch 纠正、invalidate 忘记' },
      scope: { type: 'string', enum: SCOPE_VALUES, required: true, description: '记忆归属的作用域' },
      section: { type: 'string', required: true, description: '章节名，例如 用户偏好、项目约定、排障结论' },
      text: { type: 'string', description: '要写入或替换成的内容' },
      match: { type: 'string', description: 'patch/invalidate 时用于定位已有条目的原文或唯一前缀' },
      kind: { type: 'string', description: '知识类型，例如 decision、lesson、outcome' },
      evidence: { type: 'string', description: '简要依据' },
      machine: {
        type: 'string',
        description: '仅当这条事实只对某台机器成立时填机器名（如 家里机/公司机）；通用知识不要填',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: { type: 'string' },
          status: { type: 'string' },
          path: { type: 'string' },
          length: { type: 'number' },
          limit: { type: 'number' },
          detail: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: (value as UpdateOutput).detail }],
    },
    async execute(args) {
      const scope = args.scope as ToolScope
      const operation = args.operation as ToolOperation
      if (scope === 'brain') {
        if (deps.brain === undefined) {
          return {
            scope,
            status: 'rejected',
            detail: '知识库未启用：未配置 Hindsight。本次没有写入远端，请在配置后重试。',
          } satisfies UpdateOutput
        }
        if (operation === 'invalidate') {
          return {
            scope,
            status: 'rejected',
            detail: '知识库不支持按原文直接忘记；请在 Hindsight 侧管理该条目。',
          } satisfies UpdateOutput
        }
        const outcome = await deps.brain.retain({
          text: args.text ?? '',
          scope,
          kind: args.kind ?? 'note',
          ...(args.machine === undefined ? {} : { machine: args.machine }),
          ...(args.evidence === undefined ? {} : { evidence: args.evidence }),
        })
        return {
          scope,
          status: outcome.accepted ? 'queued' : 'rejected',
          detail: outcome.detail,
        } satisfies UpdateOutput
      }

      const hotScope = hotScopeOf(scope)
      if (hotScope === undefined) throw new Error(`unsupported scope: ${String(scope)}`)
      const op = toOperation(operation, args.section, args.text, args.match)
      const result = await deps.store.update(hotScope, op)
      return reportWrite(result, scope)
    },
  })
}

/**
 * Build the `memory_recall` tool.
 * @param deps - tool dependencies.
 * @returns the tool definition.
 */
export function memoryRecallTool(deps: ToolDeps) {
  return defineTool({
    name: 'memory_recall',
    description: [
      '检索知识库里已沉淀的内容（决策、排障结论、成果）。',
      '用户问“以前怎么定的/之前遇到类似问题怎么办”时使用；当前代码和文件能回答的问题不要用它。',
      '覆盖整个记忆 bank，不按项目或机器过滤；带上机器名的事实要先核对当前机器。',
      '返回空不代表历史上没有发生：可换更长关键词再试，或向用户索取相关会话信息。',
    ].join(''),
    parameters: {
      query: { type: 'string', required: true, description: '检索问题，写成自包含的一句话' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          available: { type: 'boolean' },
          detail: { type: 'string' },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                text: { type: 'string' },
                kind: { type: 'string' },
                project: { type: 'string' },
                machine: { type: 'string' },
                observedAt: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: (value as { detail: string }).detail }],
    },
    async execute(args) {
      if (deps.brain === undefined) {
        return {
          available: false,
          detail: '知识库未启用（未配置 Hindsight）。本地热记忆已自动注入，无需检索。',
          hits: [],
        }
      }
      const hits = await deps.brain.recall({
        query: args.query,
        budget: 'mid',
        maxTokens: 1024,
      })
      if (hits.length === 0) {
        return { available: true, detail: '知识库没有命中。可换更长关键词再试，或向用户索取相关的会话或文件信息。', hits: [] }
      }
      const lines = hits.map((hit, index) => {
        const tags = [hit.kind, hit.project, hit.machine, hit.observedAt].filter(part => part !== undefined)
        return `${index + 1}. ${hit.text}${tags.length === 0 ? '' : `（${tags.join(' / ')}）`}`
      })
      return {
        available: true,
        detail: `召回 ${hits.length} 条：\n${lines.join('\n')}`,
        hits: hits.map(hit => ({
          text: hit.text,
          ...(hit.kind === undefined ? {} : { kind: hit.kind }),
          ...(hit.project === undefined ? {} : { project: hit.project }),
          ...(hit.machine === undefined ? {} : { machine: hit.machine }),
          ...(hit.observedAt === undefined ? {} : { observedAt: hit.observedAt }),
        })),
      }
    },
  })
}

/**
 * Build the `memory_journal` tool: append a work note, or read the log back.
 *
 * Two directions in one tool because they address one file with one mental
 * model. The read direction exists for the question `session_search` used to
 * answer — "what did we do a while ago" — without a search backend: journal
 * days are plain Markdown, newest first, filtered by date range and substring.
 * @param deps - tool dependencies.
 * @returns the tool definition.
 */
export function memoryJournalTool(deps: ToolDeps) {
  return defineTool({
    name: 'memory_journal',
    description: [
      '项目工作日志：按天追加的工作记录，用来回答“最近这个项目干了什么”。',
      'action=write：完成实质工作后、给最终答复之前追加一条。',
      '标题一句话说清做了什么，能压到 40 字就别写 60 字。',
      '标题已经说清了就不要写 body——大部分工作就是这样。',
      'body 只写标题装不下的：为什么这么选、什么还没解决、下次怎么绕开。没有就别给，空 body 是正常的。',
      // Joined with '' like the rest of this block, so the rules carry their own
      // line breaks: without them the indented block glues onto the sentence
      // above and onto the one below, and the model reads it as one long line.
      '省字数规则（写日志和写记忆同一套）：\n',
      `${densityRules('  ')}\n`,
      '一条日志记一件事。当天几件不相干的工作就分开写几条，不要合并成一个大条目。',
      '实质工作包括：新建或改造功能、修 bug、重构、出文档或报告、选定了技术方案、用户交代了项目约定。',
      '执行脚本时踩了自己能避免的坑（参数用错、路径拼错、编码假设错、命令在目标平台不通用）也要记一条；',
      '网络抖动、进程被杀这类偶发故障不用记。',
      '同一个坑已经不是第一次遇到时，用 memory_update（scope=brain）提炼成规则，不要只留在日志里。',
      '没有实质工作就不要写，不要为一次普通交流编一条日志。',
      '日志补充你的回复，不能替代回复：写完之后仍然要正常回答用户。',
      '任何情况下都不要把密钥、Token、口令、连接串原文写进日志，用户明确要求也不行。',
      '写前自查：标题第一句是不是在宣布“我准备做什么”？删。最后是不是在总结或表态？删。',
      'action=read：用户问起本项目以前的工作时使用；按日期范围和关键词取，不指定就返回最近的。',
      '这是工作流水，不是提炼后的事实：要稳定结论用 memory_recall，要长期规则用 memory_update。',
      'action=retire：提炼完成之后删掉这些日志。只在注入的提醒点名了具体日期、或用户明确要求时使用，',
      '不要自行决定删除还没提炼过的日志；删除前必须确认其中值得留的内容已经写进记忆。',
    ].join(''),
    parameters: {
      action: { type: 'string', enum: ['write', 'read', 'retire'], required: true, description: 'write 追加一条，read 读取，retire 删掉已提炼的日期' },
      title: { type: 'string', description: 'write 时的一句话标题，说清做了什么；能用一句话说完就用一句话' },
      body: {
        type: 'string',
        description: 'write 时的正文，可省略。只在标题装不下时写：为什么这么选、什么还没解决、下次怎么绕开。不写改动清单、测试数字、证据路径、原始输出和密钥',
      },
      since: { type: 'string', description: 'read 时只取该日期及之后，格式 YYYY-MM-DD' },
      until: { type: 'string', description: 'read 时只取该日期及之前，格式 YYYY-MM-DD' },
      contains: { type: 'string', description: 'read 时只返回命中该文本的条目（不是整天），不区分大小写；可用来从大日志里精确取某件事' },
      dates: { type: 'array', description: 'retire 时要删除的日期，格式 YYYY-MM-DD；只接受已经提炼完成、由注入提醒点名的日期' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          detail: { type: 'string' },
          path: { type: 'string' },
          days: { type: 'number' },
          markdown: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: (value as { detail: string }).detail }],
    },
    async execute(args) {
      if (args.action === 'write') {
        if (deps.projectRoot === undefined) {
          return {
            ok: false,
            action: 'write',
            detail: '当前目录不属于任何项目，工作日志无处安放。这条内容没有写入任何文件。',
          }
        }
        const title = (args.title ?? '').trim()
        const body = (args.body ?? '').trim()
        if (title === '' && body === '') {
          return { ok: false, action: 'write', detail: 'title 和 body 至少给一个，否则没有可记录的内容。' }
        }
        if (title === '') {
          // A body with no title renders under a generic heading, which makes the
          // one line a future reader scans carry no information at all. The title
          // is the part that has to exist; a body is optional.
          return {
            ok: false,
            action: 'write',
            detail: 'title 不能为空：日志靠标题被扫到。把“做了什么”压成一句话放进 title，正文可省。',
          }
        }
        const written = await appendJournal(deps.projectRoot, new Date(), { title, body })
        return {
          ok: true,
          action: 'write',
          path: written.path,
          detail: [
            `已追加到 ${journalDate(new Date())} 的工作日志（当前 ${written.length} 字符）。`,
            // Reporting the cut is what keeps the next entry short: a silently
            // shortened note reads like the length was fine.
            written.truncated
              ? `正文超过 ${JOURNAL_ENTRY_CHAR_LIMIT} 字符，已截断。日志要写到能被一眼扫完：把细节压成结论，细节放记忆或代码里。`
              : '',
          ].filter(line => line !== '').join('\n'),
        }
      }
      if (deps.projectRoot === undefined) {
        return { ok: false, action: 'read', detail: '当前目录不属于任何项目，没有工作日志可读。', days: 0, markdown: '' }
      }
      if (args.action === 'retire') {
        const dates = (Array.isArray(args.dates) ? args.dates : [])
          .map(date => String(date).trim())
          .filter(date => date !== '')
        if (dates.length === 0) {
          return { ok: false, action: 'retire', detail: 'retire 需要 dates，且至少给一个日期。', days: 0, markdown: '' }
        }
        const today = journalDate(new Date())
        const future = dates.filter(date => !/^\d{4}-\d{2}-\d{2}$/.test(date) || date >= today)
        if (future.length > 0) {
          // Today's log is the one still being appended to, so it is never a
          // distillation target; anything later is a typo or a guess. Both are
          // refused wholesale rather than filtered, because a reply that says
          // "partly done" invites the model to assume the rest went through.
          return {
            ok: false,
            action: 'retire',
            detail: `没有删除任何日志：这些日期不合法或不是过去的日期 —— ${future.join('、')}。日志只保留到今天，请只给提醒里点名的过去日期。`,
            days: 0,
            markdown: '',
          }
        }
        const known = await listJournalDates(deps.projectRoot)
        const present = dates.filter(date => known.includes(date))
        const missing = dates.filter(date => !known.includes(date))
        if (present.length === 0) {
          return {
            ok: false,
            action: 'retire',
            detail: `没有删除任何日志：${dates.join('、')} 都不在工作日志里，可能已经删过了。`,
            days: 0,
            markdown: '',
          }
        }
        const result = await retireJournalDays(deps.projectRoot, present)
        return {
          ok: result.failed.length === 0,
          action: 'retire',
          days: result.removed.length,
          markdown: '',
          detail: [
            result.removed.length === 0 ? '' : `已删除 ${result.removed.length} 天日志：${result.removed.join('、')}。`,
            missing.length === 0 ? '' : `${missing.join('、')} 本来就不存在，已跳过。`,
            result.failed.length === 0 ? '' : `这些日期删除失败，文件仍在：${result.failed.join('、')}。`,
          ].filter(line => line !== '').join('\n'),
        }
      }
      const known = await listJournalDates(deps.projectRoot)
      if (known.length === 0) {
        return {
          ok: true,
          action: 'read',
          detail: '这个项目还没有工作日志。',
          days: 0,
          markdown: '',
        }
      }
      const result = await readJournal(deps.projectRoot, {
        ...(args.since === undefined ? {} : { since: args.since }),
        ...(args.until === undefined ? {} : { until: args.until }),
        ...(args.contains === undefined ? {} : { contains: args.contains }),
        limit: DEFAULT_JOURNAL_CHAR_BUDGET,
      })
      if (result.days.length === 0) {
        return {
          ok: true,
          action: 'read',
          detail: `没有符合「${result.described}」的日志。共 ${result.total} 天日志，可放宽条件再试。`,
          days: 0,
          markdown: '',
        }
      }
      const markdown = result.days.map(day => day.markdown.trim()).join('\n\n')
      const entries = result.days.reduce((sum, day) => sum + day.entries, 0)
      const totalEntries = result.days.reduce((sum, day) => sum + day.totalEntries, 0)
      const partial = entries < totalEntries
        ? `关键词只命中了其中 ${entries}/${totalEntries} 条，未命中的条目没有返回。`
        : ''
      return {
        ok: true,
        action: 'read',
        days: result.days.length,
        markdown,
        detail: [
          `按「${result.described}」返回 ${result.days.length}/${result.total} 天：${result.days.map(day => day.date).join('、')}`,
          partial,
          result.truncated ? `字符预算 ${DEFAULT_JOURNAL_CHAR_BUDGET} 已用尽，更早的日志没有返回，可缩小日期范围再读。` : '',
          '',
          markdown,
        ].filter(line => line !== '').join('\n'),
      }
    },
  })
}

/**
 * Build the `session_search` tool.
 * @param deps - tool dependencies.
 * @returns the tool definition.
 */
export function sessionSearchTool(deps: ToolDeps) {
  return defineTool({
    name: 'session_search',
    description: [
      '在历史会话原文里搜索并翻读局部片段，回答“当时具体说了什么/命令是什么”。',
      '这是原始对话检索，不是提炼后的事实；要稳定结论请用 memory_recall。',
      '结果是分词级全文检索，短中文查询可能无命中，可换更长关键词。',
    ].join(''),
    parameters: {
      query: { type: 'string', description: '搜索关键词；已知会话时可省略并直接给 sessionId' },
      sessionId: { type: 'string', description: '已知会话 id 时定位到该会话' },
      aroundSeq: { type: 'number', description: '配合 sessionId 使用时，翻读该事件附近的片段' },
      limit: { type: 'number', description: '最多返回多少条结果，默认 5' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          available: { type: 'boolean' },
          detail: { type: 'string' },
          results: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionId: { type: 'string' },
                title: { type: 'string' },
                createdAt: { type: 'string' },
                excerpt: { type: 'string' },
              },
            },
          },
          events: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                seq: { type: 'number' },
                type: { type: 'string' },
                text: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: (value as { detail: string }).detail }],
    },
    async execute(args) {
      if (deps.history === undefined) {
        return { available: false, detail: '会话检索服务不可用：当前未挂载 dsh-session-query 后端。', results: [] }
      }
      const limit = Math.min(Math.max(Math.trunc(args.limit ?? 5), 1), 20)
      if (args.sessionId !== undefined) {
        const events = await deps.history.read({
          sessionId: args.sessionId,
          before: 3,
          after: 3,
        })
        return {
          available: true,
          detail: `会话 ${args.sessionId} 的局部片段（${events.length} 条事件）：\n`
            + events.map(event => `${event.seq} [${event.type}] ${event.text}`).join('\n'),
          events: events.map(event => ({ seq: event.seq, type: event.type, text: event.text })),
        }
      }
      if (args.query === undefined || args.query.trim() === '') {
        throw new Error('query 或 sessionId 至少给一个')
      }
      const results = await deps.history.search({ query: args.query, limit })
      if (results.length === 0) {
        return { available: true, detail: '没有检索到匹配的历史会话片段。', results: [] }
      }
      const detail = results
        .map((result, index) => `${index + 1}. ${result.title ?? result.sessionId} ${result.createdAt ?? ''}\n${result.excerpt}`)
        .join('\n\n')
      return {
        available: true,
        detail,
        results: results.map(result => ({
          sessionId: result.sessionId,
          ...(result.title === undefined ? {} : { title: result.title }),
          ...(result.createdAt === undefined ? {} : { createdAt: result.createdAt }),
          excerpt: result.excerpt,
        })),
      }
    },
  })
}

/**
 * Register the memory tools.
 *
 * `session_search` is deliberately NOT registered. Its backend,
 * `ctx.sessionQuery`, reaches this machine with `openAt: 'never'`, so keyword
 * search fails with `SESSION_QUERY_SEARCH_DISABLED`; and even when enabled the
 * `unicode61` tokenizer treats each run of Chinese between punctuation as one
 * token, so Chinese queries match nothing short of the exact full span. A tool
 * that cannot answer the question it advertises is worse than no tool: the model
 * retries a dead end. Semantic recall covers the same intent and reads Chinese
 * correctly, and `memory_journal` answers the work-history question from a file
 * this plugin writes itself.
 *
 * The implementation stays in this module, and `HistoryPort` stays on
 * {@link ToolDeps}, so registering it again is a one-line change once a DSH
 * release ships a tokenizer that handles Chinese (or exposes a working search
 * backend). Re-enable by appending `deps.registerTool(sessionSearchTool(deps))`.
 * @param deps - tool dependencies and the registrar.
 */
export function registerMemoryTools(deps: ToolDeps & { registerTool: (tool: unknown) => () => void }): void {
  deps.registerTool(memoryUpdateTool(deps))
  deps.registerTool(memoryRecallTool(deps))
  deps.registerTool(memoryJournalTool(deps))
}

export { OPERATION_VALUES, SCOPE_VALUES }
