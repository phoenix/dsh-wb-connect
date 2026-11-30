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

import type { ColdMemoryHit, ColdMemoryPort } from './tools.ts'

/** Budget levels the service accepts. */
type RecallBudget = 'low' | 'mid' | 'high'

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
  /** Stable project key attached to project facts. */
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

/** A tag leaf that must match every listed tag. */
interface TagLeaf {
  readonly tags: readonly string[]
  readonly match: 'all_strict'
}

/** The compound filter the service accepts for a scope union. */
interface TagGroup {
  readonly or: readonly TagLeaf[]
}

/**
 * Build the tag set written with every cold fact.
 *
 * `source:dsh` distinguishes this writer from other clients sharing the bank,
 * and a fact only claims a machine or project tag when it genuinely has one.
 * @param input - the fact being written.
 * @param adapter - defaults from configuration.
 * @returns the tags to attach.
 */
export function coldTags(
  input: { scope: string; kind: string; machine?: string | undefined },
  adapter: { machine?: string | undefined; projectId?: string | undefined },
): string[] {
  const tags = ['source:dsh', `scope:${input.scope}`, `kind:${input.kind}`]
  const machine = input.machine ?? adapter.machine
  if (machine !== undefined && machine.trim() !== '') tags.push(`machine:${machine.trim()}`)
  // A user preference spans projects, so it must not claim one: a project tag
  // there would make it invisible to every other project's scope filter.
  if (input.scope === 'project' && adapter.projectId !== undefined && adapter.projectId.trim() !== '') {
    tags.push(`project:${adapter.projectId.trim()}`)
  }
  return tags
}

/**
 * Compose the recall tag filter for one query.
 *
 * Scope union is required in this architecture — a user fact is always allowed
 * in addition to project facts — and `tags` alone cannot express it.
 * @param options - project/machine identity and whether other projects are allowed.
 * @returns the compound filter, or undefined when nothing constrains the query.
 */
export function recallTagGroups(options: {
  projectId?: string | undefined
  machine?: string | undefined
  includeOtherProjects?: boolean | undefined
}): TagGroup[] | undefined {
  const leaves: TagLeaf[] = [{ tags: ['scope:user'], match: 'all_strict' }]
  if (options.projectId !== undefined && options.projectId.trim() !== '') {
    const projectTags = [`scope:project`, `project:${options.projectId.trim()}`]
    if (options.machine !== undefined && options.machine.trim() !== '') {
      projectTags.push(`machine:${options.machine.trim()}`)
    }
    leaves.push({ tags: projectTags, match: 'all_strict' })
  }
  if (options.includeOtherProjects === true) {
    leaves.push({ tags: ['scope:project'], match: 'all_strict' })
  }
  return [{ or: leaves }]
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
export class HindsightAdapter implements ColdMemoryPort {
  readonly #options: HindsightAdapterOptions
  readonly #fetch: typeof fetch

  constructor(options: HindsightAdapterOptions) {
    this.#options = { ...options, baseUrl: options.baseUrl.replace(/\/+$/, '') }
    this.#fetch = options.fetch ?? fetch
  }

  /**
   * Run one request with a timeout and a stable error shape.
   * @param path - path below the API root.
   * @param init - request init.
   * @returns the parsed JSON body.
   */
  async #post<T>(path: string, body: unknown): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.#options.timeoutMs ?? 8000)
    try {
      const response = await this.#fetch(`${this.#options.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.#options.token === undefined ? {} : { authorization: `Bearer ${this.#options.token}` }),
        },
        body: JSON.stringify(body),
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

  /**
   * Recall cold facts for the current project and machine.
   * @param input - query, budget, and scope switches.
   * @returns deduplicated hits.
   */
  async recall(input: {
    query: string
    includeOtherProjects?: boolean
    budget: RecallBudget
    maxTokens: number
  }): Promise<readonly ColdMemoryHit[]> {
    const groups = recallTagGroups({
      projectId: this.#options.projectId,
      machine: this.#options.machine,
      includeOtherProjects: input.includeOtherProjects,
    })
    const response = await this.#post<RecallResponse>(
      `/v1/default/banks/${encodeURIComponent(this.#options.bankId)}/memories/recall`,
      {
        query: input.query,
        budget: input.budget,
        max_tokens: input.maxTokens,
        ...(groups === undefined ? {} : { tag_groups: groups }),
      },
    )
    const seen = new Set<string>()
    const hits: ColdMemoryHit[] = []
    for (const result of response.results ?? []) {
      const text = result.text?.trim()
      if (text === undefined || text === '') continue
      const key = text.replace(/\s+/g, ' ')
      if (seen.has(key)) continue
      seen.add(key)
      const kind = tagValue(result.tags, 'kind:')
      const project = tagValue(result.tags, 'project:')
      const machine = tagValue(result.tags, 'machine:')
      const observedAt = result.mentioned_at ?? result.occurred_start
      hits.push({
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
          tags: coldTags(input, this.#options),
        }],
        async: true,
      },
    )
    return {
      accepted: true,
      detail: '已提交到冷记忆队列。提交成功不等于已经可以召回；后台抽取完成后才会命中。',
    }
  }
}
