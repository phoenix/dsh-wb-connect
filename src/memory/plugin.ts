/**
 * The Cordis row for memory orchestration.
 *
 * Wiring, in the order the design fixes it:
 *
 * 1. `agent/created` (which also covers resume) resolves the project, reads the
 *    three hot scopes once, and registers one frozen prompt section plus the
 *    three tools scoped to that Agent.
 * 2. `agent/turn-stopping` decides — for free — whether the turn earned an
 *    extraction; only then is the bounded extractor called, and its result never
 *    re-enters the conversation.
 *
 * Nothing here depends on the WorkBuddy connector: this file never imports its
 * credentials, upstream client, or UI, and a failure in this row cannot stop the
 * model provider from registering.
 *
 * @module memory/plugin
 */

import { homedir, hostname } from 'node:os'
import { basename, join } from 'node:path'
import { readFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_PROJECT_CHAR_LIMIT,
  DEFAULT_USER_CHAR_LIMIT,
  HotStore,
  readMachineName,
  renderHotMemory,
  type MemoryScope,
  type MemorySnapshot,
} from './hot-store.ts'
import { resolveProjectRoot, isGitIgnored, isInsideGitWorkTree, PROJECT_MEMORY_DIR } from './project-identity.ts'
import {
  DEFAULT_JOURNAL_RETENTION_DAYS,
  journalIndexSync,
  type JournalIndex,
} from './journal.ts'
import { registerMemoryTools } from './tools.ts'
import type { BrainMemoryPort, HistoryPort } from './tools.ts'
import { distillationRules } from './wording.ts'
import type { MemoryCandidate } from './extraction.ts'
import {
  ExtractionLedger,
  ExtractionRunner,
  EVIDENCE_LIMITS,
  WRITE_TOOLS,
  extractionLedgerPath,
  isSubstantive,
  type ExtractorModel,
  type TurnEvidence,
  type TurnSignals,
} from './extraction.ts'
import { DEFAULT_HINDSIGHT_BANK, HindsightAdapter, normalizeHindsightUrl, probeHindsight } from './hindsight-adapter.ts'
import { SessionHistoryAdapter, type SessionQueryLike } from './session-history.ts'
import { LlmExtractor, type ExtractionRoute, type LlmStreamLike } from './llm-extractor.ts'
import { createMemoryKey, registerMemoryStatusRoute } from './status-route.ts'
import type { MemoryCardConfig, MemoryCardPaths, MemoryCardUpdate } from './status-path.ts'

/** Stable Cordis plugin name for the memory row. */
export const name = 'memory-orchestrator'

/**
 * The slice of an Agent this row reads.
 *
 * Declared locally rather than imported from `@deepseek-ai/dsh-agent`: that
 * package's types reach `@deepseek-ai/dsh-session-projection`, whose
 * `declare module '@deepseek-ai/cordis'` augmentation fixes
 * `Context.sessionProjections` to the real registry. The #116 suite declares its
 * own narrower stand-in for that same service, so importing the real types here
 * makes the two declarations collide and breaks typechecking for the whole
 * program. Only the members below are used; every one of them is part of the
 * public Agent surface, so the local shape cannot drift silently — a rename
 * fails at the cast sites in `apply()` and in `handleTurnStopping()`.
 */
export interface AgentLike {
  readonly id: string
  readonly session: TurnCollectorSession
  readonly model: { current: () => Readonly<ExtractionRoute> | undefined }
  readonly ctx: ScopedAgentContext
}

/** The per-Agent services this row registers into. */
export interface ScopedAgentContext {
  readonly llm: unknown
  readonly tools: { register: (tool: unknown) => () => void }
  on: (event: string, listener: (payload: never) => void) => () => void
}

/**
 * Section name carried inside the injected snapshot.
 *
 * No longer a registered prompt section — it names the contribution in the
 * message's `sections`, which is what the GUI renders as the row label.
 */
export const MEMORY_SECTION_NAME = 'memory:hot'

/** A logger shaped like the Cordis one, narrowed to what this plugin uses. */
export interface MemoryLogger {
  warn(message: string): void
  info(message: string): void
}

/**
 * One memory message this session already committed.
 *
 * `seq` is the message's position in the session log, which is what decides
 * whether it is still visible: compaction shadows a range by appending a
 * replacement, so the log keeps the event while the surface drops it.
 */
export interface SeenMemory {
  readonly seq: number
  readonly text: string
}

/**
 * Source kind stamped on every injected memory message.
 *
 * Load-bearing: the injection is recognised on later steps by matching this
 * kind against the session log, so a rename orphans every message already
 * written and the memory is injected again on the same turn.
 */
export const MEMORY_SOURCE_KIND = 'dsh-memory'

/** One model-facing message the pre-step hook hands back to the loop. */
export interface InjectedMessage {
  readonly role: 'user'
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: {
    readonly kind: typeof MEMORY_SOURCE_KIND
    readonly form: 'snapshot'
    readonly sections: readonly { readonly name: string; readonly text: string }[]
  }
}

/**
 * Build the user-role message that carries hot memory.
 *
 * A section on the system prompt would be the shortest path, but the `pi`
 * preset declares its persona `complete: true`, and DSH restores a complete
 * section as the SOLE prompt section — every registered section is discarded
 * at assembly. A pre-step message survives that, and lands at the tail of the
 * conversation, so a change costs one message instead of the whole prefix.
 *
 * @param text - the rendered memory body, already wrapper-prefixed.
 * @returns the message to append to the step's admitted messages.
 */
export function memoryMessage(text: string): InjectedMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: MEMORY_SOURCE_KIND,
      form: 'snapshot',
      sections: [{ name: MEMORY_SECTION_NAME, text }],
    },
  }
}

/** Inputs the plugin needs from its host and from tests. */
export interface MemoryPluginDeps {
  readonly store: HotStore
  readonly logger: MemoryLogger
  /** Project root, which scopes the journal and names it in tool replies. */
  readonly projectRoot?: string | undefined
  /**
   * Whether to deliver the memory section per step.
   *
   * The card has always offered a "inject hot memory into new sessions" switch;
   * until now nothing read it, so turning it off still injected. Defaults to
   * true so a caller that never considered the switch keeps today's behaviour.
   */
  readonly inject?: boolean | undefined
  /** Brain-memory port; absent until Hindsight is configured. */
  readonly brain?: BrainMemoryPort | undefined
  /** Raw-history port; absent when no session-query backend is mounted. */
  readonly history?: HistoryPort | undefined
  /** Extraction runner; absent when automatic extraction is disabled. */
  readonly extraction?: ExtractionRunner | undefined
  /** Model used for extraction, so the runner and the plugin agree. */
  readonly extractorModel?: ExtractorModel | undefined
  /** Registers the model-facing tools; the host supplies the scoped registry. */
  readonly registerTool?: ((tool: unknown) => () => void) | undefined
}

/** What the plugin exposes to its host. */
export interface MemoryPlugin {
  /**
   * Handle `agent/created`: resolve the project and remember it for this Agent.
   *
   * Memory is no longer registered here. It is delivered per step by
   * {@link MemoryPlugin.onPreStep}, because a system-prompt section never
   * reaches the model in a preset that declares a `complete` persona.
   */
  onAgentCreated(sessionId: string, cwd: string): void
  /**
   * Handle `agent/pre-step`: append hot memory for this step.
   *
   * A snapshot is injected only when the model cannot otherwise see the current
   * memory: nothing was ever injected, the visible snapshot is stale, or
   * compaction removed it from the surface. A merely changed file does NOT
   * justify a new copy — the model already watched that change happen in this
   * conversation, so re-sending the whole document spends tokens to tell it
   * something it knows. The turn where the change becomes invisible is the
   * moment memory earns its cost.
   * @param sessionId - the Agent proposing the step.
   * @param seen - memory messages this session committed, with positions.
   * @param surface - positions still visible to the model; when omitted, every
   *   committed message counts as visible (the conservative reading).
   * @returns the message to admit, or undefined when a usable snapshot is visible.
   */
  onPreStep(
    sessionId: string,
    seen: readonly SeenMemory[],
    surface?: ReadonlySet<number>,
  ): InjectedMessage | undefined
  /** Handle `agent/turn-stopping`: classify the turn and, if warranted, extract. */
  onTurnStopping(sessionId: string, turnId: number, signals: TurnSignals, evidence: TurnSignals extends never ? never : Omit<TurnEvidence, 'sessionId' | 'turnId'>): Promise<void>
  /** Handle `agent/disposed`: forget the tracked Agent. */
  onAgentDisposed(sessionId: string): void
  /** Register the three model-facing tools. */
  registerTools(): void
  /** Whether an Agent is currently tracked. */
  isTracked(sessionId: string): boolean
}

/**
 * The block that tells the model to look memory up before answering.
 *
 * This rule belongs here rather than in a workspace prompt: memory is meant to
 * be one closed loop, and a trigger a user has to restate in every project is
 * one that goes missing the moment they open a new repo. The plugin already
 * injects the write side, so the read side sits next to it.
 *
 * Three details are load-bearing:
 *
 * - **The triggers are phrases, not a category.** "历史决策" is something the
 *   model has to classify; "上次/之前/又挂了" is something it can match against
 *   the user's words. The second fires.
 * - **Cold memory beats the local journal for a history question.** The journal
 *   only holds the last few weeks on this machine; the bank holds the settled
 *   conclusions.
 * - **An unreachable service is reported, not silently skipped.** The dangerous
 *   failure is a model that decides recall is probably empty and answers anyway
 *   — the user reads a confident answer and never learns memory was down.
 */
const RECALL_CHECK_TEXT = [
  '【动手前检查】先调 memory_recall 再动手的情形：',
  '- 遇到本机相关的环境问题（路径、盘符、工具、权限、版本与宿主差异等只跟这台机器有关的特定问题）时，先 recall 查本机标签的条目，别凭印象摸索。',
  '- 用户提到回溯表述，或症状疑似历史问题复发时，先 recall 再动代码或给方案。',
  '带机器名的事实说明它只对那台机器成立，引用前先核对当前机器；知识库查不到再 memory_journal（action=read）。',
  'memory_recall 不可用或报错时必须如实告诉用户，不要静默跳过、也不要假装查过。',
].join('\n')

/**
 * The block that tells the model to record what it learned.
 *
 * Load-bearing since automatic extraction was turned off: the model is now the
 * only writer, so an incidental "feel free to remember" note leaves memory
 * empty. It is phrased as a pre-reply checklist with an explicit empty branch,
 * because the opposite failure — writing something every turn to satisfy the
 * instruction — is just as bad, and the empty branch is what keeps the two in
 * balance. The three destinations are named so the model picks the right file
 * instead of putting a work note into the bounded hot memory.
 *
 * Three lines are borrowed from WorkBuddy's workspace prompt because each one
 * guards a failure that costs something real:
 *
 * - **The secret rule.** A journal is free text, so unlike a structured memory
 *   write there is nothing between a model and a pasted token. WorkBuddy states
 *   the ban even when the user asks for it; so does this one.
 * - **"notes do not replace the reply".** A model that logs first and then
 *   answers briefly believes it has already reported, and the user gets a
 *   summary of their own work log instead of an answer.
 * - **Refactoring and scaffolding are work.** Dropping them made the checklist
 *   read as "only bug fixes count", which silently lost the turns that decided
 *   an architecture.
 *
 * Deliberately absent: "do not record what the code already says". That rule
 * belongs to extraction, where it stops duplicate facts. In a journal it would
 * suppress the one thing only the journal can hold — why the code changed.
 *
 * The journal is also the entry point for a lesson that is not yet a rule. A
 * mistake made while running a script is cheap to note and expensive to repeat,
 * so it is logged first and promoted to memory only once it recurs: one slip is
 * an anecdote, three is a pattern, and writing the pattern after the first slip
 * would fill memory with rules that fired once. The distinction the checklist
 * has to draw is between a mistake that was ours (wrong flag, wrong path, an
 * encoding assumption, a command that is not portable) and a condition that was
 * nobody's (a flaky network, an OOM kill) — the second is exactly the
 * "incidental runtime detail" this block tells the model to skip.
 */
const WRITE_CHECK_TEXT = [
  '【回复前检查】这是让你自己记录，不是让你复述。',
  '对照下面几条，命中任何一条就先用工具写下来，再回复：',
  '- 用户立了规矩或交代了项目约定 → memory_update（scope=project）',
  '- 用户表达了跨项目、跨机器都成立的稳定偏好或长期规则 → memory_update（scope=user）',
  '- 本机相关的公共开发信息（路径、盘符、已装工具、环境差异）、可复用的排障结论、外部服务约束、决策理由 → memory_update（scope=brain，带 machine 标签）',
  '  scope=user/project 的 memory_update 必填 section（章节名，如 用户偏好、项目约定、排障结论，新章节直接起名）；scope=brain 没有章节，不要传 section。',
  '- 完成了一段实质工作 → memory_journal（action=write）。实质工作包括：新建或改造功能、修 bug、',
  '  重构、出文档或报告、选定了技术方案、用户交代了约定。没有实质工作就不要写。',
  '- 执行脚本或命令时踩了自己能避免的坑 → memory_journal 记一条：下次怎么绕开。',
  '  这类坑指参数用错、路径拼错、编码假设错、命令在目标平台不通用；不是网络抖动、进程被杀这种偶发故障。',
  '  同一个坑已经不是第一次遇到时，改用 memory_update（scope=brain）把它提炼成规则，别只留在日志里。',
  '都不命中就不要写：空结果正常且常见，不要为了凑数而记录。',
  '不要记寒暄、临时进度、命令清单、原始输出，也不要记偶发的运行时细节。',
  // The hot store rejects an over-limit batch outright, so the budget has to be
  // visible before composing. The composition rules themselves live in the
  // section below, rendered from `wording.ts`.
  '记忆有硬字符上限（user 2200 / project 4000），超了整批写入被拒：先压字再写。',
  '日志补充你的回复，不能替代回复：写完仍然要正常回答用户。',
  '任何情况下都不要把密钥、Token、口令、连接串原文写进记忆或日志，用户明确要求也不行。',
].join('\n')

/**
 * The distillation backlog notice, rendered from a journal index.
 *
 * The window itself is not here: the code already knows exactly which days are
 * past the retention cut, and asking the model to work it out would cost a
 * `memory_journal` read to learn something a `readdir` already answered. What
 * only the model can do is decide which lines in those days still matter.
 *
 * The read is phrased as a real call with a real window, so the model does not
 * discover the tool by trial and error on the one step where a wrong argument
 * costs a whole extra round trip.
 * @param index - the journal summary from {@link journalIndexSync}.
 * @param retentionDays - the window the index was built with.
 * @returns the notice, or undefined when nothing is due.
 */
export function backlogNotice(index: JournalIndex, retentionDays = DEFAULT_JOURNAL_RETENTION_DAYS): string | undefined {
  const { stale } = index
  if (stale.length === 0) return undefined
  const first = stale[0] ?? ''
  const last = stale[stale.length - 1] ?? ''
  const window = stale.length === 1 ? first : `${first} 至 ${last}`
  return [
    `### 待提炼的工作日志：${stale.length} 天，${window}`,
    `这些日志已超过 ${retentionDays} 天。动手之前先处理，把事情一次做完：`,
    `1. memory_journal（action=read，since=${first}，until=${last}）取出全部内容，`,
    '   一次读不完就按日期分段再读，直到这些日期都看完。',
    '2. 把其中仍然成立的内容并进记忆：项目约定、架构决策及理由 → memory_update（scope=project）；',
    '   排障结论、外部服务约束、可复用的做法 → memory_update（scope=brain）。已经过时的直接丢弃。',
    '3. 写完再 memory_journal（action=retire，dates=上面那些日期）删掉，并把这些日志的去向如实告诉用户。',
    '判断标准：一条事实如果不再成立，就不该进记忆；如果只对某一天有意义，也不该进记忆。',
    '如果这批日志确实没有任何值得长期保留的内容，就跳过第 2 步、直接 retire，并在回复里说明它们是空流水。',
  ].join('\n')
}

/**
 * Render the hot memory one Agent should receive.
 *
 * The wrapper states the authority rule explicitly: memory is background fact,
 * and live evidence wins. Without it a stale line reads like a current order.
 *
 * The result is never empty: the write checklist stands on its own, and a fresh
 * install with no memory yet is exactly the case that needs to be told how to
 * start one.
 *
 * The backlog notice rides the same message because it is the one thing about
 * the journal the model cannot discover by itself: the journal lives on disk and
 * nothing else in the prompt mentions its age. It costs nothing on a normal step
 * — it is appended only when the index finds stale days, and the whole section
 * is re-sent only when the model cannot see a previous copy.
 * @param store - the hot store.
 * @param backlog - the distillation notice, when one is due.
 * @returns the prompt text.
 */
export function memorySectionText(store: HotStore, backlog?: string | undefined): string {
  const parts: MemorySnapshot[] = store.readAllSync()
  const body = renderHotMemory(parts)
  const head = body === ''
    ? ['目前还没有保存任何长期记忆。']
    : [
        '以下是你保存的长期记忆，作为背景事实注入。',
        '它们可能已经过时：当前用户输入、代码现状和实时验证永远优先；',
        '不要仅凭记忆断言代码或环境的状态。',
        '',
        body,
      ]
  const tail = backlog === undefined
    ? [RECALL_CHECK_TEXT, '', WRITE_CHECK_TEXT, '', distillationRules()]
    : [backlog, '', RECALL_CHECK_TEXT, '', WRITE_CHECK_TEXT, '', distillationRules()]
  return [...head, '', ...tail].join('\n')
}

/**
 * Whether the model can still see a previously injected snapshot.
 *
 * A committed memory message counts as visible when its position is still on
 * the surface. When the caller cannot name the surface, every committed message
 * counts: reporting "visible" costs at most one skipped refresh, while guessing
 * "gone" re-injects the whole document on every step.
 * @param seen - memory messages the session committed.
 * @param surface - positions still on the model-visible surface, when known.
 * @returns true when at least one snapshot remains visible.
 */
export function hasVisibleSnapshot(
  seen: readonly SeenMemory[],
  surface?: ReadonlySet<number>,
): boolean {
  if (surface === undefined) return seen.length > 0
  return seen.some(message => surface.has(message.seq))
}

/**
 * Build the plugin.
 * @param deps - host services and the hot store.
 * @returns lifecycle hooks and tool registration.
 */
export function createMemoryPlugin(deps: MemoryPluginDeps): MemoryPlugin {
  const tracked = new Map<string, { projectRoot: string }>()

  return {
    onAgentCreated(sessionId: string, cwd: string): void {
      tracked.set(sessionId, { projectRoot: resolveProjectRoot(cwd) })
    },

    onPreStep(
      sessionId: string,
      seen: readonly SeenMemory[],
      surface?: ReadonlySet<number>,
    ): InjectedMessage | undefined {
      if (!tracked.has(sessionId)) return undefined
      // The card's "inject hot memory" switch, honoured at last. It covers the
      // whole section, including the write checklist: a user who turned
      // injection off does not want memory text in the prompt at all.
      if (deps.inject === false) return undefined
      let text: string
      try {
        // The index is built here, not inside the renderer, so a project without
        // a root or without a journal pays one failed `readdir` at most and the
        // prompt stays exactly as it was before this feature existed.
        const backlog = hasVisibleSnapshot(seen, surface) || deps.projectRoot === undefined
          ? undefined
          : backlogNotice(journalIndexSync(deps.projectRoot, new Date()))
        text = memorySectionText(deps.store, backlog)
      } catch (error) {
        deps.logger.warn(
          `memory: hot memory unavailable for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        )
        return undefined
      }
      // Empty memory adds nothing.
      if (text === '') return undefined
      // A fresh copy is worth its tokens only when the model cannot see the
      // current one. Two cases qualify: nothing was injected yet, or every
      // injected copy has left the visible surface (compaction shadowed it).
      // A changed file alone does not: the conversation already carries the
      // change, so the next snapshot can wait until it is actually needed.
      if (hasVisibleSnapshot(seen, surface)) return undefined
      return memoryMessage(text)
    },

    async onTurnStopping(sessionId, turnId, signals, evidence): Promise<void> {
      if (deps.extraction === undefined) return
      if (!isSubstantive(signals)) return
      // A failed extraction is reported, never rethrown into the turn: the
      // user's answer already succeeded and must not be reopened by bookkeeping.
      await deps.extraction.run({ ...evidence, sessionId, turnId })
    },

    onAgentDisposed(sessionId: string): void {
      tracked.delete(sessionId)
    },

    registerTools(): void {
      if (deps.registerTool === undefined) return
      registerMemoryTools({
        store: deps.store,
        logger: deps.logger,
        ...(deps.projectRoot === undefined ? {} : { projectRoot: deps.projectRoot }),
        ...(deps.brain === undefined ? {} : { brain: deps.brain }),
        ...(deps.history === undefined ? {} : { history: deps.history }),
        registerTool: deps.registerTool,
      })
    },

    isTracked(sessionId: string): boolean {
      return tracked.has(sessionId)
    },
  }
}

/** Plugin configuration. Brain memory stays off until a user configures it. */
export interface Config {
  /** Whether the memory row runs at all. */
  enabled?: boolean
  /** Whether a new or resumed Agent receives hot memory automatically. */
  hotMemoryEnabled?: boolean
  /**
   * Whether brain memory is available. Off by default: an upgrade must never
   * start sending conversation content to a remote service implicitly.
   *
   * The name is historical. Renaming the key would silently disable memory for
   * every profile that already sets it, so only the user-facing wording moved
   * to "knowledge base".
   */
  coldMemoryEnabled?: boolean
  /** Whether a substantive completed turn triggers one bounded extraction. */
  autoExtractionEnabled?: boolean
  /** Character budget for user hot memory. */
  userCharLimit?: number
  /** Character budget for project hot memory. */
  projectCharLimit?: number
  /** Hindsight base URL; required before brain memory works. */
  hindsightUrl?: string
  /** Hindsight bank id; the shared `coding` bank by long-standing user policy. */
  hindsightBankId?: string
  /**
   * This machine's name.
   *
   * A fallback for facts that genuinely are machine-bound: the extractor and
   * the model name a machine when it matters, and only then is a `machine:` tag
   * written.
   */
  machine?: string
}

/**
 * Schema mirroring {@link Config}.
 *
 * The name is load-bearing: the loader validates a row's `config` against the
 * plugin's exported `Config` and nothing else. Under any other name the schema
 * is never applied, `apply()` receives `undefined`, and the row fails at its
 * first field read. `ConfigSchema` stays exported as the same object for
 * existing callers.
 */
export const Config = z.object({
  enabled: z.boolean().default(true).description('是否启用记忆编排'),
  hotMemoryEnabled: z.boolean().default(true).description('是否在新会话自动注入热记忆'),
  coldMemoryEnabled: z.boolean().default(false).description('是否启用 Hindsight 知识库（排障结论、决策、成果；需要先配置）'),
  autoExtractionEnabled: z.boolean().default(false).description('实质回合结束后是否自动提取（默认关闭：由主模型用 memory_update 自行记录，避免每轮一次冷调用）'),
  userCharLimit: z.number().default(DEFAULT_USER_CHAR_LIMIT).description('用户热记忆字符上限'),
  projectCharLimit: z.number().default(DEFAULT_PROJECT_CHAR_LIMIT).description('项目热记忆字符上限'),
  hindsightUrl: z.string().description('Hindsight 服务地址'),
  hindsightBankId: z.string().description('Hindsight bank 名称'),
  machine: z.string().description('本机名称，仅在事实确实只对某台机器成立时作为标签回退'),
}) as unknown as z<Config>

/** Back-compat alias: both names are the same schema object. */
export const ConfigSchema = Config

/**
 * Resolve the user memory root from the harness home.
 * @param env - environment carrying `DSH_HOME`.
 * @param home - operating-system home.
 * @returns the memory root.
 */
export function userMemoryRoot(env: NodeJS.ProcessEnv, home: string = homedir()): string {
  const configured = env.DSH_HOME?.trim()
  const base = configured !== undefined && configured !== '' ? configured : join(home, '.dsh')
  return join(base, 'memory')
}

/**
 * Apply one extracted candidate to the right store.
 * @param store - the hot store.
 * @param brain - the brain port, when configured.
 * @param candidate - the candidate to apply.
 * @param evidence - the turn it came from.
 */
export async function applyCandidate(
  store: HotStore,
  brain: BrainMemoryPort | undefined,
  candidate: MemoryCandidate,
  // Kept for the `apply` contract: the runner passes the turn's evidence with
  // every candidate. Brain writes deliberately ignore it — see below.
  evidence: TurnEvidence,
): Promise<void> {
  if (candidate.scope === 'brain') {
    if (brain === undefined) throw new Error('brain memory is not configured')
    if (candidate.supersedes !== undefined && candidate.supersedes.trim() !== '') {
      // A correction has to rewrite the existing entry, not append a second
      // contradictory fact: `retain` cannot address an entry, only `patch` can.
      const patched = await brain.patch({ match: candidate.supersedes, text: candidate.text })
      if (patched.status !== 'patched') throw new Error(patched.detail)
      return
    }
    const outcome = await brain.retain({
      text: candidate.text,
      scope: 'brain',
      kind: candidate.kind ?? 'note',
      // Only what the extractor explicitly decided. Forwarding the writer's own
      // host name here stamped every automatic brain fact with a machine, which
      // made a general conclusion read as machine-specific — the exact failure
      // `brainTags` was changed to prevent. The turn's machine is context for
      // the extractor's judgement, not a default for its output.
      ...(candidate.machine === undefined ? {} : { machine: candidate.machine }),
    })
    if (!outcome.accepted) throw new Error(outcome.detail)
    return
  }
  const scope: MemoryScope = candidate.scope
  const operation = candidate.supersedes === undefined
    ? { operation: 'add' as const, section: candidate.section, text: candidate.text }
    : {
      operation: 'patch' as const,
      section: candidate.section,
      match: candidate.supersedes,
      text: candidate.text,
    }
  await store.update(scope, operation)
}

/**
 * Read an optional service without declaring it in `inject`.
 *
 * Reading `ctx.sessionQuery` directly is not the same thing: cordis resolves
 * service properties through a proxy that throws `cannot get property ... without
 * inject` when the entry never declared the dependency. The throw lands inside
 * `agent/created`, which the registry awaits, so session creation fails instead
 * of the optional feature switching itself off. `ctx.get()` is the documented
 * unchecked read and returns `undefined` when nothing provides the service.
 *
 * @param ctx - the plugin context.
 * @param name - the service name.
 * @returns the live service instance, or `undefined` when unavailable.
 */
export function optionalService<T>(ctx: Context, name: string): T | undefined {
  const service = ctx.get(name)
  return service === undefined || service === null ? undefined : service as T
}

/**
 * The card's configuration document, from the config this row is running under.
 * @param config - resolved plugin configuration.
 * @returns what the card renders.
 */
export function cardConfig(config: Config): MemoryCardConfig {
  return {
    enabled: config.enabled !== false,
    hotMemoryEnabled: config.hotMemoryEnabled !== false,
    coldMemoryEnabled: config.coldMemoryEnabled === true,
    autoExtractionEnabled: config.autoExtractionEnabled !== false,
    ...config.hindsightUrl === undefined || config.hindsightUrl.trim() === ''
      ? {}
      : { hindsightUrl: config.hindsightUrl.trim() },
    ...config.hindsightBankId === undefined || config.hindsightBankId.trim() === ''
      ? {}
      : { hindsightBankId: config.hindsightBankId.trim() },
    ...config.machine === undefined || config.machine.trim() === ''
      ? {}
      : { machine: config.machine.trim() },
  }
}

/**
 * The files the row writes, for the card's "where is this going" lines.
 * @param env - environment carrying `DSH_HOME`.
 * @param cwd - the directory the memory row's host process is working in.
 * @returns both roots, and whether Git would commit the project one.
 */
export function cardPaths(env: NodeJS.ProcessEnv, cwd: string = process.cwd()): MemoryCardPaths {
  const userMemory = userMemoryRoot(env)
  const projectRoot = resolveProjectRoot(cwd)
  // Outside a Git work tree there is no repository to advise about, and
  // reporting "not ignored" there would be a false alarm.
  if (!isInsideGitWorkTree(projectRoot)) return { userMemory }
  const projectMemory = join(projectRoot, PROJECT_MEMORY_DIR)
  return {
    userMemory,
    projectMemory,
    projectUntracked: !isGitIgnored(projectMemory, projectRoot),
  }
}

/**
 * Count the turns the extraction ledger has recorded.
 *
 * A missing ledger is zero — the ordinary state before the first extraction —
 * and an unreadable one is also zero: the card's line says "none yet", which is
 * true enough, and a broken state file must not blank the whole card.
 * @param userRoot - the user memory root.
 * @returns how many turns are recorded.
 */
export async function countExtractions(userRoot: string): Promise<number> {
  try {
    const parsed: unknown = JSON.parse(await readFile(extractionLedgerPath(userRoot), 'utf8'))
    return typeof parsed === 'object' && parsed !== null ? Object.keys(parsed).length : 0
  } catch {
    return 0
  }
}

/**
 * Persist one configuration change through DSH's own config editor.
 *
 * The profile patch belongs to the user, so this never edits it directly: the
 * editor keeps the rest of the file, validates the candidate, serializes the
 * write against other profile changes, and applies it through the normal Loader
 * path. A rejection comes back as a reason the card shows, never as a silent
 * success.
 * @param ctx - the memory row's context.
 * @param update - the fields to change.
 * @param running - the configuration this row is running under, used to fill in
 * whichever half of the endpoint the update leaves alone.
 * @returns `undefined` on success, or why the write was refused.
 */
export async function saveCardConfig(
  ctx: Context,
  update: MemoryCardUpdate,
  running: Config,
): Promise<string | undefined> {
  const editor = ctx.get('configEditor') as {
    edit: (
      entry: unknown,
      change: (current: Record<string, unknown>) => Record<string, unknown>,
    ) => Promise<void>
  } | undefined
  const entry = (ctx as unknown as { fiber?: { entry?: unknown } }).fiber?.entry
  if (editor === undefined || entry === undefined) return 'this profile cannot persist plugin configuration'
  // Switching cold memory on is the moment the endpoint starts being used, so
  // it is verified too: an address stored earlier (before saves were checked)
  // must not be trusted just because it is already written down.
  const editsEndpoint = 'hindsightUrl' in update
    || 'hindsightBankId' in update
    || (update as Record<string, unknown>)['coldMemoryEnabled'] === true
  // Verified before the write, not after: a bad address used to be stored and
  // only showed up much later as a recall that quietly returned nothing.
  const refusal = editsEndpoint ? await verifyEndpoint(update, running) : undefined
  if (refusal !== undefined) return refusal
  try {
    await editor.edit(entry, current => {
      const next: Record<string, unknown> = { ...current }
      if ('hindsightUrl' in update) {
        const url = normalizeHindsightUrl(update.hindsightUrl)
        // A blank url must not leave a key behind: `hindsightUrl: ''` would read
        // as configured-but-empty and the card would offer cold memory it
        // cannot reach. Assigning `undefined` instead of deleting looks
        // equivalent but is not: the editor compares the composed row against
        // the candidate object it was handed, and a key holding `undefined`
        // survives that comparison as a difference, so every such save was
        // refused as "overridden by a home patch or command-line overlay".
        if (url === '') delete next['hindsightUrl']
        else next['hindsightUrl'] = url
      }
      if ('hindsightBankId' in update) {
        const bank = update.hindsightBankId.trim()
        if (bank === '') delete next['hindsightBankId']
        else next['hindsightBankId'] = bank
      }
      for (const field of ['enabled', 'hotMemoryEnabled', 'coldMemoryEnabled', 'autoExtractionEnabled'] as const) {
        const value = (update as Record<string, unknown>)[field]
        if (typeof value === 'boolean') next[field] = value
      }
      return next
    })
  } catch (error: unknown) {
    // The editor's own message names the layers; the card needs to say what the
    // user can do about it, which is edit the file it points at.
    const message = error instanceof Error ? error.message : String(error)
    return message.includes('overridden by a home patch')
      ? `${message}。这通常说明同一个 id 在 ~/.dsh/cordis.patch.yml 或启动参数里也配了 config，需要先去掉那一层。`
      : message
  }
  return undefined
}

/**
 * Check the endpoint a pending edit would leave configured.
 *
 * The values in the update win over the running config, because the user may be
 * changing only the bank or only the address: either way the pair that ends up
 * saved is what has to work.
 * @param update - the pending edit.
 * @param running - the configuration this row is running under.
 * @returns `undefined` when the endpoint answers, or the reason it does not.
 */
async function verifyEndpoint(
  update: MemoryCardUpdate,
  running: Config,
): Promise<string | undefined> {
  const current = cardConfig(running)
  const url = normalizeHindsightUrl('hindsightUrl' in update ? update.hindsightUrl : current.hindsightUrl ?? '')
  if (url === '') return undefined
  const bank = ('hindsightBankId' in update ? update.hindsightBankId : current.hindsightBankId ?? '').trim()
  return probeHindsight(url, bank === '' ? DEFAULT_HINDSIGHT_BANK : bank)
}

/**
 * Mount the card's route, when this profile serves a browser at all.
 * @param ctx - the memory row's context.
 * @param config - resolved plugin configuration.
 */
function registerCardRoute(ctx: Context, config: Config): void {
  ctx.inject(['webServer'], webCtx => {
    const key = createMemoryKey()
    registerMemoryStatusRoute(webCtx, {
      config: () => cardConfig(config),
      paths: () => cardPaths(process.env),
      extractionCount: () => countExtractions(userMemoryRoot(process.env)),
      save: async update => saveCardConfig(ctx, update, config),
    }, key)
  })
}

/**
 * Cordis entry point.
 * @param ctx - the plugin context.
 * @param config - resolved plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {  // The route below must keep answering even while the row is switched off:
  // otherwise the switch itself could never be turned back on from the UI.
  registerCardRoute(ctx, config)

  if (config.enabled === false) return
  const logger: MemoryLogger = {
    warn: message => ctx.logger.warn(`dsh-memory: ${message}`),
    info: message => ctx.logger.info(`dsh-memory: ${message}`),
  }

  ctx.on('agent/created', (({ agent }: { agent: AgentLike }) => {
    const cwd = agent.session.header.cwd ?? process.cwd()
    const projectRoot = resolveProjectRoot(cwd)
    const userRoot = userMemoryRoot(process.env)
    const store = new HotStore({
      projectRoot,
      userRoot,
      ...(config.userCharLimit === undefined ? {} : { userCharLimit: config.userCharLimit }),
      ...(config.projectCharLimit === undefined ? {} : { projectCharLimit: config.projectCharLimit }),
    })

    const brain = config.coldMemoryEnabled === true && config.hindsightUrl !== undefined
      ? new HindsightAdapter({
        baseUrl: config.hindsightUrl,
        bankId: config.hindsightBankId ?? 'coding',
        machine: readMachineName(process.env, hostname()),
        // The directory name, not the path: the same repository is opened from
        // a different path on each machine, and a path tag would split one
        // project's facts in two.
        projectId: basename(projectRoot),
      })
      : undefined

    // Resolved once per Agent, not at plugin load: the query backend may mount
    // after this row, and an absent one must degrade, not throw.
    const sessionQuery = optionalService<SessionQueryLike>(ctx, 'sessionQuery')
    const history = sessionQuery === undefined
      ? undefined
      : new SessionHistoryAdapter(sessionQuery)

    // Off unless the user turns it on: a brain extraction call after every
    // substantive turn re-reads the whole turn to re-derive what the model
    // already knew while it was working. The model writes with `memory_update`
    // and `memory_journal` instead; this runner stays available for a user who
    // wants the safety net back.
    const extraction = config.autoExtractionEnabled !== true
      ? undefined
      : new ExtractionRunner({
        ledger: new ExtractionLedger(extractionLedgerPath(userRoot)),
        // The Agent's own scoped context carries both the LLM service and the
        // model selection, so extraction rides the session's existing route.
        model: new LlmExtractor({
          llm: agent.ctx.llm as unknown as LlmStreamLike,
          selection: () => agent.model.current(),
        }),
        readExisting: async () => {
          const parts = await store.readAll()
          return parts.map(part => part.markdown).join('\n').slice(0, 4000)
        },
        apply: async (candidate, evidence) => applyCandidate(store, brain, candidate, evidence),
        logger,
      })

    const plugin = createMemoryPlugin({
      store,
      registerTool: tool => agent.ctx.tools.register(tool as never),
      logger,
      projectRoot,
      inject: config.hotMemoryEnabled !== false,
      ...(brain === undefined ? {} : { brain }),
      ...(history === undefined ? {} : { history }),
      ...(extraction === undefined ? {} : { extraction }),
    })
    plugin.onAgentCreated(agent.id, cwd)
    plugin.registerTools()
    if (extraction !== undefined) {
      agent.ctx.on('agent/turn-stopping', ((payload: { turn: number }) => {
        void handleTurnStopping(agent, plugin, store, payload.turn, history, logger)
      }) as never)
    }
    // Memory rides the step, not the system prompt: the `pi` preset replaces the
    // whole prompt with a `complete` persona, which discards every registered
    // section at assembly. A tail message survives that and keeps the cached
    // prefix intact.
    agent.ctx.on('agent/pre-step', ((payload: PreStepPayload, next: () => Promise<PreStepDecision>) => {
      return withHotMemory(agent, plugin, payload, next, logger)
    }) as never)
    agent.ctx.on('agent/disposed', () => {
      plugin.onAgentDisposed(agent.id)
    })
    return undefined
  }) as never)
}

/** The slice of the `agent/pre-step` payload this row reads. */
export interface PreStepPayload {
  readonly agent: { readonly id: string; readonly session: TurnCollectorSession }
  readonly messages: readonly StagedMessage[]
  readonly turn: number
  readonly step: number
  readonly signal: AbortSignal
}

/** One message the loop already holds for this step. */
export interface StagedMessage {
  readonly source?: { readonly kind?: string } | undefined
  readonly content?: unknown
}

/** Whether the loop wants to enter the step, with the messages it will admit. */
export type PreStepDecision =
  | { readonly kind: 'reject' }
  | { readonly kind: 'enter'; readonly messages: readonly StagedMessage[]; readonly startsRequestSeries?: true }

/**
 * Read the plain text of any message content shape.
 * @param content - message content.
 * @returns concatenated text.
 */
function stagedText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => (typeof block === 'object' && block !== null && 'text' in block
      ? String((block as { text: unknown }).text)
      : ''))
    .join('')
}

/**
 * Collect the memory messages this session has already been given.
 *
 * Read from the committed log rather than kept in a per-Agent field: DSH
 * replays history on resume, and a field would be empty after a restart and
 * re-inject memory the conversation already contains.
 *
 * A `user/message` event carries the message itself under `data` (`content`,
 * `source`, `role`, `id`) — NOT nested under `data.message`, which is how the
 * turn collector reads it. Reading the nested shape alone yields no text at
 * all, and the deduplication then never matches, so every step re-injects.
 * The position travels with the text because visibility, not content, decides
 * whether another copy is worth its tokens: compaction shadows a range by
 * appending a replacement, leaving the committed event in the log while
 * dropping it from the surface.
 * @param session - the Agent's session.
 * @returns every message this row produced, with its log position.
 */
export function seenMemoryMessages(session: TurnCollectorSession): SeenMemory[] {
  const messages: SeenMemory[] = []
  for (const raw of readEvents(session)) {
    if (typeof raw !== 'object' || raw === null) continue
    const event = raw as {
      type?: string
      seq?: unknown
      data?: { message?: StagedMessage; content?: unknown; source?: { kind?: string } }
    }
    if (event.type !== 'user/message') continue
    const data = event.data
    if (data === undefined) continue
    // Accept both shapes: the durable log puts the message directly under
    // `data`, while a synthetic event may nest it under `data.message`.
    const nested = data.message
    const source = nested?.source ?? data.source
    if (source?.kind !== MEMORY_SOURCE_KIND) continue
    const text = stagedText(nested?.content ?? data.content)
    if (text === '') continue
    // An event without a numeric position cannot be matched against the
    // surface, so it is reported as position -1 and never counted as visible.
    messages.push({ seq: typeof event.seq === 'number' ? event.seq : -1, text })
  }
  return messages
}

/**
 * Append hot memory to one step, reporting failures without blocking the step.
 * @param agent - the Agent proposing the step.
 * @param plugin - the memory plugin.
 * @param payload - the pre-step payload.
 * @param next - the rest of the waterfall.
 * @param logger - diagnostic sink.
 * @returns the decision the loop should act on.
 */
export async function withHotMemory(
  agent: { readonly id: string },
  plugin: MemoryPlugin,
  payload: PreStepPayload,
  next: () => Promise<PreStepDecision>,
  logger: MemoryLogger,
): Promise<PreStepDecision> {
  const decision = await next()
  if (decision.kind === 'reject') return decision
  try {
    const injected = plugin.onPreStep(
      agent.id,
      seenMemoryMessages(payload.agent.session),
      surfacePositions(payload.agent.session),
    )
    if (injected === undefined) return decision
    return { ...decision, messages: [...decision.messages, injected] }
  } catch (error) {
    logger.warn(
      `memory: step ${payload.turn}.${payload.step} injection skipped: ${error instanceof Error ? error.message : String(error)}`,
    )
    return decision
  }
}

/**
 * Read the event positions the model can currently see.
 *
 * `Session.surface.nodes` is the message-producing view in model order, so a
 * committed memory message whose position is absent has been shadowed by
 * compaction even though the log still holds it. A session without a surface
 * (an older stub, or a test double) answers `undefined`, which makes every
 * committed message count as visible.
 * @param session - the Agent's session.
 * @returns the visible positions, or undefined when the session exposes none.
 */
function surfacePositions(session: TurnCollectorSession): ReadonlySet<number> | undefined {
  const surface = (session as { surface?: { nodes?: unknown } }).surface
  const nodes = surface?.nodes
  if (!Array.isArray(nodes)) return undefined
  return new Set(nodes.filter((node): node is number => typeof node === 'number'))
}

/**
 * The slice of a Session this module reads.
 *
 * DSH's `Session` has no `events` array: the committed log is read through
 * `snapshotEvents()`, and every event keeps its payload under `data`. Both
 * facts matter here — reading a non-existent array silently yields an empty
 * turn, and an empty turn is never substantive, so automatic extraction would
 * never run.
 */
export interface TurnCollectorSession {
  readonly header: { readonly cwd?: string }
  snapshotEvents: () => readonly unknown[]
  /**
   * The model-visible surface, when the session exposes one.
   *
   * Compaction never deletes a committed event: it appends a replacement that
   * shadows a range, so `snapshotEvents()` keeps every message while this view
   * drops the shadowed ones. Memory reads both — the log for what was said, the
   * surface for what the model can still see.
   */
  readonly surface?: { readonly nodes: readonly number[] } | undefined
}

/** The slice of an Agent this module reads while collecting a turn. */
export interface TurnCollectorAgent {
  readonly session: TurnCollectorSession
}

/**
 * Read one turn's committed events.
 *
 * An unreadable log answers an empty list — extraction then classifies the
 * turn as having produced nothing, which costs one skipped turn instead of
 * breaking the one that just finished.
 * @param session - the closing Agent's session.
 * @returns the committed events, oldest first.
 */
function readEvents(session: TurnCollectorSession): readonly unknown[] {
  try {
    return session.snapshotEvents() ?? []
  } catch {
    return []
  }
}

/**
 * The `source.kind` a real user message carries.
 *
 * Everything else on the surface is an injection: `agent-instructions`,
 * `runtime-context`, `skill-catalog`, `time-context`, `dsh-memory`, and one
 * `plugin:<id>` per contributing plugin. A `compact-checkpoint` is a summary of
 * text the user already wrote, so counting it as fresh input would file the
 * same words twice.
 */
const HUMAN_SOURCE_KIND = 'user'

/**
 * Whether a `user/message` event is something the user actually typed.
 *
 * An absent `source` counts as human. Every injection DSH writes declares its
 * kind — that declaration is how the surface distinguishes it — so a message
 * with none is the plain shape of a user turn. Deciding the other way would
 * drop the user's own words, which is the more expensive mistake.
 * @param data - the event's `data` payload.
 * @returns true for a real user turn, false for a declared injection.
 */
function isHumanMessage(data: Record<string, unknown>): boolean {
  const message = data['message'] as { source?: { kind?: string } } | undefined
  const source = message?.source ?? (data['source'] as { kind?: string } | undefined)
  if (source === undefined) return true
  return source.kind === HUMAN_SOURCE_KIND
}

/**
 * The position where the closing turn begins.
 *
 * `user/message` events carry no `turn` field — only `assistant/message`,
 * `tool/call` and `tool/result` do — so filtering user text by `data.turn`
 * silently matched nothing and every extraction re-read the whole conversation
 * from its first word. `turn/start` does carry the number, which makes it the
 * one reliable boundary in the log.
 * @param events - the committed events, oldest first.
 * @param turn - the turn being closed.
 * @returns the `turn/start` position, or undefined when the log has no marker.
 */
function turnStartPosition(events: readonly unknown[], turn: number): number | undefined {
  let position: number | undefined
  for (let index = 0; index < events.length; index += 1) {
    const raw = events[index]
    if (typeof raw !== 'object' || raw === null) continue
    const event = raw as { type?: string; data?: { turn?: unknown } }
    if (event.type === 'turn/start' && event.data?.turn === turn) position = index
  }
  return position
}

/**
 * Collect what one closing turn actually produced.
 *
 * The signal set is derived from the session log rather than from model
 * self-report: a turn "did work" when its successful tool calls include a
 * writer, or when the user stated a rule that the caller already flagged.
 *
 * A `tool/result` carries no tool name of its own — it names a `callId` that
 * the matching `tool/call` declared — so the call ids are collected in the
 * same pass. A result whose call event predates the snapshot is left unnamed
 * rather than guessed: an unnamed tool would be neither a writer nor
 * evidence of work.
 * @param agent - the closing Agent.
 * @param turn - the turn number about to close.
 * @returns signals plus the bounded evidence the extractor needs.
 */
export async function collectTurn(
  agent: TurnCollectorAgent,
  turn: number,
): Promise<{ signals: TurnSignals; evidence: Omit<TurnEvidence, 'sessionId' | 'turnId'> }> {
  const events = readEvents(agent.session)
  const userParts: string[] = []
  const assistantParts: string[] = []
  const toolDigest: string[] = []
  const succeededTools: string[] = []
  /** Tool name per call id, from the `tool/call` events of this turn. */
  const callNames = new Map<string, string>()
  // The boundary, not `data.turn`, decides what "this turn" means for user
  // text. When the marker is missing the whole log is read, because dropping
  // the user's own words is worse than reading a wider window: the signals
  // still come from turn-tagged events, so a wider window cannot inflate them.
  const boundary = turnStartPosition(events, turn)

  for (let index = 0; index < events.length; index += 1) {
    const raw = events[index]
    if (typeof raw !== 'object' || raw === null) continue
    const event = raw as { type?: string; data?: Record<string, unknown> }
    const data = event.data
    if (data === undefined) continue
    if (typeof data['turn'] === 'number' && data['turn'] !== turn) continue
    const message = data['message'] as { content?: unknown; toolCallId?: string; isError?: boolean } | undefined
    if (event.type === 'user/message') {
      // Only the user's own words: injections would otherwise fill the bounded
      // window and push the real request out of it.
      if ((boundary === undefined || index >= boundary) && isHumanMessage(data)) {
        userParts.push(textOf(message?.content ?? data['content']))
      }
    }
    if (event.type === 'assistant/message') assistantParts.push(textOf(message?.content))
    if (event.type === 'tool/call') {
      const callId = data['callId']
      const name = data['name']
      if (typeof callId === 'string' && typeof name === 'string') callNames.set(callId, name)
    }
    if (event.type === 'tool/result') {
      // A failed tool wrote nothing, so it must not count as work.
      if (message?.isError === true) continue
      const callId = message?.toolCallId
      const name = typeof callId === 'string' ? callNames.get(callId) : undefined
      if (name === undefined) continue
      succeededTools.push(name)
      toolDigest.push(`${name}: ${textOf(message?.content).slice(0, 200)}`)
    }
  }

  const filesChanged = succeededTools.some(tool => WRITE_TOOLS.has(tool))
  const userText = userParts.join('\n')
  const cwd = agent.session.header.cwd ?? process.cwd()
  return {
    signals: {
      succeededTools,
      filesChanged,
      // The user restating a standing rule is cheap, free evidence that this
      // turn is worth a look even when nothing was written. Matching whole
      // sentences keeps it quiet: concatenated fragments would hit words like
      // "都" that appear in ordinary requests.
      userStatedRule: STATED_RULE.some(marker => userText.includes(marker)),
      producedText: assistantParts.join('').trim() !== '',
      completed: true,
    },
    evidence: {
      cwd,
      projectRoot: resolveProjectRoot(cwd),
      machine: readMachineName(process.env, hostname()),
      userText: userText.slice(0, EVIDENCE_LIMITS.userText),
      assistantText: assistantParts.join('\n').slice(0, EVIDENCE_LIMITS.assistantText),
      toolDigest: toolDigest.slice(0, 40),
      existingMemory: '',
    },
  }
}

/**
 * Phrases in which a user restates a rule rather than asks for work.
 *
 * Deliberately whole sentences and unambiguous markers only: this signal buys
 * an extraction call, so a false positive spends money on ordinary chat.
 */
const STATED_RULE: readonly string[] = [
  '记住',
  '以后都',
  '今后都',
  '一律',
  '每次都',
  '不要再',
  '不准',
  '禁止',
  '永远不',
]

/**
 * Read the plain text of any message content shape.
 * @param content - message content.
 * @returns concatenated text.
 */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => (typeof block === 'object' && block !== null && 'text' in block
      ? String((block as { text: unknown }).text)
      : ''))
    .join('')
}

/**
 * Handle a closing turn end to end, reporting failures without reopening it.
 * @param agent - the closing Agent.
 * @param plugin - the memory plugin.
 * @param store - the hot store, used to snapshot existing memory.
 * @param turn - the closing turn number.
 * @param history - optional history port (unused here; kept for symmetry).
 * @param logger - diagnostic sink.
 */
async function handleTurnStopping(
  agent: AgentLike,
  plugin: MemoryPlugin,
  store: HotStore,
  turn: number,
  history: HistoryPort | undefined,
  logger: MemoryLogger,
): Promise<void> {
  try {
    const { signals, evidence } = await collectTurn(agent, turn)
    if (!isSubstantive(signals)) return
    const existing = (await store.readAll()).map(part => part.markdown).join('\n')
    await plugin.onTurnStopping(agent.id, turn, signals, { ...evidence, existingMemory: existing })
  } catch (error) {
    logger.warn(`memory: turn ${turn} extraction skipped: ${error instanceof Error ? error.message : String(error)}`)
  }
  void history
}
