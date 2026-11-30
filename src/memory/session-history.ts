/**
 * The raw-history port: DSH's own session query service, wrapped to a small
 * bounded surface.
 *
 * This is deliberately not a second transcript store. DSH already persists and
 * indexes conversations; the plugin only asks it questions with a limit.
 *
 * @module memory/session-history
 */

import type { HistoryPort } from './tools.ts'

/** The slice of `ctx.sessionQuery` this adapter uses. */
export interface SessionQueryLike {
  searchSessions(request: {
    query: string
    limit?: number
  }): Promise<{ items: readonly { header: { id: string; createdAt: number }; bestMatch: { snippet: string } }[] }>
  readEvent(request: {
    sessionId: string
    seq: number
    before?: number
    after?: number
  }): Promise<{ events: readonly unknown[]; target: unknown }>
  filterEvents?(sessionId: string, filters: readonly unknown[]): Promise<readonly { seq: number; type: string }[]>
  listSessions?(): Promise<readonly { header: { id: string; createdAt: number; cwd?: string } }[]>
}

/** Options for {@link SessionHistoryAdapter}. */
export interface SessionHistoryOptions {
  /** Maximum excerpt characters relayed per hit. */
  readonly excerptLimit?: number
  /** Maximum events relayed per window read. */
  readonly windowLimit?: number
}

/** Default excerpt size, small enough to stay cheap in a prompt. */
const DEFAULT_EXCERPT_LIMIT = 400

/** Default number of events relayed around a target. */
const DEFAULT_WINDOW_LIMIT = 7

/**
 * Read the serialized text of an arbitrary session event.
 *
 * Session events carry message content in several shapes; this walks the value
 * defensively and returns whatever readable text it finds, bounded by `limit`.
 * @param event - one event.
 * @param limit - maximum characters.
 * @returns readable text, or an empty string.
 */
export function eventText(event: unknown, limit: number): string {
  const parts: string[] = []
  const visit = (value: unknown, depth: number): void => {
    if (parts.join(' ').length > limit) return
    if (depth > 6 || value === null || value === undefined) return
    if (typeof value === 'string') {
      parts.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (typeof value !== 'object') return
    const record = value as Record<string, unknown>
    // Prefer known content fields before walking everything else.
    for (const key of ['text', 'content', 'message', 'reason', 'summary']) {
      if (key in record) visit(record[key], depth + 1)
    }
    for (const [key, nested] of Object.entries(record)) {
      if (['text', 'content', 'message', 'reason', 'summary'].includes(key)) continue
      if (['id', 'seq', 'time', 'type', 'source', 'turn', 'step', 'model', 'provider', 'usage', 'topic'].includes(key)) continue
      if (typeof nested === 'object' && nested !== null) visit(nested, depth + 1)
    }
  }
  visit(event, 0)
  const joined = parts.join(' ').replace(/\s+/g, ' ').trim()
  return joined.length > limit ? `${joined.slice(0, limit)}…` : joined
}

/**
 * The DSH-backed history port.
 */
export class SessionHistoryAdapter implements HistoryPort {
  readonly #query: SessionQueryLike
  readonly #options: Required<SessionHistoryOptions>

  constructor(query: SessionQueryLike, options: SessionHistoryOptions = {}) {
    this.#query = query
    this.#options = {
      excerptLimit: options.excerptLimit ?? DEFAULT_EXCERPT_LIMIT,
      windowLimit: options.windowLimit ?? DEFAULT_WINDOW_LIMIT,
    }
  }

  /**
   * Find the sessions that mention a query.
   * @param input - query and page size.
   * @returns bounded session hits.
   */
  async search(input: { query: string; limit: number }) {
    const page = await this.#query.searchSessions({ query: input.query, limit: input.limit })
    return page.items.map(item => {
      const snippet = item.bestMatch.snippet.replace(/\s+/g, ' ').trim()
      return {
        sessionId: item.header.id,
        createdAt: new Date(item.header.createdAt).toISOString(),
        excerpt: snippet.length > this.#options.excerptLimit
          ? `${snippet.slice(0, this.#options.excerptLimit)}…`
          : snippet,
      }
    })
  }

  /**
   * Read a bounded window of one session around an event.
   * @param input - session, target seq, and window size.
   * @returns the events found, with readable text.
   */
  async read(input: { sessionId: string; before: number; after: number }) {
    // The caller supplies a position; without one, anchor at the newest event.
    const total = this.#options.windowLimit
    const anchor = await this.#latestSeq(input.sessionId)
    if (anchor === undefined) return []
    const window = await this.#query.readEvent({
      sessionId: input.sessionId,
      seq: anchor,
      before: Math.min(Math.max(input.before, 0), total),
      after: Math.min(Math.max(input.after, 0), total),
    })
    return window.events.map((event, index) => {
      const record = event as { seq?: number; type?: string }
      return {
        seq: typeof record.seq === 'number' ? record.seq : index,
        type: typeof record.type === 'string' ? record.type : 'unknown',
        text: eventText(event, this.#options.excerptLimit),
      }
    })
  }

  /**
   * Find the newest event position so a window has an anchor.
   * @param sessionId - the session.
   * @returns the highest seq, or undefined when the session has no events.
   */
  async #latestSeq(sessionId: string): Promise<number | undefined> {
    if (this.#query.filterEvents === undefined) return undefined
    const events = await this.#query.filterEvents(sessionId, [])
    if (events.length === 0) return undefined
    return events.reduce((max, event) => (event.seq > max ? event.seq : max), events[0]!.seq)
  }
}
