/**
 * The model-facing memory tools.
 *
 * The surface is deliberately small: one writer for explicit remember / correct
 * / forget, and one reader for distilled cold facts. Descriptions state when to
 * use each so the model does not reach for the wrong layer, and no tool silently
 * pretends an asynchronous write already happened.
 *
 * A third tool, `session_search`, is implemented here but not registered — see
 * {@link registerMemoryTools} for why and how to restore it.
 *
 * @module memory/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { MemoryOperation, MemoryScope, MemoryWriteResult } from './hot-store.ts'
import type { MemoryLogger } from './plugin.ts'
import type { HotStore } from './hot-store.ts'

/** Scope names the model may pass, mapped onto the hot store's scopes. */
const SCOPE_VALUES = ['user', 'machine', 'project', 'cold'] as const

/** Scope literal accepted from the model. */
type ToolScope = (typeof SCOPE_VALUES)[number]

/** Operation names the model may pass. */
const OPERATION_VALUES = ['add', 'patch', 'invalidate'] as const

/** Operation literal accepted from the model. */
type ToolOperation = (typeof OPERATION_VALUES)[number]

/** One cold-memory hit, as this plugin reports it. */
export interface ColdMemoryHit {
  readonly text: string
  readonly kind?: string
  readonly project?: string
  readonly machine?: string
  readonly observedAt?: string
}

/** The cold-memory port. Absent when Hindsight is not configured. */
export interface ColdMemoryPort {
  recall(input: {
    query: string
    includeOtherProjects?: boolean
    budget: 'mid'
    maxTokens: number
  }): Promise<readonly ColdMemoryHit[]>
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
  readonly cold?: ColdMemoryPort | undefined
  readonly history?: HistoryPort | undefined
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
 * @returns the hot store scope, or undefined for cold memory.
 */
function hotScopeOf(scope: ToolScope): MemoryScope | undefined {
  return scope === 'cold' ? undefined : scope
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
      'scope=user 用于跨项目的稳定偏好；scope=machine 用于只在本机成立的环境事实（必须给 machine）；',
      'scope=project 用于当前项目的长期约定；scope=cold 用于历史事件、排障结论等需要语义检索的内容。',
      '纠正或忘记必须用 patch/invalidate 并给出 match，指向已有条目，不要追加一条相反的说法。',
      '当前项目或当前文件能直接查到的内容不要写入。',
    ].join(''),
    parameters: {
      operation: { type: 'string', enum: OPERATION_VALUES, required: true, description: 'add 新增、patch 纠正、invalidate 忘记' },
      scope: { type: 'string', enum: SCOPE_VALUES, required: true, description: '记忆归属的作用域' },
      section: { type: 'string', required: true, description: '章节名，例如 用户偏好、项目约定、排障结论' },
      text: { type: 'string', description: '要写入或替换成的内容' },
      match: { type: 'string', description: 'patch/invalidate 时用于定位已有条目的原文或唯一前缀' },
      machine: { type: 'string', description: 'scope=machine 或冷记忆里的机器事实填写，例如 公司机' },
      kind: { type: 'string', description: '冷记忆类型，例如 decision、lesson、outcome' },
      evidence: { type: 'string', description: '冷记忆的简要依据' },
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
      if (scope === 'cold') {
        if (deps.cold === undefined) {
          return {
            scope,
            status: 'rejected',
            detail: '冷记忆未启用：未配置 Hindsight。本次没有写入远端，请在配置后重试。',
          } satisfies UpdateOutput
        }
        if (operation === 'invalidate') {
          return {
            scope,
            status: 'rejected',
            detail: '冷记忆不支持按原文直接忘记；请在 Hindsight 侧管理该条目。',
          } satisfies UpdateOutput
        }
        const outcome = await deps.cold.retain({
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
      '检索已沉淀的冷记忆（决策、排障结论、成果）。',
      '用户问“以前怎么定的/之前遇到类似问题怎么办”时使用；当前代码和文件能回答的问题不要用它。',
      '默认只查当前项目和当前机器；需要跨项目时显式开启。',
      '返回空不代表历史上没有发生：可换更长关键词再试，或向用户索取相关会话信息。',
    ].join(''),
    parameters: {
      query: { type: 'string', required: true, description: '检索问题，写成自包含的一句话' },
      includeOtherProjects: { type: 'boolean', description: '是否允许返回其他项目的事实，默认否' },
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
      if (deps.cold === undefined) {
        return {
          available: false,
          detail: '冷记忆未启用（未配置 Hindsight）。本地热记忆已自动注入，无需检索。',
          hits: [],
        }
      }
      const hits = await deps.cold.recall({
        query: args.query,
        budget: 'mid',
        maxTokens: 1024,
        ...(args.includeOtherProjects === undefined ? {} : { includeOtherProjects: args.includeOtherProjects }),
      })
      if (hits.length === 0) {
        return { available: true, detail: '冷记忆没有命中。可换更长关键词再试，或向用户索取相关的会话或文件信息。', hits: [] }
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
 * `sessionSearchTool` is deliberately NOT registered. Its backend,
 * `ctx.sessionQuery`, reaches this machine with `openAt: 'never'`, so keyword
 * search fails with `SESSION_QUERY_SEARCH_DISABLED`; and even when enabled the
 * `unicode61` tokenizer treats each run of Chinese between punctuation as one
 * token, so Chinese queries match nothing short of the exact full span. A tool
 * that cannot answer the question it advertises is worse than no tool: the model
 * retries a dead end. Semantic recall covers the same intent and reads Chinese
 * correctly.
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
}

export { OPERATION_VALUES, SCOPE_VALUES }
