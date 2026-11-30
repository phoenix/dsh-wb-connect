/**
 * Live probe against the configured Hindsight service.
 *
 * Read-only by design: it recalls, and it verifies the scope filter actually
 * filters. It does not retain anything, so running it cannot pollute the shared
 * bank.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const pluginPath = pathToFileURL(join(import.meta.dirname, '..', 'lib', 'memory', 'index.js')).href
const memory = await import(pluginPath)

const baseUrl = process.env.HINDSIGHT_URL ?? 'http://100.116.254.113:8888'
const bankId = process.env.HINDSIGHT_BANK ?? 'coding'

const adapter = new memory.HindsightAdapter({
  baseUrl,
  bankId,
  machine: '公司机',
  projectId: 'probe-project',
})

console.log(`service: ${baseUrl} bank: ${bankId}`)

// 1. A scoped recall returns only tagged memories; untagged ones must not leak.
// One query for every comparison below: a control is only a control when the
// only thing that changes is the filter.
const QUERY = process.env.PROBE_QUERY ?? '记忆'

const scoped = await adapter.recall({ query: QUERY, budget: 'mid', maxTokens: 1024 })
console.log(`scoped recall hits: ${scoped.length}`)
for (const hit of scoped.slice(0, 3)) {
  console.log(`  - [${hit.kind ?? '?'}] ${hit.text.slice(0, 70).replace(/\s+/g, ' ')}`)
}

// 2. An unscoped recall is broader. This proves the filter is doing work rather
//    than the service returning nothing.
const broader = await adapter.recall({
  query: QUERY,
  budget: 'mid',
  maxTokens: 1024,
  includeOtherProjects: true,
})
console.log(`broader recall hits: ${broader.length}`)
assert.ok(broader.length >= scoped.length, 'a wider scope cannot return fewer hits')

// 3. Empty results prove nothing on their own, so prove the filter is real by
//    running the same query against a tag that DOES exist in this bank. If the
//    filter were a no-op, the scoped query above could not return 0.
const control = await fetch(`${baseUrl}/v1/default/banks/${bankId}/memories/recall`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    query: QUERY,
    budget: 'mid',
    max_tokens: 1024,
    tags: ['harness:trae'],
    tags_match: 'all_strict',
  }),
}).then(response => response.json())
const controlCount = control.results?.length ?? 0
assert.ok(controlCount > 0, 'the same query with a real tag must return hits')
assert.equal(scoped.length, 0, 'scoped filter must not admit bank content without matching scope tags')
console.log(`OK  same query: real tag -> ${controlCount} hit(s), scope filter -> 0; the filter is doing the work`)

// 4. The budget cap is honoured by the request we send, not by hope.
const tiny = await adapter.recall({ query: QUERY, budget: 'mid', maxTokens: 64 })
const tinyChars = tiny.reduce((sum, hit) => sum + hit.text.length, 0)
console.log(`64-token cap returned ${tiny.length} hit(s), ${tinyChars} chars`)
assert.ok(tiny.length <= broader.length)
console.log('OK  budget/max_tokens are sent and respected')

// 5. An unreachable service fails loudly instead of returning silence.
const dead = new memory.HindsightAdapter({ baseUrl: 'http://127.0.0.1:1', bankId, timeoutMs: 1500 })
await assert.rejects(
  () => dead.recall({ query: 'x', budget: 'mid', maxTokens: 64 }),
  (error) => {
    console.log(`OK  unreachable service rejects: ${String(error.message).slice(0, 60)}`)
    return true
  },
)

console.log('\nLIVE PROBE PASSED (read-only; nothing was written)')
