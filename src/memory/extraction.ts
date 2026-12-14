/**
 * Automatic extraction after a substantive turn.
 *
 * The cost rule is the whole design: ordinary chat must cost nothing, so a free
 * classifier decides first, and only a turn that produced work reaches the
 * bounded extractor. Idempotency lives in its own state file keyed by
 * `sessionId + turnId + policyVersion` — that state is not memory content and is
 * never injected into a prompt.
 *
 * @module memory/extraction
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** Bump when the extraction policy changes enough to warrant re-processing. */
export const EXTRACTION_POLICY_VERSION = 1

/** Free signals that mark a turn as worth inspecting. */
export interface TurnSignals {
  /** Tool names that ran successfully in this turn. */
  readonly succeededTools?: readonly string[]
  /** Whether any file was created or modified. */
  readonly filesChanged?: boolean
  /** Whether the user stated a rule or preference in this turn. */
  readonly userStatedRule?: boolean
  /** Whether the turn produced a deliverable the user can open. */
  readonly deliveredArtifact?: boolean
  /** Whether the turn ended by completing (not cancelled, failed, or blocked). */
  readonly completed?: boolean
  /** Whether the assistant produced any text at all. */
  readonly producedText?: boolean
}

/** Tools whose success signals real work rather than inspection. */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'office_render',
  'office_convert',
  'office_recalculate',
  'present',
])

/** Tools that only read; a turn made of these alone is not work. */
const READ_TOOLS = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'web_search',
  'web_fetch',
  'read_page',
  'x_search',
  'todo',
])

/**
 * Decide whether a turn is worth a bounded extraction.
 *
 * Deliberately conservative: only a completed turn that changed something, or
 * one where the user stated a rule, qualifies. A read-only or failed turn costs
 * nothing.
 * @param signals - what the turn produced.
 * @returns true when extraction may run.
 */
export function isSubstantive(signals: TurnSignals): boolean {
  if (signals.completed === false) return false
  if (signals.producedText === false) return false
  if (signals.userStatedRule === true) return true
  if (signals.filesChanged === true) return true
  if (signals.deliveredArtifact === true) return true
  const tools = signals.succeededTools ?? []
  if (tools.length === 0) return false
  const wrote = tools.some(tool => WRITE_TOOLS.has(tool))
  if (wrote) return true
  // Reading alone is never work; a turn of only reads costs no model call.
  return tools.some(tool => !READ_TOOLS.has(tool) && !tool.startsWith('memory_') && !tool.startsWith('session_'))
}

/** One extracted candidate, as the extractor reports it. */
export interface MemoryCandidate {
  readonly scope: 'user' | 'project' | 'brain'
  readonly section: string
  readonly text: string
  readonly confidence: number
  /** For a correction: the existing text this replaces. */
  readonly supersedes?: string
  /** For brain memory: what kind of fact this is. */
  readonly kind?: string
  /**
   * Only when the fact is true on one machine alone.
   *
   * The extractor decides; the plugin never assumes. A fact stamped with a
   * machine it does not belong to reads to the model as machine-specific, so a
   * general rule would get hedged against.
   */
  readonly machine?: string
}

/** State of one extraction attempt. */
export type ExtractionState = 'pending' | 'succeeded' | 'empty' | 'failed'

/** Persisted record for one turn. */
export interface ExtractionRecord {
  readonly state: ExtractionState
  readonly at: string
  readonly written?: number
  readonly reason?: string
}

/** The idempotency key for one turn. */
export function extractionKey(sessionId: string, turnId: number | string, policyVersion = EXTRACTION_POLICY_VERSION): string {
  return `${sessionId}#${String(turnId)}#${policyVersion}`
}

/**
 * The persisted extraction ledger.
 *
 * Every write re-reads the file first and replaces it atomically enough for the
 * plugin's single-writer usage; a corrupt file resets to empty state so a bad
 * ledger can never block future extractions permanently.
 */
export class ExtractionLedger {
  readonly #path: string
  #cache: Record<string, ExtractionRecord> | undefined

  constructor(path: string) {
    this.#path = path
  }

  /** Absolute path of the ledger file. */
  get path(): string {
    return this.#path
  }

  async #load(): Promise<Record<string, ExtractionRecord>> {
    if (this.#cache !== undefined) return this.#cache
    try {
      const parsed: unknown = JSON.parse(await readFile(this.#path, 'utf8'))
      this.#cache = typeof parsed === 'object' && parsed !== null
        ? parsed as Record<string, ExtractionRecord>
        : {}
    } catch {
      this.#cache = {}
    }
    return this.#cache
  }

  /**
   * Look up one turn.
   * @param key - the idempotency key.
   * @returns the record, or undefined when never attempted.
   */
  async get(key: string): Promise<ExtractionRecord | undefined> {
    return (await this.#load())[key]
  }

  /**
   * Decide whether this turn still needs work.
   *
   * `pending` is retried; `succeeded` and `empty` are terminal, so a repeated
   * notification cannot extract the same turn twice.
   * @param key - the idempotency key.
   * @returns true when the extractor should run.
   */
  async shouldRun(key: string): Promise<boolean> {
    const record = await this.get(key)
    return record === undefined || record.state === 'pending' || record.state === 'failed'
  }

  /**
   * Record the outcome of one attempt.
   * @param key - the idempotency key.
   * @param record - the outcome.
   */
  async record(key: string, record: ExtractionRecord): Promise<void> {
    const state = await this.#load()
    state[key] = record
    await mkdir(dirname(this.#path), { recursive: true })
    await writeFile(this.#path, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  /**
   * Drop the in-memory copy so the next read sees external edits.
   */
  invalidate(): void {
    this.#cache = undefined
  }
}

/** The bounded extractor's model port. */
export interface ExtractorModel {
  /**
   * Ask the model for candidates.
   * @param input - bounded turn evidence.
   * @returns the raw JSON reply.
   */
  complete(input: { system: string; user: string; maxTokens: number; signal?: AbortSignal }): Promise<string>
}

/** What the extractor receives about one turn. */
export interface TurnEvidence {
  readonly sessionId: string
  readonly turnId: number | string
  readonly cwd: string
  readonly projectRoot: string
  readonly machine: string
  /** The user's own words for this turn, bounded by the caller. */
  readonly userText: string
  /** The assistant's final answer, bounded by the caller. */
  readonly assistantText: string
  /** Short summaries of tool results that produced work. */
  readonly toolDigest: readonly string[]
  /** Existing user/project memory, so the extractor does not duplicate it. */
  readonly existingMemory: string
}

/** Hard input bounds; a long turn must not become a long model call. */
export const EVIDENCE_LIMITS = {
  userText: 2000,
  assistantText: 3000,
  toolDigest: 1500,
  existingMemory: 4000,
} as const

/**
 * Trim a text to a character bound.
 * @param text - input text.
 * @param limit - maximum characters.
 * @returns the text, truncated with an ellipsis when needed.
 */
function bound(text: string, limit: number): string {
  const trimmed = text.trim()
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}…`
}

/**
 * Prompt used for extraction.
 *
 * Three rules here are load-bearing and each fixes a failure that was observed,
 * not imagined:
 *
 * - **Grounding.** Without it the extractor inferred the user's role, skill
 *   level, and temperament from topic and tone, and filed the guess as fact. A
 *   wrong fact misleads every later session, so an unsupported candidate must
 *   lose to no candidate.
 * - **The negative list.** A memory entry outlives the condition that produced
 *   it. "This tool is broken" hardens into a refusal the model cites against
 *   itself long after the tool was fixed, and a missing binary or unset
 *   credential is something the user repairs, not a durable rule.
 * - **The empty answer.** Extraction runs on an auxiliary call after real work;
 *   a prompt that only describes what to save pressures the model to save
 *   something, which is how a session ends up restating what it just discussed.
 *
 * Kept free of examples that could be copied verbatim into memory: the reply is
 * parsed strictly, and a model quoting the prompt would write the prompt.
 */
export const EXTRACTION_SYSTEM_PROMPT = [
  '你是记忆提取器。只输出 JSON，不要解释。',
  '从这一轮工作里挑出值得长期记住的内容。没有合格的就返回 {"candidates":[]}——空结果是正常且常见的，不要为了凑数而记录。',
  '',
  '【接地要求】',
  '只记录本轮对话里能找到出处的事实：用户说过的话，或工具/命令的真实输出。',
  '禁止从话题、语气、用词、用过的工具去推断用户的身份、水平、角色、情绪或性格。',
  '一次性请求不得升格为长期偏好，除非用户明确说「以后/总是/每次/记住」这类标记，或直说「我讨厌 X / 别再用 Y」。',
  '拿不准就不记：一条错的记忆会误导之后每一次会话，代价高于漏记。',
  '',
  '【值得记】',
  '用户明确表达的稳定偏好或立下的规矩；当前项目的长期约定与架构决策及理由；',
  '已验证可复用的排障结论与做法；关键成果；外部服务确实成立的调用约束。',
  '',
  '【不要记】',
  '寒暄、临时进度、一次性请求、可从代码或配置文件直接读到的信息、密钥与个人信息、已在 existingMemory 里的内容。',
  '环境依赖型失败：缺命令、未配置凭据、装包报错、初次安装的路径不匹配。这些用户能修好，不是持久规则。',
  '对工具或能力的负面断言（“X 用不了”“Y 坏了”“不能从 Z 里调用 W”）。这类话会固化成日后自我拒绝的理由，哪怕问题早已修好；',
  '若某次失败有真正的解法，只记那个解法（装什么、配哪个变量、换哪条路），不记故障本身。',
  '本次会话内已经解决的临时错误；重试即可恢复的抖动，要记的是重试这个做法而不是那次失败。',
  '未解决的失败：试了几种办法都没成时，不得把失败的尝试写成“可靠流程”或“推荐做法”。',
  '外部服务的限流、风控、额度上限，只记“怎么绕”（换源、限流、退避、单次上限），不记“它坏了”。',
  '',
  '【scope】',
  '只有三个，按「这条事实离开什么范围就失效」来选：',
  '  user —— 换项目、换机器都成立：用户的稳定偏好与长期规则。本机事实不要写进 user（每会话注入、额度有限）。',
  '  project —— 只在这个仓库成立：项目约定、架构决策、只对本项目有意义的变量和路径。',
  '  brain —— 值得长期沉淀的知识：排障结论、外部服务与 API 的调用约束、决策理由、成果；本机公共开发信息（路径、盘符、已装工具、环境差异）也进 brain。',
  '外部接口的行为、第三方服务的限制、通用工具或宿主的用法，都属于 brain，不要写进 user。',
  '【machine】字段只在「这条事实只对某台机器成立」时才填（brain 本机条目用），值取下面「机器：」后面的名字。',
  '通用结论、跨机器都成立的做法，一律不要填 machine —— 填了会让人误以为它只适用那台机器。',
  '一条事实只进一个 scope，不要同时写进两个。',
  '',
  '【纠正】',
  '纠正已有内容时用 supersedes 填 existingMemory 里那一行原文；改错的那句就地改，不要追加一条相反的说法。',
  '',
  '【输出格式】',
  '{"candidates":[{"scope":"user|project|brain","section":"章节名","text":"一句话事实","confidence":0-1,"supersedes":"可选","kind":"可选","machine":"可选"}]}',
].join('\n')

/**
 * Compose the user message for one extraction.
 * @param evidence - bounded turn evidence.
 * @returns the prompt body.
 */
export function extractionPrompt(evidence: TurnEvidence): string {
  return [
    `项目：${evidence.projectRoot}`,
    `机器：${evidence.machine}`,
    '',
    '用户本轮输入：',
    bound(evidence.userText, EVIDENCE_LIMITS.userText),
    '',
    '助手最终结论：',
    bound(evidence.assistantText, EVIDENCE_LIMITS.assistantText),
    '',
    '本轮产出摘要：',
    bound(evidence.toolDigest.join('\n'), EVIDENCE_LIMITS.toolDigest) || '（无）',
    '',
    '已有记忆：',
    bound(evidence.existingMemory, EVIDENCE_LIMITS.existingMemory) || '（无）',
  ].join('\n')
}

/**
 * Parse the extractor's reply into candidates.
 *
 * A model that answers with prose or a broken object yields no candidates
 * rather than an exception: extraction failure must never reach the user.
 * @param reply - raw model output.
 * @returns the candidates it could read.
 */
export function parseCandidates(reply: string): MemoryCandidate[] {
  const start = reply.indexOf('{')
  const end = reply.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(reply.slice(start, end + 1))
  } catch {
    return []
  }
  if (typeof parsed !== 'object' || parsed === null) return []
  const raw = (parsed as { candidates?: unknown }).candidates
  if (!Array.isArray(raw)) return []
  const candidates: MemoryCandidate[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const scope = record.scope
    const text = typeof record.text === 'string' ? record.text.trim() : ''
    const section = typeof record.section === 'string' ? record.section.trim() : ''
    const confidence = typeof record.confidence === 'number' ? record.confidence : 0
    if (text === '' || section === '') continue
    if (scope !== 'user' && scope !== 'project' && scope !== 'brain') continue
    // A low-confidence guess is worse than no memory: it invites wrong facts.
    if (confidence < 0.5) continue
    candidates.push({
      scope,
      section,
      text,
      confidence,
      ...(typeof record.supersedes === 'string' && record.supersedes.trim() !== ''
        ? { supersedes: record.supersedes.trim() }
        : {}),
      ...(typeof record.kind === 'string' && record.kind.trim() !== '' ? { kind: record.kind.trim() } : {}),
      ...(typeof record.machine === 'string' && record.machine.trim() !== '' ? { machine: record.machine.trim() } : {}),
    })
  }
  return candidates
}

/** Outcome of one extraction run. */
export interface ExtractionOutcome {
  readonly state: ExtractionState
  readonly written: number
  readonly detail?: string
}

/** Everything the runner needs. */
export interface ExtractionRunnerDeps {
  readonly ledger: ExtractionLedger
  readonly model: ExtractorModel
  readonly apply: (candidate: MemoryCandidate, evidence: TurnEvidence) => Promise<void>
  readonly readExisting: (evidence: Pick<TurnEvidence, 'projectRoot' | 'machine'>) => Promise<string>
  readonly logger: { warn(message: string): void }
  /** Maximum candidates applied per turn, so one reply cannot flood memory. */
  readonly maxCandidates?: number
}

/**
 * Run one bounded extraction for a turn, at most once per key.
 */
export class ExtractionRunner {
  readonly #deps: ExtractionRunnerDeps

  constructor(deps: ExtractionRunnerDeps) {
    this.#deps = deps
  }

  /**
   * Extract from one turn.
   * @param evidence - bounded turn evidence.
   * @param signal - cancellation from the owning turn.
   * @returns the outcome; already-processed turns report their earlier state.
   */
  async run(evidence: TurnEvidence, signal?: AbortSignal): Promise<ExtractionOutcome> {
    const key = extractionKey(evidence.sessionId, evidence.turnId)
    if (!await this.#deps.ledger.shouldRun(key)) {
      const previous = await this.#deps.ledger.get(key)
      return { state: previous?.state ?? 'empty', written: 0, detail: '该回合已处理过' }
    }
    await this.#deps.ledger.record(key, { state: 'pending', at: new Date().toISOString() })
    try {
      const existingMemory = await this.#deps.readExisting(evidence)
      const reply = await this.#deps.model.complete({
        system: EXTRACTION_SYSTEM_PROMPT,
        user: extractionPrompt({ ...evidence, existingMemory }),
        maxTokens: 600,
        ...(signal === undefined ? {} : { signal }),
      })
      const candidates = parseCandidates(reply).slice(0, this.#deps.maxCandidates ?? 5)
      let written = 0
      for (const candidate of candidates) {
        try {
          await this.#deps.apply(candidate, evidence)
          written += 1
        } catch (error) {
          // One rejected candidate (duplicate, limit, ambiguity) must not lose
          // the others; the reason is logged without memory content.
          this.#deps.logger.warn(
            `memory: candidate rejected (${candidate.scope}/${candidate.section}): ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
      }
      const state: ExtractionState = candidates.length === 0 ? 'empty' : 'succeeded'
      await this.#deps.ledger.record(key, { state, at: new Date().toISOString(), written })
      return { state, written }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      await this.#deps.ledger.record(key, { state: 'failed', at: new Date().toISOString(), reason })
      this.#deps.logger.warn(`memory: extraction failed for turn ${String(evidence.turnId)}: ${reason}`)
      return { state: 'failed', written: 0, detail: reason }
    }
  }
}

/**
 * Compose the ledger path inside the user memory root.
 * @param userRoot - the user memory root.
 * @returns the ledger file path.
 */
export function extractionLedgerPath(userRoot: string): string {
  return join(userRoot, 'state', 'extractions.json')
}
