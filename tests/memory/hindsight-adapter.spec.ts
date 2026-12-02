import { describe, expect, it } from 'vitest'
import { HindsightAdapter, brainTags } from '../../src/memory/hindsight-adapter.ts'

/**
 * Recall reads the bank unfiltered, and writes stamp the provenance a later
 * answer needs: which writer, which scope, which project, which machine.
 */

/**
 * A fetch stand-in that records what the adapter put on the wire.
 * @returns the recorded calls and the fake fetch.
 */
function recorder(): { calls: Array<{ url: string; body: unknown }>; fetch: typeof fetch } {
  const calls: Array<{ url: string; body: unknown }> = []
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) })
    return new Response(JSON.stringify({ results: [] }), { status: 200 })
  }) as unknown as typeof fetch
  return { calls, fetch: fake }
}

describe('cold tag composition', () => {
  it('always marks the writer and the scope', () => {
    expect(brainTags({ scope: 'user', kind: 'preference' }, {})).toEqual([
      'source:dsh',
      'scope:user',
      'kind:preference',
    ])
  })

  it('names the project on every fact written from a project', () => {
    // The bank is one shared knowledge base, so a fact has to say which project
    // it came out of — otherwise a later recall cannot tell this repo's
    // convention from another's. This applies to cold facts too: they are the
    // only ones that reach the service.
    const brain = brainTags({ scope: 'brain', kind: 'decision' }, { projectId: 'dsh-workbuddy-connect' })
    expect(brain).toContain('project:dsh-workbuddy-connect')
  })

  it('omits the project tag when the session is not in a project', () => {
    expect(brainTags({ scope: 'brain', kind: 'decision' }, {})).not.toContain('project:undefined')
    expect(brainTags({ scope: 'brain', kind: 'decision' }, { projectId: '   ' }))
      .not.toContain('project:   ')
  })

  it('stamps the machine only when the fact is machine-bound', () => {
    // The tag means "this fact is true on that machine", not "it was typed
    // there". Stamping every fact made the model read a general convention as
    // machine-specific, so the tag now follows the fact's own scope: only an
    // explicit machine, or a `user` fact (which is where machine-bound
    // environment facts live), carries one.
    expect(brainTags({ scope: 'brain', kind: 'environment', machine: '公司机' }, {}))
      .toContain('machine:公司机')
    expect(brainTags({ scope: 'brain', kind: 'decision' }, {})).not.toContain('machine:undefined')
  })

  it('does not claim a machine for a fact that is true everywhere', () => {
    // The regression the user hit: an unconditional tag made a general fact look
    // machine-specific, so the model hedged about a rule that applies anywhere.
    const tags = brainTags({ scope: 'brain', kind: 'decision' }, { machine: 'WeDoctor-HP' })
    expect(tags.some((tag: string) => tag.startsWith('machine:'))).toBe(false)
  })

  it('stamps the knowledge scope as brain, not cold', () => {
    // This is distilled knowledge — decisions, troubleshooting conclusions,
    // outcomes — which outlives the session instead of being a "cold" tier of
    // it. The tag names what it is.
    expect(brainTags({ scope: 'brain', kind: 'decision' }, {})).toContain('scope:brain')
  })
})

describe('recall request shape', () => {
  it('searches the whole bank instead of a tag-filtered slice', async () => {
    // The bank is deliberately one shared knowledge base: this plugin, MCP
    // clients and other harnesses all write into it. A scope filter made the
    // plugin blind to its own facts (writes carried `scope:cold`, the query
    // asked for `scope:user`), and any filter would equally hide a fact whose
    // tags another writer chose. The bank id is the scope; tags describe a
    // result, they do not delimit the search.
    const { calls, fetch } = recorder()
    const adapter = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch })
    await adapter.recall({ query: '记忆', budget: 'mid', maxTokens: 1024 })
    const body = calls[0]?.body as Record<string, unknown>
    expect(body).not.toHaveProperty('tag_groups')
    expect(body).not.toHaveProperty('tags')
  })

  it('recovers the project of a fact written before project tags existed', async () => {
    // The bank already holds facts from the old writer, and dropping their
    // provenance would empty the answer the user asked for: "which project did
    // this memory come from". Every entry names its repo in the text.
    const fake = (async () => new Response(JSON.stringify({
      results: [
        { text: 'dsh-workbuddy-connect 的测试超时按文件单独加', tags: ['scope:brain'] },
        { text: '这是一条通用偏好，没提仓库', tags: ['scope:brain'] },
      ],
    }), { status: 200 })) as unknown as typeof fetch
    const adapter = new HindsightAdapter({
      baseUrl: 'http://x',
      bankId: 'coding',
      projectId: 'dsh-workbuddy-connect',
      fetch: fake,
    })
    const hits = await adapter.recall({ query: 'q', budget: 'mid', maxTokens: 1024 })
    expect(hits[0]?.project).toBe('dsh-workbuddy-connect')
    expect(hits[1]?.project).toBeUndefined()
  })

  it('prefers the tag over the text when both name a project', async () => {
    const fake = (async () => new Response(JSON.stringify({
      results: [
        {
          text: 'other-repo 的约定，但写入时标的是本仓库',
          tags: ['scope:brain', 'project:true-project'],
        },
      ],
    }), { status: 200 })) as unknown as typeof fetch
    const adapter = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch: fake })
    const hits = await adapter.recall({ query: 'q', budget: 'mid', maxTokens: 1024 })
    expect(hits[0]?.project).toBe('true-project')
  })
})

describe('adapter requests', () => {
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
