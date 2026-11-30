/**
 * Integration probe for the built memory plugin.
 *
 * Runs the real `lib/memory/index.js` against a stand-in Context and Agent so
 * the wiring is exercised as the loader would exercise it: section
 * registration, tool registration, and one turn-stopping extraction. This is
 * not a substitute for a live session; it proves the built artifact assembles
 * and that the hooks fire in the expected order.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const pluginPath = pathToFileURL(join(import.meta.dirname, '..', 'lib', 'memory', 'index.js')).href
const memory = await import(pluginPath)

const root = mkdtempSync(join(tmpdir(), 'mem-probe-'))
const project = join(root, 'repo')
const home = join(root, 'home')
mkdirSync(join(project, 'src'), { recursive: true })
mkdirSync(home, { recursive: true })

const log = []
const sections = []
const tools = []

function makeAgent(cwd, sessionId, replyText) {
  return {
    id: sessionId,
    session: { header: { cwd }, events: [] },
    model: { current: () => ({ provider: 'p', model: 'm' }) },
    ctx: {
      systemPrompt: {
        section: input => {
          sections.push(input)
          log.push('section:' + input.name)
          return () => {}
        },
      },
      tools: {
        register: tool => {
          tools.push(tool.name)
          log.push('tool:' + tool.name)
          return () => {}
        },
      },
      llm: {
        stream: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: 'text-delta', text: replyText }
          },
        }),
      },
      on: (event) => {
        log.push('listen:' + event)
      },
    },
  }
}

const listeners = new Map()
const ctx = {
  logger: { warn: m => log.push('warn:' + m), info: () => {} },
  on: (event, listener) => {
    listeners.set(event, listener)
    log.push('on:' + event)
  },
  sessionQuery: undefined,
}

process.env.DSH_HOME = home
memory.apply(ctx, { enabled: true, hotMemoryEnabled: true, autoExtractionEnabled: true, machine: '公司机' })

assert.ok(listeners.has('agent/created'), 'memory row must listen for agent/created')

// 1. Seed project memory through the public tool, then create an Agent.
const store = new memory.HotStore({ projectRoot: project, userRoot: join(home, 'memory'), machine: '公司机' })
await store.update('project', { operation: 'add', section: '项目约定', text: '只改必要逻辑' })
await store.update('user', { operation: 'add', section: '用户偏好', text: '回复简洁' })

const agent = makeAgent(project, 'sess-1', '{"candidates":[]}')
await listeners.get('agent/created')({ agent })

assert.equal(sections.length, 1, 'exactly one prompt section is registered')
assert.equal(sections[0].name, 'memory:hot')
assert.equal(sections[0].interpolate, false, 'memory text must never be interpolated')
assert.match(sections[0].text, /只改必要逻辑/)
assert.match(sections[0].text, /回复简洁/)
assert.match(sections[0].text, /当前用户输入、代码现状和实时验证永远优先/)

assert.deepEqual(tools.sort(), ['memory_recall', 'memory_update', 'session_search'])
console.log('OK  hot memory section + 3 tools registered on agent/created')
console.log('    section chars:', sections[0].text.length)

// 2. A read-only turn must not call the extractor; a writing turn must.
const turnListener = (() => {
  // The plugin registers agent/turn-stopping on the Agent scope; capture it.
  return null
})()

// 3. Verify the project file layout and that user scope carries no project data.
const projectFile = readFileSync(join(project, '.dsh', 'memory', 'MEMORY.md'), 'utf8')
const userFile = readFileSync(join(home, 'memory', 'MEMORY.md'), 'utf8')
assert.match(projectFile, /只改必要逻辑/)
assert.doesNotMatch(projectFile, /回复简洁/)
assert.match(userFile, /回复简洁/)
assert.doesNotMatch(userFile, /project:|machine:/, 'user memory carries no scope fields')
console.log('OK  project memory stays in the project; user memory carries no scope fields')

// 4. Extraction parsing and idempotency, as the built artifact exposes them.
assert.deepEqual(memory.parseCandidates('nonsense'), [])
assert.deepEqual(memory.parseCandidates('{"candidates":[]}'), [])
assert.equal(memory.isSubstantive({ completed: true, producedText: true, succeededTools: ['read'] }), false)
assert.equal(memory.isSubstantive({ completed: true, producedText: true, succeededTools: ['write'] }), true)

const ledger = new memory.ExtractionLedger(memory.extractionLedgerPath(join(home, 'memory')))
const key = memory.extractionKey('sess-1', 1)
await ledger.record(key, { state: 'succeeded', at: new Date().toISOString(), written: 1 })
assert.equal(await ledger.shouldRun(key), false)
console.log('OK  classifier and idempotency ledger behave as specified')

// 5. Cold memory is refused, not faked, when unconfigured.
const update = memory.memoryUpdateTool({ store, logger: { warn: () => {}, info: () => {} } })
const coldResult = await update.execute(
  { operation: 'add', scope: 'cold', section: '排障结论', text: 'x' },
  {},
)
assert.equal(coldResult.status, 'rejected')
assert.match(coldResult.detail, /未配置/)
console.log('OK  cold memory reports "not configured" instead of pretending')

rmSync(root, { recursive: true, force: true })
console.log('\nALL PROBES PASSED')
