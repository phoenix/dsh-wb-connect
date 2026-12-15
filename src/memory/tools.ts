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
  /** Server-side unit id; present so an ambiguous match can be retried by id. */
  readonly id?: string
  readonly text: string
  readonly kind?: string
  readonly project?: string
  readonly machine?: string
  readonly observedAt?: string
}

/** One candidate a brain invalidate could not pin down to a single unit. */
export interface BrainInvalidateCandidate {
  readonly id?: string
  readonly text: string
}

/** What a brain invalidate resolved to. */
export type BrainInvalidateOutcome =
  | { readonly status: 'invalidated'; readonly id?: string; readonly detail: string }
  | { readonly status: 'ambiguous'; readonly candidates: readonly BrainInvalidateCandidate[]; readonly detail: string }
  | { readonly status: 'not_found'; readonly detail: string }
  | { readonly status: 'rejected'; readonly detail: string }

/** What a brain patch resolved to. */
export type BrainPatchOutcome =
  | { readonly status: 'patched'; readonly id?: string; readonly detail: string }
  | { readonly status: 'ambiguous'; readonly candidates: readonly BrainInvalidateCandidate[]; readonly detail: string }
  | { readonly status: 'not_found'; readonly detail: string }
  | { readonly status: 'rejected'; readonly detail: string }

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
  /**
   * Invalidate one knowledge-base entry.
   *
   * `id` wins when present (it is the only unambiguous address); `match` is the
   * entry text or a unique prefix, mirroring hot memory's `locateEntry`.
   * Ambiguity is reported, never guessed: the caller retries with a candidate
   * `id` or a longer unique `match`.
   */
  invalidate(input: {
    match?: string
    id?: string
    section?: string
  }): Promise<BrainInvalidateOutcome>
  /**
   * Rewrite one knowledge-base entry's text in place.
   *
   * Same addressing as {@link invalidate}: `id` wins over `match`; `match` is
   * the entry text or a unique prefix; ambiguity is reported with candidate
   * ids, never guessed. Without this, a brain `patch` could only fall through
   * to `retain` and append a second, contradictory fact.
   */
  patch(input: {
    match?: string
    id?: string
    text: string
  }): Promise<BrainPatchOutcome>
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
  /** Server-side unit id, when a brain invalidate pinned one entry. */
  readonly id?: string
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
  const lines = [
    ...(result.warning === undefined ? [] : [result.warning]),
    `已写入 ${scope} 记忆（${result.length}/${result.limit} 字符）。新内容在下一个会话或恢复的 Agent 生效。`,
    ...(result.nearLimit === undefined ? [] : [result.nearLimit]),
  ]
  return {
    scope,
    status: 'written',
    path: result.path,
    length: result.length,
    limit: result.limit,
    detail: lines.join('\n'),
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
      // Joined with '', so the indented scope list carries its own newlines;
      // without them the three lines collapse into one run-on sentence.
      'scope 决定写进哪个文件：\n',
      '  user —— 跨项目、跨机器都成立的稳定偏好与长期规则（换台机器、换个项目仍适用）；\n',
      '  project —— 当前项目的长期约定；\n',
      '  brain —— 排障结论、决策理由、关键成果等值得长期沉淀的知识；本机相关的公共开发信息（路径、盘符、已装工具、环境差异）也进 brain 并带 machine 标签，按需召回、不占热记忆额度。\n',
      'section 只在 scope=user/project 时必填：本地热记忆的章节名（如 用户偏好、项目约定、排障结论；新建一个即可）；patch/invalidate 用条目所在章节的标题。scope=brain 没有章节概念，不要传。\n',
      '纠正或忘记必须用 patch/invalidate 并给出 match，指向已有条目，不要追加一条相反的说法。\n',
      'scope=brain 的 patch/invalidate 都按原文或唯一前缀定位知识库条目（id 优先、更精确）；多命中时返回候选原文与 id，选定一条用 id 重试，不要把刚写入的更正当成删除。\n',
      // The machine field's rule has to be stated here, not only in its own
      // parameter doc: the model decides scope and machine together, and a
      // parameter hint alone left it to discover the field. It also has to match
      // what the code actually does, or the model reasons from a wrong model.
      // Only brain writes reach the knowledge base, and only there does a tag
      // exist; user/project writes are local files whose location already says
      // which machine they live on.
      'machine 字段只对 scope=brain 有意义（只有 brain 写进知识库做标签）：事实本身只对某台机器成立时才填；\n',
      '  通用结论、跨机器都成立的做法一律不填——盖了机器名会让人以为它只适用那台机器。\n',
      '  本机事实不要因为“文件就在本机”而写进 user：user 每会话都会注入，额度只留给跨场景都值钱的偏好。\n',
      // Mechanics only. The budget is a failure mode the caller hits mid-write,
      // and the composition rules are injected as 【日志和记忆提炼规则】.
      'user 上限 2200、project 上限 4000 字符（按字符不按字节）；超限整批写入被拒，不会部分写入。',
      '写什么、怎么写短见注入的【日志和记忆提炼规则】。',
    ].join(''),
    parameters: {
      operation: { type: 'string', enum: OPERATION_VALUES, required: true, description: 'add 新增、patch 纠正、invalidate 忘记' },
      scope: { type: 'string', enum: SCOPE_VALUES, required: true, description: '记忆归属的作用域' },
      section: { type: 'string', description: '章节名，例如 用户偏好、项目约定、排障结论。scope=user/project 必填；scope=brain 没有章节，不要传' },
      text: { type: 'string', description: '要写入或替换成的内容' },
      match: { type: 'string', description: 'patch/invalidate 时用于定位已有条目的原文或唯一前缀' },
      id: { type: 'string', description: '仅 scope=brain 的 patch/invalidate：上次多命中返回的条目 id，指定那一条；优先于 match' },
      kind: { type: 'string', description: '知识类型，例如 decision、lesson、outcome' },
      evidence: { type: 'string', description: '简要依据' },
      machine: {
        type: 'string',
        description: '仅 scope=brain 时使用：这条知识只对某台机器成立才填机器名（如 家里机/公司机）；通用知识不要填',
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
          id: { type: 'string' },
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
          const match = (args.match ?? '').trim()
          const id = (args.id ?? '').trim()
          if (match === '' && id === '') {
            return {
              scope,
              status: 'rejected',
              detail: 'brain invalidate 需要 match（已有条目原文或唯一前缀）或 id（上次多命中返回的条目 id）。',
            } satisfies UpdateOutput
          }
          const outcome = await deps.brain.invalidate({
            ...(id === '' ? {} : { id }),
            ...(match === '' ? {} : { match }),
            ...(args.section === undefined ? {} : { section: args.section }),
          })
          if (outcome.status === 'invalidated') {
            return {
              scope,
              status: 'written',
              ...(outcome.id === undefined ? {} : { id: outcome.id }),
              detail: outcome.detail,
            } satisfies UpdateOutput
          }
          return {
            scope,
            status: 'rejected',
            detail: outcome.detail,
          } satisfies UpdateOutput
        }
        if (operation === 'patch') {
          const text = (args.text ?? '').trim()
          const match = (args.match ?? '').trim()
          const id = (args.id ?? '').trim()
          if (text === '') {
            return {
              scope,
              status: 'rejected',
              detail: 'brain patch 需要 text（改写后的内容）。',
            } satisfies UpdateOutput
          }
          if (match === '' && id === '') {
            return {
              scope,
              status: 'rejected',
              detail: 'brain patch 需要 match（已有条目原文或唯一前缀）或 id（上次多命中返回的条目 id）。',
            } satisfies UpdateOutput
          }
          const outcome = await deps.brain.patch({
            ...(id === '' ? {} : { id }),
            ...(match === '' ? {} : { match }),
            text,
          })
          if (outcome.status === 'patched') {
            return {
              scope,
              status: 'written',
              ...(outcome.id === undefined ? {} : { id: outcome.id }),
              detail: outcome.detail,
            } satisfies UpdateOutput
          }
          return {
            scope,
            status: 'rejected',
            detail: outcome.detail,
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
      const section = (args.section ?? '').trim()
      if (section === '') {
        // Recover in one round trip: name the sections that already exist, so
        // the model does not have to guess or retry blind.
        const existing = deps.store.readSync(hotScope).document.sections.map(s => s.title)
        throw new Error(
          `scope=${scope} 的 memory_update 需要 section（章节名）。`
          + (existing.length === 0 ? '当前还没有章节，可直接起一个新章节名。' : `现有章节：${existing.join('、')}；也可以起一个新章节名。`),
        )
      }
      const op = toOperation(operation, section, args.text, args.match)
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
                id: { type: 'string' },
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
        const id = hit.id === undefined ? '' : ` [${hit.id}]`
        return `${index + 1}. ${hit.text}${id}${tags.length === 0 ? '' : `（${tags.join(' / ')}）`}`
      })
      return {
        available: true,
        detail: `召回 ${hits.length} 条：\n${lines.join('\n')}`,
        hits: hits.map(hit => ({
          ...(hit.id === undefined ? {} : { id: hit.id }),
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
      'action=write：完成实质工作后、给最终答复之前追加一条。title 必填，body 可省。',
      '正文超过字符上限会被截断，并在返回里说明；公共的写作标准见注入的【日志和记忆提炼规则】。',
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
