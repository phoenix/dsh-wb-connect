import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MEMORY_SOURCE_KIND,
  createMemoryPlugin,
  seenMemoryTexts,
  withHotMemory,
  type MemoryPluginDeps,
  type PreStepDecision,
  type PreStepPayload,
  type TurnCollectorSession,
} from '../../src/memory/plugin.ts'
import { HotStore } from '../../src/memory/hot-store.ts'

/**
 * Memory reaches the model as a step message, not as a prompt section.
 *
 * The `pi` preset declares its persona `complete: true`, and DSH restores a
 * complete section as the SOLE prompt section — every registered section is
 * discarded at assembly. These tests drive the pre-step path that replaced it,
 * so the guarantee ("memory is in the request") is checked where it is decided.
 */

const CLEANUP: string[] = []

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-prestep-'))
  CLEANUP.push(dir)
  return dir
}

interface Harness {
  readonly deps: MemoryPluginDeps
  readonly warnings: string[]
}

function harness(projectRoot: string, userRoot: string): Harness {
  const warnings: string[] = []
  return {
    warnings,
    deps: {
      store: new HotStore({ projectRoot, userRoot, machine: '公司机' }),
      logger: {
        warn: (message: string) => warnings.push(message),
        info: vi.fn(),
      },
    },
  }
}

/** A session carrying only the events the collector reads. */
function sessionWith(events: readonly unknown[]): TurnCollectorSession {
  return { header: { cwd: process.cwd() }, snapshotEvents: () => events }
}

/** The durable shape: the message IS `data`, not nested under `data.message`. */
function committedMemoryEvent(text: string): unknown {
  return {
    type: 'user/message',
    data: {
      id: 'msg-1',
      role: 'user',
      source: { kind: MEMORY_SOURCE_KIND, form: 'snapshot', sections: [{ name: 'memory:hot', text }] },
      content: [{ type: 'text', text }],
    },
  }
}

function memoryEvent(text: string): unknown {
  return {
    type: 'user/message',
    data: {
      message: {
        source: { kind: MEMORY_SOURCE_KIND },
        content: [{ type: 'text', text }],
      },
    },
  }
}

function payload(events: readonly unknown[]): PreStepPayload {
  return {
    agent: { id: 'session-a', session: sessionWith(events) },
    messages: [],
    turn: 1,
    step: 1,
    signal: AbortSignal.timeout(1000),
  }
}

const ENTER: () => Promise<PreStepDecision> = () => Promise.resolve({ kind: 'enter', messages: [] })

describe('seenMemoryTexts', () => {
  it('collects only messages this row produced', () => {
    const session = sessionWith([
      memoryEvent('记忆正文'),
      { type: 'user/message', data: { message: { source: { kind: 'user' }, content: [{ type: 'text', text: '用户原文' }] } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '回复' }] } } },
    ])
    expect(seenMemoryTexts(session)).toEqual(['记忆正文'])
  })

  it('reads the durable shape where the message is the event data itself', () => {
    // This is the shape DSH actually commits: `data.content`, `data.source`,
    // with no `data.message` wrapper. Missing it silently disables dedup.
    expect(seenMemoryTexts(sessionWith([committedMemoryEvent('落盘的记忆')]))).toEqual(['落盘的记忆'])
  })

  it('answers an empty list for an unreadable log', () => {
    const session: TurnCollectorSession = {
      header: {},
      snapshotEvents: () => {
        throw new Error('log gone')
      },
    }
    expect(seenMemoryTexts(session)).toEqual([])
  })
})

describe('withHotMemory', () => {
  it('appends the memory message and preserves the rest of the decision', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '起始事实' })
    const plugin = createMemoryPlugin(h.deps)
    plugin.onAgentCreated('session-a', join(root, 'repo'))

    const decision = await withHotMemory(
      { id: 'session-a' },
      plugin,
      payload([]),
      ENTER,
      h.deps.logger,
    )
    expect(decision.kind).toBe('enter')
    const messages = decision.kind === 'enter' ? decision.messages : []
    expect(messages).toHaveLength(1)
  })

  it('does not append a second copy when the session already holds it', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '起始事实' })
    const plugin = createMemoryPlugin(h.deps)
    plugin.onAgentCreated('session-a', join(root, 'repo'))

    const first = plugin.onPreStep('session-a', [])
    const text = first?.content[0]?.text ?? ''
    const decision = await withHotMemory(
      { id: 'session-a' },
      plugin,
      payload([committedMemoryEvent(text)]),
      ENTER,
      h.deps.logger,
    )
    const messages = decision.kind === 'enter' ? decision.messages : []
    expect(messages).toHaveLength(0)
  })

  it('leaves a rejected step rejected instead of injecting into it', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '起始事实' })
    const plugin = createMemoryPlugin(h.deps)
    plugin.onAgentCreated('session-a', join(root, 'repo'))

    const decision = await withHotMemory(
      { id: 'session-a' },
      plugin,
      payload([]),
      () => Promise.resolve({ kind: 'reject' }),
      h.deps.logger,
    )
    expect(decision).toEqual({ kind: 'reject' })
  })

  it('enters the step without memory when the store cannot be read', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    const broken: MemoryPluginDeps = {
      ...h.deps,
      store: {
        ...h.deps.store,
        readAllSync: () => {
          throw new Error('disk gone')
        },
      } as unknown as HotStore,
    }
    const plugin = createMemoryPlugin(broken)
    plugin.onAgentCreated('session-a', join(root, 'repo'))

    const decision = await withHotMemory({ id: 'session-a' }, plugin, payload([]), ENTER, broken.logger)
    expect(decision.kind).toBe('enter')
    const messages = decision.kind === 'enter' ? decision.messages : []
    expect(messages).toHaveLength(0)
    expect(h.warnings.some(warning => warning.includes('disk gone'))).toBe(true)
  })
})

describe('cleanup', () => {
  it('removes every scratch directory after the suite', () => {
    for (const path of CLEANUP.splice(0)) rmSync(path, { recursive: true, force: true })
    expect(CLEANUP).toEqual([])
  })
})
