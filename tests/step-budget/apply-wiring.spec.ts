import { describe, expect, it } from 'vitest'
import { apply, STEP_BUDGET_SOURCE_KIND, type Config } from '../../src/step-budget/index.ts'

/**
 * `apply()` is the wiring: one `agent/created` listener that, per Agent,
 * hangs one `agent/pre-step` listener on the Agent's own scope. These tests
 * drive that wiring with a minimal fake context — no model.
 */

interface Listener {
  readonly event: string
  readonly fn: (...args: never[]) => unknown
}

function fakeContext(): {
  ctx: unknown
  listeners: Listener[]
  warnings: string[]
  emit(event: string, ...args: unknown[]): unknown
} {
  const listeners: Listener[] = []
  const warnings: string[] = []
  const ctx = {
    logger: { warn: (message: string) => warnings.push(message) },
    on: (event: string, fn: (...args: never[]) => unknown) => {
      listeners.push({ event, fn })
      return () => {}
    },
  }
  const emit = (event: string, ...args: unknown[]): unknown => {
    for (const listener of listeners.filter(entry => entry.event === event)) {
      const result = (listener.fn as (...a: unknown[]) => unknown)(...args)
      if (result !== undefined) return result
    }
    return undefined
  }
  return { ctx, listeners, warnings, emit }
}

function agentWith(): {
  agent: { id: string; ctx: { on: (event: string, fn: (...args: never[]) => unknown) => () => void } }
  agentListeners: Listener[]
  emit(event: string, ...args: unknown[]): unknown
} {
  const agentListeners: Listener[] = []
  const agent = {
    id: 'session-a',
    ctx: {
      on: (event: string, fn: (...args: never[]) => unknown) => {
        agentListeners.push({ event, fn })
        return () => {}
      },
    },
  }
  const emit = (event: string, ...args: unknown[]): unknown => {
    for (const listener of agentListeners.filter(entry => entry.event === event)) {
      const result = (listener.fn as (...a: unknown[]) => unknown)(...args)
      if (result !== undefined) return result
    }
    return undefined
  }
  return { agent, agentListeners, emit }
}

function session(events: readonly unknown[] = []): { snapshotEvents: () => readonly unknown[] } {
  return { snapshotEvents: () => events }
}

const ENTER = () => Promise.resolve({ kind: 'enter' as const, messages: [] as unknown[] })

describe('step-budget apply() wiring', () => {
  it('registers one agent/created listener and one pre-step listener per agent', () => {
    const h = fakeContext()
    apply(h.ctx as never, {} as Config)
    expect(h.listeners.filter(l => l.event === 'agent/created')).toHaveLength(1)

    const a = agentWith()
    h.emit('agent/created', { agent: a.agent })
    expect(a.agentListeners.filter(l => l.event === 'agent/pre-step')).toHaveLength(1)
  })

  it('does nothing when disabled', () => {
    const h = fakeContext()
    apply(h.ctx as never, { enabled: false })
    expect(h.listeners).toHaveLength(0)
  })

  it('passes the budget config through to the listener', async () => {
    const h = fakeContext()
    apply(h.ctx as never, { budget: 20, userMessageBonus: 5 })
    const a = agentWith()
    h.emit('agent/created', { agent: a.agent })
    // step 1..19 ok, step 20 warns (left 1 => tier 3 fires only when left<=3)
    let decision: unknown
    for (let step = 1; step <= 21; step += 1) {
      decision = await (a.emit('agent/pre-step', { turn: 1, step, messages: [], agent: { id: 'session-a', session: session() } }, ENTER) as Promise<unknown>)
    }
    expect(decision).toEqual({ kind: 'reject' })
  })

  it('stamps the notice with its own source kind and a notice form', async () => {
    const h = fakeContext()
    apply(h.ctx as never, {})
    const a = agentWith()
    h.emit('agent/created', { agent: a.agent })
    const decision = await (a.emit(
      'agent/pre-step',
      { turn: 1, step: 51, messages: [], agent: { id: 'session-a', session: session() } },
      ENTER,
    ) as Promise<{ kind: string; messages?: readonly { source: { kind: string; form: string } }[] }>)
    expect(decision.kind).toBe('enter')
    expect(decision.messages?.[0]?.source.kind).toBe(STEP_BUDGET_SOURCE_KIND)
    expect(decision.messages?.[0]?.source.form).toBe('notice')
  })
})
