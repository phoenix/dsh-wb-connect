import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_HINDSIGHT_BANK,
  HindsightAdapter,
  normalizeHindsightUrl,
  probeHindsight,
} from '../../src/memory/hindsight-adapter.ts'

/**
 * Two failures lived here, both silent:
 *
 * 1. The address saved for the endpoint could be the service's MCP route
 *    (`.../mcp`) rather than its REST root, and every REST path below it 404s —
 *    so recall returned nothing and looked like an empty bank.
 * 2. Nothing checked the endpoint when it was saved, so an unreachable host or a
 *    misspelled bank was stored happily and only failed at recall time.
 *
 * These tests pin the normalization and the probe's verdicts.
 */

/** A fetch stand-in answering one canned response. */
function answering(status: number, body: unknown = {}): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch
}

/** A fetch stand-in that fails the way an unreachable host does. */
function failing(error: Error): typeof fetch {
  return (async () => { throw error }) as unknown as typeof fetch
}

describe('hindsight address normalization', () => {
  it('keeps a plain base url, minus the trailing slash', () => {
    expect(normalizeHindsightUrl('http://100.116.254.113:8888')).toBe('http://100.116.254.113:8888')
    expect(normalizeHindsightUrl('  http://100.116.254.113:8888/  ')).toBe('http://100.116.254.113:8888')
  })

  it('drops the MCP route, which is the address users actually paste', () => {
    // The same server publishes MCP at /mcp; the adapter appends /v1/..., and
    // /mcp/v1/... is a 404. The configured value in this profile is exactly this
    // shape, which is why cold memory never returned anything.
    expect(normalizeHindsightUrl('http://100.116.254.113:8888/mcp')).toBe('http://100.116.254.113:8888')
    expect(normalizeHindsightUrl('http://host:8888/mcp/')).toBe('http://host:8888')
    expect(normalizeHindsightUrl('http://host:8888/sse')).toBe('http://host:8888')
  })

  it('drops an API path below the root, so the appended path is not doubled', () => {
    expect(normalizeHindsightUrl('http://host:8888/v1/default/banks/coding'))
      .toBe('http://host:8888')
  })

  it('leaves an empty value empty rather than inventing one', () => {
    expect(normalizeHindsightUrl('')).toBe('')
    expect(normalizeHindsightUrl('   ')).toBe('')
  })
})

describe('hindsight connectivity probe', () => {
  it('passes when the bank answers', async () => {
    const spy = vi.fn(answering(200, { bank_id: 'coding', total_nodes: 3 }))
    await expect(probeHindsight('http://host:8888', 'coding', { fetch: spy })).resolves.toBeUndefined()
    expect(String((spy.mock.calls[0] as unknown[])[0])).toBe('http://host:8888/v1/default/banks/coding/stats')
  })

  it('probes the REST root even when handed the MCP address', async () => {
    const spy = vi.fn(answering(200))
    await probeHindsight('http://host:8888/mcp', 'coding', { fetch: spy })
    expect(String((spy.mock.calls[0] as unknown[])[0])).toBe('http://host:8888/v1/default/banks/coding/stats')
  })

  it('names the bank when the service is up but has no such bank', async () => {
    const reason = await probeHindsight('http://host:8888', 'codingg', { fetch: answering(404) })
    expect(reason).toContain('codingg')
    expect(reason).toContain('记忆库')
  })

  it('reports the status when the endpoint answers with something else', async () => {
    const reason = await probeHindsight('http://host:8888', 'coding', { fetch: answering(502) })
    expect(reason).toContain('502')
    expect(reason).toContain('http://host:8888')
  })

  it('reports an unreachable host instead of throwing', async () => {
    const reason = await probeHindsight('http://host:8888', 'coding', {
      fetch: failing(new Error('connect ECONNREFUSED 100.116.254.113:8888')),
    })
    expect(reason).toContain('无法连接')
    expect(reason).toContain('ECONNREFUSED')
  })

  it('reports a timeout as a timeout, not as a generic failure', async () => {
    // The adapter's own abort surfaces as a DOMException; the user needs to read
    // "timed out" because the fix (start the service, check the tunnel) differs
    // from "wrong host".
    const reason = await probeHindsight('http://host:8888', 'coding', {
      timeoutMs: 10,
      fetch: (async (_input: unknown, init?: RequestInit) => {
        await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        })
        return new Response('{}')
      }) as unknown as typeof fetch,
    })
    expect(reason).toContain('超时')
  })

  it('refuses an empty address rather than probing nothing', async () => {
    const spy = vi.fn(answering(200))
    const reason = await probeHindsight('   ', 'coding', { fetch: spy })
    expect(reason).toBeTruthy()
    expect(spy).not.toHaveBeenCalled()
  })

  it('defaults the bank name the same way the adapter does', () => {
    expect(DEFAULT_HINDSIGHT_BANK).toBe('coding')
  })
})

describe('the adapter speaks to the REST root', () => {
  it('does not double the path when configured with the MCP address', async () => {
    const calls: string[] = []
    const fake = (async (input: string | URL | Request) => {
      calls.push(String(input))
      return new Response(JSON.stringify({ results: [] }), { status: 200 })
    }) as unknown as typeof fetch
    const adapter = new HindsightAdapter({ baseUrl: 'http://host:8888/mcp', bankId: 'coding', fetch: fake })
    await adapter.recall({ query: 'x', budget: 'mid', maxTokens: 16 })
    expect(calls[0]).toBe('http://host:8888/v1/default/banks/coding/memories/recall')
  })
})
