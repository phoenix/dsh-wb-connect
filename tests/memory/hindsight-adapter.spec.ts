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

describe('invalidate', () => {
  const TARGET = '用户已卸载 dsh-dream-skin（梦幻皮肤）插件，其残留的 dream-skin.json 配置文件无需处理，因为插件卸载后该配置不再被读取使用。'
  const WORLD_TEXT = '用户已卸载 dsh-dream-skin（梦幻皮肤）插件，其残留的 dream-skin.json 配置文件无需处理 | When: Thursday, September 24, 2026'

  /** A fetch stand-in that serves the given rows and records every call. */
  function invalidateRecorder(rows: Array<Record<string, unknown>>) {
    const calls: Array<{ url: string; method: string; body: unknown }> = []
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body === undefined ? undefined : JSON.parse(String(init.body))
      calls.push({ url, method, body })
      if (method === 'GET' && url.includes('/memories/list')) {
        return new Response(JSON.stringify({ items: rows, total: rows.length }), { status: 200 })
      }
      if (method === 'GET') {
        const id = decodeURIComponent(url.split('/memories/')[1] ?? '')
        const row = rows.find(candidate => candidate.id === id)
        if (row === undefined) return new Response('nope', { status: 404 })
        return new Response(JSON.stringify(row), { status: 200 })
      }
      if (method === 'PATCH') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 })
    }) as unknown as typeof fetch
    return { calls, fetch: fake }
  }

  function adapter(rows: Array<Record<string, unknown>>) {
    const { calls, fetch } = invalidateRecorder(rows)
    return { calls, adapter: new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch }) }
  }

  /** Rows that carry `type`, the field GET actually returns on this server. */
  function observationAndWorld() {
    return [
      { id: 'obs-1', type: 'observation', state: 'valid', source_memory_ids: ['world-1'], text: TARGET },
      { id: 'world-1', type: 'world', state: 'valid', source_memory_ids: [], text: WORLD_TEXT },
    ]
  }

  it('invalidates through the source fact when the exact match is an observation', async () => {
    const { calls, adapter: brain } = adapter(observationAndWorld())
    const outcome = await brain.invalidate({ match: TARGET })
    expect(outcome.status).toBe('invalidated')
    if (outcome.status === 'invalidated') expect(outcome.id).toBe('world-1')
    const patches = calls.filter(call => call.method === 'PATCH')
    expect(patches).toHaveLength(1)
    expect(patches[0]?.url).toContain('/memories/world-1')
    expect(patches[0]?.body).toEqual({ state: 'invalidated' })
  })

  it('reports an ambiguous match with candidate ids and text, and patches nothing', async () => {
    const rows = [
      { id: 'a-1', fact_type: 'world', state: 'valid', source_memory_ids: [], text: '甲条目：规则一' },
      { id: 'a-2', fact_type: 'world', state: 'valid', source_memory_ids: [], text: '甲条目：规则二' },
    ]
    const { calls, adapter: brain } = adapter(rows)
    const outcome = await brain.invalidate({ match: '甲条目' })
    expect(outcome.status).toBe('ambiguous')
    if (outcome.status === 'ambiguous') {
      expect(outcome.candidates.map(candidate => candidate.id)).toEqual(['a-1', 'a-2'])
      expect(outcome.detail).toContain('a-1')
      expect(outcome.detail).toContain('甲条目：规则一')
    }
    expect(calls.some(call => call.method === 'PATCH')).toBe(false)
  })

  it('reports not-found instead of pretending something was deleted', async () => {
    const { calls, adapter: brain } = adapter([])
    const outcome = await brain.invalidate({ match: '不存在的条目' })
    expect(outcome.status).toBe('not_found')
    if (outcome.status === 'not_found') expect(outcome.detail).toContain('未删除任何内容')
    expect(calls.some(call => call.method === 'PATCH')).toBe(false)
  })

  it('uses the id directly when one is given, without listing', async () => {
    const { calls, adapter: brain } = adapter(observationAndWorld())
    const outcome = await brain.invalidate({ id: 'world-1' })
    expect(outcome.status).toBe('invalidated')
    if (outcome.status === 'invalidated') expect(outcome.id).toBe('world-1')
    expect(calls.some(call => call.url.includes('/memories/list'))).toBe(false)
    expect(calls.filter(call => call.method === 'PATCH')).toHaveLength(1)
  })

  it('invalidates an already-invalidated entry without patching again', async () => {
    const rows = [{ id: 'x-1', fact_type: 'world', state: 'invalidated', source_memory_ids: [], text: '已作废条目' }]
    const { calls, adapter: brain } = adapter(rows)
    const outcome = await brain.invalidate({ match: '已作废条目' })
    expect(outcome.status).toBe('invalidated')
    expect(calls.some(call => call.method === 'PATCH')).toBe(false)
  })

  it('reports a multi-source observation as ambiguous instead of guessing a source', async () => {
    const rows = [
      { id: 'obs-9', type: 'observation', state: 'valid', source_memory_ids: ['s-1', 's-2'], text: '派生观察文本' },
      { id: 's-1', type: 'world', state: 'valid', source_memory_ids: [], text: '源头一' },
      { id: 's-2', type: 'world', state: 'valid', source_memory_ids: [], text: '源头二' },
    ]
    const { calls, adapter: brain } = adapter(rows)
    const outcome = await brain.invalidate({ match: '派生观察文本' })
    expect(outcome.status).toBe('ambiguous')
    if (outcome.status === 'ambiguous') {
      expect(outcome.candidates.map(candidate => candidate.id)).toEqual(['s-1', 's-2'])
    }
    expect(calls.some(call => call.method === 'PATCH')).toBe(false)
  })

  it('reports a rejected outcome when the service fails', async () => {
    const fake = (async () => new Response('boom', { status: 503 })) as unknown as typeof fetch
    const brain = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch: fake })
    const outcome = await brain.invalidate({ match: '任意' })
    expect(outcome.status).toBe('rejected')
  })
})

describe('patch', () => {
  function patchRecorder(rows: Array<Record<string, unknown>>) {
    const calls: Array<{ url: string; method: string; body: unknown }> = []
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body === undefined ? undefined : JSON.parse(String(init.body))
      calls.push({ url, method, body })
      if (method === 'GET' && url.includes('/memories/list')) {
        return new Response(JSON.stringify({ items: rows, total: rows.length }), { status: 200 })
      }
      if (method === 'GET') {
        const id = decodeURIComponent(url.split('/memories/')[1] ?? '')
        const row = rows.find(candidate => candidate.id === id)
        if (row === undefined) return new Response('nope', { status: 404 })
        return new Response(JSON.stringify(row), { status: 200 })
      }
      if (method === 'PATCH') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 })
    }) as unknown as typeof fetch
    return { calls, fetch: fake }
  }

  it('rewrites the matched world fact with a text PATCH, not a new retain', async () => {
    const rows = [{ id: 'world-1', type: 'world', state: 'valid', source_memory_ids: [], text: '旧的表述' }]
    const { calls, fetch } = patchRecorder(rows)
    const brain = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch })
    const outcome = await brain.patch({ match: '旧的表述', text: '新的表述' })
    expect(outcome.status).toBe('patched')
    if (outcome.status === 'patched') expect(outcome.id).toBe('world-1')
    const patches = calls.filter(call => call.method === 'PATCH')
    expect(patches).toHaveLength(1)
    expect(patches[0]?.url).toContain('/memories/world-1')
    expect(patches[0]?.body).toEqual({ text: '新的表述' })
    expect(calls.some(call => call.method === 'POST')).toBe(false)
  })

  it('resolves an observation through its single source fact', async () => {
    const rows = [
      { id: 'obs-1', type: 'observation', state: 'valid', source_memory_ids: ['world-1'], text: '派生观察' },
      { id: 'world-1', type: 'world', state: 'valid', source_memory_ids: [], text: '源头事实' },
    ]
    const { calls, fetch } = patchRecorder(rows)
    const brain = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch })
    const outcome = await brain.patch({ match: '派生观察', text: '改后的源头事实' })
    expect(outcome.status).toBe('patched')
    if (outcome.status === 'patched') expect(outcome.id).toBe('world-1')
    expect(calls.filter(call => call.method === 'PATCH')[0]?.url).toContain('/memories/world-1')
  })

  it('reports an ambiguous match with candidate ids and patches nothing', async () => {
    const rows = [
      { id: 'a-1', fact_type: 'world', state: 'valid', source_memory_ids: [], text: '甲条目：规则一' },
      { id: 'a-2', fact_type: 'world', state: 'valid', source_memory_ids: [], text: '甲条目：规则二' },
    ]
    const { calls, fetch } = patchRecorder(rows)
    const brain = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch })
    const outcome = await brain.patch({ match: '甲条目', text: '新文本' })
    expect(outcome.status).toBe('ambiguous')
    if (outcome.status === 'ambiguous') {
      expect(outcome.candidates.map(candidate => candidate.id)).toEqual(['a-1', 'a-2'])
      expect(outcome.detail).toContain('id')
    }
    expect(calls.some(call => call.method === 'PATCH')).toBe(false)
  })

  it('reports not-found without changing anything', async () => {
    const { calls, fetch } = patchRecorder([])
    const brain = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch })
    const outcome = await brain.patch({ match: '不存在的条目', text: '新文本' })
    expect(outcome.status).toBe('not_found')
    expect(calls.some(call => call.method === 'PATCH')).toBe(false)
  })

  it('refuses to rewrite an invalidated entry', async () => {
    const rows = [{ id: 'x-1', fact_type: 'world', state: 'invalidated', source_memory_ids: [], text: '已作废条目' }]
    const { calls, fetch } = patchRecorder(rows)
    const brain = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch })
    const outcome = await brain.patch({ match: '已作废条目', text: '新文本' })
    expect(outcome.status).toBe('rejected')
    expect(calls.some(call => call.method === 'PATCH')).toBe(false)
  })

  it('reports a rejected outcome when the service fails', async () => {
    const fake = (async () => new Response('boom', { status: 503 })) as unknown as typeof fetch
    const brain = new HindsightAdapter({ baseUrl: 'http://x', bankId: 'coding', fetch: fake })
    const outcome = await brain.patch({ match: '任意', text: '新文本' })
    expect(outcome.status).toBe('rejected')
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
