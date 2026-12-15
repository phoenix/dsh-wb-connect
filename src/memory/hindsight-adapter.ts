/**
 * The cold-memory adapter.
 *
 * Talks to Hindsight over its own HTTP contract, not through the model's MCP
 * tools: lifecycle decisions belong to this plugin, so the plugin makes the
 * calls. Two facts were verified against the running service before this file
 * was written:
 *
 * - `tags_match: 'any'` silently includes untagged memories, so a scope filter
 *   must use `all_strict` (or `tag_groups` with `all_strict` leaves);
 * - a scope union is expressed with `tag_groups: [{ or: [...] }]`, because
 *   `tags` plus `all_strict` means AND.
 *
 * Cost policy stays where the user put it: `mid` budget, 1024 output tokens,
 * never `reflect`.
 *
 * @module memory/hindsight-adapter
 */

import type { BrainInvalidateCandidate, BrainInvalidateOutcome, BrainMemoryHit, BrainMemoryPort, BrainPatchOutcome } from './tools.ts'

/** Budget levels the service accepts. */
type RecallBudget = 'low' | 'mid' | 'high'

/** The bank used when the user names none; a long-standing user policy. */
export const DEFAULT_HINDSIGHT_BANK = 'coding'

/**
 * Reduce whatever the user pasted to the REST root.
 *
 * Two shapes arrive in practice. One is a base URL, possibly with a trailing
 * slash. The other is the MCP endpoint this same server also publishes
 * (`http://host:8888/mcp`): it reaches the same process but 404s every REST
 * path, because `/v1/...` below it is not a route. Both name the same service,
 * so the suffix is dropped instead of asking the user to notice the difference.
 *
 * An API path below the root (`.../v1/default/banks/coding`) is cut for the
 * same reason: the adapter appends its own path, and a kept prefix would double
 * it.
 * @param raw - the value from the configuration.
 * @returns the REST root, without a trailing slash.
 */
export function normalizeHindsightUrl(raw: string): string {
  let url = raw.trim().replace(/\/+$/, '')
  url = url.replace(/\/(?:mcp|sse)(?:\/.*)?$/i, '')
  url = url.replace(/\/v1(?:\/.*)?$/i, '')
  return url.replace(/\/+$/, '')
}

/** Options for {@link probeHindsight}. */
export interface ProbeOptions {
  /** Per-request timeout; short because this runs while the user waits. */
  readonly timeoutMs?: number
  /** Injected fetch, for tests. */
  readonly fetch?: typeof fetch
}

/**
 * Ask the service whether it is there and knows the bank.
 *
 * Configuration used to be saved unverified, so an unreachable endpoint or a
 * misspelled bank surfaced much later as a recall that silently returned
 * nothing. The bank's own stats route answers both questions at once: 200 means
 * reachable and the bank exists, 404 means the bank does not, and anything else
 * is the endpoint's own answer.
 *
 * The reason is returned rather than thrown: the caller shows it verbatim and
 * refuses the save, which is the only moment the user is still looking.
 * @param baseUrl - REST root, as {@link normalizeHindsightUrl} returns it.
 * @param bankId - the bank to look up.
 * @param options - timeout and injected fetch.
 * @returns `undefined` when the endpoint is usable, or why it is not.
 */
export async function probeHindsight(
  baseUrl: string,
  bankId: string,
  options: ProbeOptions = {},
): Promise<string | undefined> {
  const base = normalizeHindsightUrl(baseUrl)
  if (base === '') return 'Hindsight 地址为空，无法校验连通性。'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 3000)
  try {
    const response = await (options.fetch ?? fetch)(
      `${base}/v1/default/banks/${encodeURIComponent(bankId)}/stats`,
      { method: 'GET', headers: { accept: 'application/json' }, signal: controller.signal },
    )
    if (response.ok) return undefined
    if (response.status === 404) return `Hindsight 上没有名为「${bankId}」的记忆库，请核对记忆库名称。`
    return `Hindsight 返回 HTTP ${response.status}（${base}）。`
  } catch (error: unknown) {
    const aborted = controller.signal.aborted
    const reason = error instanceof Error ? error.message : String(error)
    return aborted
      ? `连接 Hindsight 超时（${base}），请确认服务已启动且地址可达。`
      : `无法连接 Hindsight（${base}）：${reason}`
  } finally {
    clearTimeout(timer)
  }
}

/** Options for {@link HindsightAdapter}. */
export interface HindsightAdapterOptions {
  /** Service base URL, without a trailing slash. */
  readonly baseUrl: string
  /** Knowledge bank id. */
  readonly bankId: string
  /** Optional bearer token; never logged. */
  readonly token?: string | undefined
  /** Machine name attached to facts that differ per machine. */
  readonly machine?: string | undefined
  /**
   * Stable project key attached to every non-user fact.
   *
 * A repository directory name, not a path: see {@link brainTags}.
   */
  readonly projectId?: string | undefined
  /** Per-request timeout. */
  readonly timeoutMs?: number
  /** Injected fetch, for tests. */
  readonly fetch?: typeof fetch
}

/** One recall result as the service returns it. */
interface RecallResult {
  readonly id?: string
  readonly text?: string
  readonly type?: string
  readonly tags?: readonly string[]
  readonly metadata?: Record<string, string>
  readonly mentioned_at?: string
  readonly occurred_start?: string
}

/** One recall response envelope. */
interface RecallResponse {
  readonly results?: readonly RecallResult[]
}

/** One memory unit as the list and get endpoints return it. */
interface MemoryUnitRow {
  readonly id?: string
  readonly text?: string
  readonly type?: string
  readonly fact_type?: string
  readonly state?: string
  readonly source_memory_ids?: readonly string[]
}

/** The list-response envelope. */
interface ListMemoriesResponse {
  readonly items?: readonly MemoryUnitRow[]
  readonly total?: number
}

/**
 * Build the tag set written with every brain fact.
 *
 * The bank is one shared knowledge base, so a fact has to carry the provenance
 * a later answer needs: which writer, which scope, which project, which
 * machine. A tag is only added when the value genuinely exists — a session
 * outside any project must not claim `project:undefined`.
 *
 * `project:` is the repository's directory name, not its absolute path. The
 * path differs per machine and moves with the repo, so it would split one
 * project's facts into two unrelated groups; the name survives both. Two
 * different repos sharing a directory name is the accepted cost — the machine
 * and the fact text still tell them apart.
 *
 * The project tag is attached regardless of scope. A brain fact is the only
 * kind that reaches the service, and "which project decided this" is exactly
 * what a recall across projects needs to know.
 *
 * The machine tag is the opposite: it is attached only when the fact really is
 * bound to one machine. Stamping every fact with the writer's host name made a
 * general convention read as machine-specific, so the model hedged about a rule
 * that holds everywhere — the tag now answers "is this true only there?", not
 * "where was this typed?".
 * @param input - the fact being written.
 * @param adapter - defaults from configuration.
 * @returns the tags to attach.
 */
export function brainTags(
  input: { scope: string; kind: string; machine?: string | undefined },
  adapter: { machine?: string | undefined; projectId?: string | undefined },
): string[] {
  const tags = ['source:dsh', `scope:${input.scope}`, `kind:${input.kind}`]
  // Only an explicit machine, or a `user` fact — the scope that holds
  // machine-bound environment facts — may claim one. The adapter's host name is
  // a fallback for those two, never a default for every fact.
  const machine = input.machine ?? (input.scope === 'user' ? adapter.machine : undefined)
  if (machine !== undefined && machine.trim() !== '') tags.push(`machine:${machine.trim()}`)
  // A user preference spans projects, so it does not claim one: a `project:` tag
  // there would assert something false about where the fact applies.
  if (input.scope !== 'user' && adapter.projectId !== undefined && adapter.projectId.trim() !== '') {
    tags.push(`project:${adapter.projectId.trim()}`)
  }
  return tags
}

/**
 * Recover a project name from a fact that predates the `project:` tag.
 *
 * Every entry this plugin has written names its repository in the text —
 * "<repo> 的…" — so older facts are not attributeless. Returning undefined
 * rather than guessing keeps a fact that names no project out of a project,
 * which is the honest answer for a user preference or a bare tool note.
 * @param text - the fact text.
 * @param known - project names this session knows about, tried first so a fact
 * about one repo is not attributed to another it happens to mention.
 * @returns the project name, or undefined.
 */
function projectFromText(
  text: string,
  known: readonly string[],
): string | undefined {
  const named = known.find(name => name.trim() !== '' && text.includes(name))
  if (named !== undefined) return named
  // A repository name is one bare word; the trailing 的 is how every generated
  // entry joins it to the statement, so the pattern stops at the first real
  // separator instead of swallowing a phrase.
  const match = /([A-Za-z0-9][A-Za-z0-9._-]{2,})\s*的/.exec(text)
  return match?.[1]
}

/**
 * Pull the tag value with a given prefix.
 * @param tags - tags on one result.
 * @param prefix - prefix to look for.
 * @returns the trimmed value, or undefined.
 */
function tagValue(tags: readonly string[] | undefined, prefix: string): string | undefined {
  const found = tags?.find(tag => tag.startsWith(prefix))
  return found === undefined ? undefined : found.slice(prefix.length)
}

/**
 * The Hindsight-backed cold-memory port.
 */
export class HindsightAdapter implements BrainMemoryPort {
  readonly #options: HindsightAdapterOptions
  readonly #fetch: typeof fetch

  constructor(options: HindsightAdapterOptions) {
    // Normalized here as well as on save: a profile edited by hand still has to
    // reach the REST root, and `.../mcp` 404s every path this adapter appends.
    this.#options = { ...options, baseUrl: normalizeHindsightUrl(options.baseUrl) }
    this.#fetch = options.fetch ?? fetch
  }

  #headers(): Record<string, string> {
    return this.#options.token === undefined ? {} : { authorization: `Bearer ${this.#options.token}` }
  }

  /**
   * Run one request with a timeout and a stable error shape.
   * @param path - path below the API root.
   * @param body - JSON body for POST/PATCH, ignored otherwise.
   * @param method - HTTP method.
   * @returns the parsed JSON body.
   */
  async #request<T>(path: string, body: unknown, method: string): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? 8000)
    try {
      const response = await this.#fetch(`${this.#options.baseUrl}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...this.#headers() },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(`Hindsight ${path} failed with HTTP ${response.status}`)
      }
      return (await response.json()) as T
    } finally {
      clearTimeout(timer)
    }
  }

  /** POST one JSON body to the bank API. */
  async #post<T>(path: string, body: unknown): Promise<T> {
    return this.#request<T>(path, body, 'POST')
  }

  /** Bank-scoped path with the bank id URL-encoded. */
  #bankPath(suffix: string): string {
    return `/v1/default/banks/${encodeURIComponent(this.#options.bankId)}${suffix}`
  }

  /** One GET against the bank API. */
  async #get<T>(path: string): Promise<T> {
    return this.#request<T>(path, undefined, 'GET')
  }

  /** One PATCH against the bank API. */
  async #patch<T>(path: string, body: unknown): Promise<T> {
    return this.#request<T>(path, body, 'PATCH')
  }

  /**
   * Recall facts from the bank.
   *
   * Unfiltered by design. The bank is one shared knowledge base — this plugin,
   * MCP clients and other harnesses all write into it — so the bank id already
   * is the scope and any tag filter would hide facts whose tags another writer
   * chose. A filter also has to agree with the write side, and the previous
   * pair did not: writes stamped `scope:brain` while the query asked for
   * `scope:user`/`scope:project`, so recall silently returned nothing against a
   * bank holding dozens of facts.
   *
   * Narrowing is the model's job, and the tags on each hit are what it decides
   * with.
   * @param input - query, budget, and token cap.
   * @returns deduplicated hits.
   */
  async recall(input: {
    query: string
    budget: RecallBudget
    maxTokens: number
  }): Promise<readonly BrainMemoryHit[]> {
    const known = this.#options.projectId === undefined ? [] : [this.#options.projectId]
    const response = await this.#post<RecallResponse>(
      `/v1/default/banks/${encodeURIComponent(this.#options.bankId)}/memories/recall`,
      {
        query: input.query,
        budget: input.budget,
        max_tokens: input.maxTokens,
      },
    )
    const seen = new Set<string>()
    const hits: BrainMemoryHit[] = []
    for (const result of response.results ?? []) {
      const text = result.text?.trim()
      if (text === undefined || text === '') continue
      const key = text.replace(/\s+/g, ' ')
      if (seen.has(key)) continue
      seen.add(key)
      const kind = tagValue(result.tags, 'kind:')
      // Facts written before the project tag existed still say which repo they
      // belong to, so the fallback keeps the "where did this come from" answer
      // instead of returning a hit with no provenance.
      const project = tagValue(result.tags, 'project:') ?? projectFromText(text, known)
      const machine = tagValue(result.tags, 'machine:')
      const observedAt = result.mentioned_at ?? result.occurred_start
      hits.push({
        ...(result.id === undefined ? {} : { id: result.id }),
        text,
        ...(kind === undefined ? {} : { kind }),
        ...(project === undefined ? {} : { project }),
        ...(machine === undefined ? {} : { machine }),
        ...(observedAt === undefined ? {} : { observedAt }),
      })
    }
    return hits
  }

  /**
   * Submit one fact for extraction and storage.
   * @param input - the fact, its scope, and an optional evidence line.
   * @returns whether the service accepted the submission.
   */
  async retain(input: {
    text: string
    scope: string
    kind: string
    machine?: string
    evidence?: string
  }): Promise<{ accepted: boolean; detail: string }> {
    const content = input.evidence === undefined || input.evidence.trim() === ''
      ? input.text
      : `${input.text}\n\n依据：${input.evidence}`
    // The retain endpoint takes `content`, not `text`; the knowledge-base
    // ingest path is a different feature and 404s for a memory bank.
    await this.#post<unknown>(
      `/v1/default/banks/${encodeURIComponent(this.#options.bankId)}/memories`,
      {
        items: [{
          content,
          tags: brainTags(input, this.#options),
        }],
        async: true,
      },
    )
    return {
      accepted: true,
      detail: '已提交到知识库队列。提交成功不等于已经可以召回；后台抽取完成后才会命中。',
    }
  }

  /**
   * Invalidate one entry in the bank (soft-delete: excluded from recall).
   *
   * Resolution mirrors hot memory's `locateEntry`: an exact text hit wins, a
   * unique prefix is accepted, anything else is reported with candidates
   * instead of guessed. An `id` skips the search entirely — it is the only
   * unambiguous address, which is why an ambiguous result carries ids.
   *
   * Observations are derived and cannot be curated directly, so an observation
   * is resolved through its source facts: exactly one source is invalidated,
   * several are reported as candidates.
   * @param input - `id` wins over `match`; `section` is accepted for symmetry with hot memory and ignored here.
   * @returns the outcome; HTTP failures are reported as `rejected`.
   */
  async invalidate(input: {
    match?: string
    id?: string
    section?: string
  }): Promise<BrainInvalidateOutcome> {
    const id = (input.id ?? '').trim()
    const match = (input.match ?? '').trim()
    try {
      if (id !== '') return await this.#invalidateById(id)
      if (match === '') {
        return { status: 'rejected', detail: 'brain invalidate 需要 match 或 id。' }
      }
      return await this.#invalidateByMatch(match)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { status: 'rejected', detail: `知识库作废请求失败：${message}` }
    }
  }

  /** Invalidate the unit with this id, resolving observations through their sources. */
  async #invalidateById(id: string): Promise<BrainInvalidateOutcome> {
    const unit = await this.#get<MemoryUnitRow>(this.#bankPath(`/memories/${encodeURIComponent(id)}`))
    return this.#invalidateUnit(unit)
  }

  /** Invalidate a resolved unit; observations defer to their source facts. */
  async #invalidateUnit(unit: MemoryUnitRow): Promise<BrainInvalidateOutcome> {
    const id = unit.id ?? ''
    const text = normalizeText(unit.text ?? '')
    const type = unit.type ?? unit.fact_type ?? ''
    if (unit.state === 'invalidated') {
      return {
        status: 'invalidated',
        id,
        detail: `该条目已是作废状态，未重复操作：${text}`,
      }
    }
    if (type === 'observation') {
      const sources = unit.source_memory_ids ?? []
      if (sources.length === 0) {
        return {
          status: 'rejected',
          detail: `命中的是派生观察（observation），无法直接作废，且它没有可追溯的源头事实：${text}`,
        }
      }
      if (sources.length > 1) {
        const candidates: BrainInvalidateCandidate[] = []
        for (const sourceId of sources) {
          const source = await this.#get<MemoryUnitRow>(
            this.#bankPath(`/memories/${encodeURIComponent(sourceId)}`),
          )
          candidates.push({ id: source.id ?? sourceId, text: normalizeText(source.text ?? '') })
        }
        return {
          status: 'ambiguous',
          candidates,
          detail: `命中的是派生观察，源头有 ${candidates.length} 条事实，请指定 id 作废其中一条：\n${candidateLines(candidates)}`,
        }
      }
      const source = await this.#get<MemoryUnitRow>(
        this.#bankPath(`/memories/${encodeURIComponent(sources[0]!)}`),
      )
      return this.#invalidateUnit(source)
    }
    await this.#patch(this.#bankPath(`/memories/${encodeURIComponent(id)}`), { state: 'invalidated' })
    return {
      status: 'invalidated',
      id,
      detail: `已在知识库中作废（软删除，之后不会再被召回；条目本身仍保留在库中备查）：${text}`,
    }
  }

  /** Locate the rows whose text equals or starts with the match, in preference order. */
  async #candidateRows(match: string): Promise<readonly MemoryUnitRow[]> {
    const wanted = normalizeText(match)
    const query = encodeURIComponent(match)
    const response = await this.#get<ListMemoriesResponse>(
      this.#bankPath(`/memories/list?q=${query}&limit=50`),
    )
    const rows = response.items ?? []
    // Keep invalidated rows in the pool: an already-invalidated exact hit must
    // report "already invalidated" instead of pretending it does not exist.
    const valid = rows.filter(row => (row.text ?? '').trim() !== '')
    const exact = valid.filter(row => normalizeText(row.text ?? '') === wanted)
    return exact.length > 0 ? exact : valid.filter(row => normalizeText(row.text ?? '').startsWith(wanted))
  }

  /**
   * Rewrite one entry's text in the bank.
   *
   * Same addressing as {@link invalidate}: an exact text hit wins, a unique
   * prefix is accepted, an `id` skips the search. Observations are derived and
   * cannot be curated directly, so an observation is resolved through its
   * source facts. The PATCH body is `{ text }` — Hindsight's
   * UpdateMemoryRequest re-embeds the memory and drops its derived
   * observations.
   * @param input - `id` wins over `match`; `text` is the replacement.
   * @returns the outcome; HTTP failures are reported as `rejected`.
   */
  async patch(input: { match?: string; id?: string; text: string }): Promise<BrainPatchOutcome> {
    const text = (input.text ?? '').trim()
    if (text === '') return { status: 'rejected', detail: 'brain patch 需要 text。' }
    const id = (input.id ?? '').trim()
    const match = (input.match ?? '').trim()
    try {
      if (id !== '') {
        const unit = await this.#get<MemoryUnitRow>(this.#bankPath(`/memories/${encodeURIComponent(id)}`))
        return await this.#patchUnit(unit, text)
      }
      if (match === '') return { status: 'rejected', detail: 'brain patch 需要 match 或 id。' }
      return await this.#patchByMatch(match, text)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { status: 'rejected', detail: `知识库改写请求失败：${message}` }
    }
  }

  /** Rewrite a resolved unit's text; observations defer to their source facts. */
  async #patchUnit(unit: MemoryUnitRow, text: string): Promise<BrainPatchOutcome> {
    const id = unit.id ?? ''
    const current = normalizeText(unit.text ?? '')
    const type = unit.type ?? unit.fact_type ?? ''
    if (unit.state === 'invalidated') {
      return { status: 'rejected', detail: `该条目已作废，不能改写：${current}` }
    }
    if (type === 'observation') {
      const sources = unit.source_memory_ids ?? []
      if (sources.length === 0) {
        return {
          status: 'rejected',
          detail: `命中的是派生观察（observation），无法直接改写，且它没有可追溯的源头事实：${current}`,
        }
      }
      if (sources.length > 1) {
        const candidates: BrainInvalidateCandidate[] = []
        for (const sourceId of sources) {
          const source = await this.#get<MemoryUnitRow>(
            this.#bankPath(`/memories/${encodeURIComponent(sourceId)}`),
          )
          candidates.push({ id: source.id ?? sourceId, text: normalizeText(source.text ?? '') })
        }
        return {
          status: 'ambiguous',
          candidates,
          detail: `命中的是派生观察，源头有 ${candidates.length} 条事实，请指定 id 改写其中一条：\n${candidateLines(candidates)}`,
        }
      }
      const source = await this.#get<MemoryUnitRow>(
        this.#bankPath(`/memories/${encodeURIComponent(sources[0]!)}`),
      )
      return this.#patchUnit(source, text)
    }
    await this.#patch(this.#bankPath(`/memories/${encodeURIComponent(id)}`), { text })
    return {
      status: 'patched',
      id,
      detail: `已在知识库中改写该条目：${text}`,
    }
  }

  /** Locate a unit by text and rewrite it when the match is unique. */
  async #patchByMatch(match: string, text: string): Promise<BrainPatchOutcome> {
    const pool = await this.#candidateRows(match)
    if (pool.length === 0) {
      return {
        status: 'not_found',
        detail: `知识库里没有找到原文或唯一前缀为「${match}」的条目，未改写任何内容。先用 memory_recall 查现行表述，再拿召回原文重试。`,
      }
    }
    if (pool.length > 1) {
      const candidates: BrainInvalidateCandidate[] = pool.map(row => ({
        ...(row.id === undefined ? {} : { id: row.id }),
        text: normalizeText(row.text ?? ''),
      }))
      return {
        status: 'ambiguous',
        candidates,
        detail: `「${match}」命中 ${candidates.length} 条，请指定 id 再试（operation=保持 patch，scope=brain，id=候选的 id）：\n${candidateLines(candidates)}`,
      }
    }
    return this.#patchUnit(pool[0]!, text)
  }

  /** Locate a unit by text and invalidate it when the match is unique. */
  async #invalidateByMatch(match: string): Promise<BrainInvalidateOutcome> {
    const pool = await this.#candidateRows(match)
    if (pool.length === 0) {
      return {
        status: 'not_found',
        detail: `知识库里没有找到原文或唯一前缀为「${match}」的条目，未删除任何内容。先用 memory_recall 查现行表述，再拿召回原文重试。`,
      }
    }
    if (pool.length > 1) {
      const candidates: BrainInvalidateCandidate[] = pool.map(row => ({
        ...(row.id === undefined ? {} : { id: row.id }),
        text: normalizeText(row.text ?? ''),
      }))
      return {
        status: 'ambiguous',
        candidates,
        detail: `「${match}」命中 ${candidates.length} 条，请指定 id 再试（operation=保持 invalidate，scope=brain，id=候选的 id）：\n${candidateLines(candidates)}`,
      }
    }
    return this.#invalidateUnit(pool[0]!)
  }
}

/** Collapse whitespace so text comparisons ignore line wrapping. */
function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

/** Render candidate lines for an ambiguous outcome. */
function candidateLines(candidates: readonly BrainInvalidateCandidate[]): string {
  return candidates
    .map((candidate, index) => `${index + 1}. [${candidate.id ?? '无 id'}] ${candidate.text}`)
    .join('\n')
}
