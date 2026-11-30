import { describe, expect, it, vi } from 'vitest'
import { SessionHistoryAdapter, eventText } from '../../src/memory/session-history.ts'

/**
 * Raw history is where "what did we actually say" lives, so the adapter must be
 * bounded in every direction: bounded search results, bounded excerpts, and a
 * bounded window read. It also must not invent a second transcript store.
 */

describe('event text extraction', () => {
  it('reads text out of a message-shaped event', () => {
    expect(eventText({ type: 'user/message', content: [{ type: 'text', text: '只改必要逻辑' }] }, 200))
      .toBe('只改必要逻辑')
  })

  it('ignores bookkeeping fields', () => {
    const text = eventText({ type: 'turn/start', seq: 7, turn: 3, time: 1 }, 200)
    expect(text).toBe('')
  })

  it('truncates a long event instead of dumping it', () => {
    const text = eventText({ text: 'x'.repeat(1000) }, 50)
    expect(text.length).toBeLessThanOrEqual(51)
    expect(text.endsWith('…')).toBe(true)
  })
})

describe('search', () => {
  it('caps the excerpt and keeps the session identity', async () => {
    const query = {
      searchSessions: vi.fn(async () => ({
        items: [{ header: { id: 's1', createdAt: 0 }, bestMatch: { snippet: 'y'.repeat(900) } }],
      })),
      readEvent: vi.fn(),
    }
    const adapter = new SessionHistoryAdapter(query, { excerptLimit: 100 })
    const hits = await adapter.search({ query: '记忆', limit: 5 })
    expect(query.searchSessions).toHaveBeenCalledWith({ query: '记忆', limit: 5 })
    expect(hits[0]?.sessionId).toBe('s1')
    expect(hits[0]?.excerpt.length).toBeLessThanOrEqual(101)
  })

  it('returns an empty list rather than failing when nothing matches', async () => {
    const adapter = new SessionHistoryAdapter({
      searchSessions: async () => ({ items: [] }),
      readEvent: vi.fn(),
    })
    expect(await adapter.search({ query: 'zzz', limit: 5 })).toEqual([])
  })
})

describe('window reads', () => {
  it('anchors on the newest event and stays bounded', async () => {
    const query = {
      searchSessions: vi.fn(),
      filterEvents: vi.fn(async () => [{ seq: 1, type: 'a' }, { seq: 2, type: 'b' }, { seq: 9, type: 'c' }]),
      readEvent: vi.fn(async () => ({
        target: { seq: 9 },
        events: [
          { seq: 8, type: 'user/message', content: [{ type: 'text', text: '当时说过的内容' }] },
          { seq: 9, type: 'turn/end', reason: { kind: 'completed' } },
        ],
      })),
    }
    const adapter = new SessionHistoryAdapter(query)
    const events = await adapter.read({ sessionId: 's1', before: 3, after: 3 })
    expect(query.readEvent).toHaveBeenCalledWith({ sessionId: 's1', seq: 9, before: 3, after: 3 })
    expect(events[0]?.text).toBe('当时说过的内容')
  })

  it('returns nothing for a session with no events', async () => {
    const adapter = new SessionHistoryAdapter({
      searchSessions: vi.fn(),
      filterEvents: async () => [],
      readEvent: vi.fn(),
    })
    expect(await adapter.read({ sessionId: 'empty', before: 3, after: 3 })).toEqual([])
  })
})
