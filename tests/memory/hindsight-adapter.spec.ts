import { describe, expect, it } from 'vitest'
import { HindsightAdapter, coldTags, recallTagGroups } from '../../src/memory/hindsight-adapter.ts'

/**
 * These tests pin the two behaviours that a real recall run exposed and that a
 * naive tag filter gets wrong: `tags_match: 'any'` returns untagged memories,
 * and `tags` plus `all_strict` is AND, so a scope union needs `tag_groups`.
 */

describe('cold tag composition', () => {
  it('always marks the writer and the scope', () => {
    expect(coldTags({ scope: 'user', kind: 'preference' }, {})).toEqual([
      'source:dsh',
      'scope:user',
      'kind:preference',
    ])
  })

  it('attaches the project only to project facts', () => {
    const project = coldTags({ scope: 'project', kind: 'decision' }, { projectId: 'abc123' })
    expect(project).toContain('project:abc123')
    const user = coldTags({ scope: 'user', kind: 'preference' }, { projectId: 'abc123' })
    expect(user).not.toContain('project:abc123')
  })

  it('attaches the machine only when one is named', () => {
    expect(coldTags({ scope: 'machine', kind: 'environment', machine: '公司机' }, {}))
      .toContain('machine:公司机')
    expect(coldTags({ scope: 'project', kind: 'decision' }, {})).not.toContain('machine:undefined')
  })
})

describe('recall tag groups', () => {
  it('uses OR across scopes so a project query still sees user facts', () => {
    const groups = recallTagGroups({ projectId: 'abc123' })
    expect(groups).toEqual([{
      or: [
        { tags: ['scope:user'], match: 'all_strict' },
        { tags: ['scope:project', 'project:abc123'], match: 'all_strict' },
      ],
    }])
  })

  it('omits the project leaf when the project is unknown', () => {
    expect(recallTagGroups({})).toEqual([{ or: [{ tags: ['scope:user'], match: 'all_strict' }] }])
  })

  it('adds a project-wide leaf only when other projects are requested', () => {
    const groups = recallTagGroups({ projectId: 'abc123', includeOtherProjects: true })
    expect(groups?.[0]?.or).toHaveLength(3)
    expect(groups?.[0]?.or.at(-1)).toEqual({ tags: ['scope:project'], match: 'all_strict' })
  })

  it('never emits an unfiltered variant, which would leak other projects', () => {
    const groups = recallTagGroups({ projectId: 'abc123' })
    expect(groups).toBeDefined()
    expect(groups?.[0]?.or.every(leaf => leaf.match === 'all_strict')).toBe(true)
  })
})

describe('adapter requests', () => {
  function recorder(): { calls: Array<{ url: string; body: unknown }>; fetch: typeof fetch } {
    const calls: Array<{ url: string; body: unknown }> = []
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) })
      return new Response(JSON.stringify({ results: [] }), { status: 200 })
    }) as unknown as typeof fetch
    return { calls, fetch: fake }
  }

  it('sends the fixed budget and token cap on recall', async () => {
    const { calls, fetch } = recorder()
    const adapter = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch })
    await adapter.recall({ query: '记忆', budget: 'mid', maxTokens: 1024 })
    expect(calls[0]?.url).toContain('/banks/coding/memories/recall')
    expect(calls[0]?.body).toMatchObject({ budget: 'mid', max_tokens: 1024 })
  })

  it('reports an HTTP failure instead of pretending the service answered', async () => {
    const failing = (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch
    const adapter = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch: failing })
    await expect(adapter.recall({ query: 'q', budget: 'mid', maxTokens: 1024 }))
      .rejects.toThrow(/503/)
  })

  it('never logs or embeds the token in a request body', async () => {
    const { calls, fetch } = recorder()
    const adapter = new HindsightAdapter({
      baseUrl: 'http://x',
      bankId: 'coding',
      token: 'secret-token',
      fetch,
    })
    await adapter.retain({ text: 'fact', scope: 'project', kind: 'decision' })
    expect(JSON.stringify(calls[0]?.body)).not.toContain('secret-token')
  })

  it('posts a fact to the memory retain endpoint with the content field', async () => {
    const { calls, fetch } = recorder()
    const adapter = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch })
    await adapter.retain({ text: '事实', scope: 'project', kind: 'decision' })
    // `/memories` is the retain endpoint; the knowledge-base ingest path 404s
    // for a memory bank, so this pins the verified contract.
    expect(calls[0]?.url).toContain('/banks/coding/memories')
    expect(calls[0]?.url).not.toContain('knowledge-banks')
    const body = calls[0]?.body as { items: Array<Record<string, unknown>> }
    expect(body.items[0]).toHaveProperty('content')
    expect(body.items[0]).not.toHaveProperty('text')
  })

  it('says a submitted fact is queued, not already recallable', async () => {
    const { fetch } = recorder()
    const adapter = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch })
    const result = await adapter.retain({ text: 'fact', scope: 'project', kind: 'decision' })
    expect(result.accepted).toBe(true)
    expect(result.detail).toMatch(/不等于/)
  })
})
