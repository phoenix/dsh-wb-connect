import { describe, expect, it } from 'vitest'
import {
  DEFAULT_STEP_BUDGET,
  DEFAULT_USER_MESSAGE_BONUS,
  DEFAULT_WRITE_BONUS,
  STEP_BUDGET_SOURCE_KIND,
  WARNING_TIERS,
  budgetForTurn,
  createStepBudgetState,
  evaluateStep,
  pickWarningTier,
  stepBudgetMessage,
  stepBudgetNoticeText,
  userMessagesInTurn,
  withStepBudget,
  writeOperationsInTurn,
  type StepBudgetDecision,
  type StepBudgetPayload,
  type StepBudgetSession,
  type StepBudgetState,
} from '../../src/step-budget/index.ts'

/**
 * Step budget: a hard per-turn ceiling with graduated warnings.
 *
 * The budget counts `payload.step` directly — unlike the pi-mode silence
 * reminder it never resets on visible text — so these tests drive the pure
 * evaluator instead of a model.
 */

function sessionWith(events: readonly unknown[]): StepBudgetSession {
  return { snapshotEvents: () => events }
}

function turnStart(turn: number): unknown {
  return { type: 'turn/start', seq: 0, data: { turn } }
}

function humanMessage(turn: number): unknown {
  return { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } }
}

function writeCall(callId: string, name = 'write'): unknown {
  return { type: 'tool/call', data: { turn: 1, step: 1, callId, name } }
}

function writeResult(callId: string, isError = false): unknown {
  return { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: callId, isError, content: [] } } }
}

function payload(
  step: number,
  turn = 1,
  messages: readonly unknown[] = [],
  session: StepBudgetSession = sessionWith([]),
): StepBudgetPayload {
  return { turn, step, messages: messages as never, agent: { id: 'session-a', session } }
}

const ENTER: () => Promise<StepBudgetDecision> = () => Promise.resolve({ kind: 'enter', messages: [] })

describe('budgetForTurn', () => {
  it('starts at 100 for a turn with only its opening user message', () => {
    expect(budgetForTurn(1)).toBe(DEFAULT_STEP_BUDGET)
    expect(DEFAULT_STEP_BUDGET).toBe(100)
  })

  it('adds 10 for each user message after the opening one', () => {
    expect(budgetForTurn(2)).toBe(100 + DEFAULT_USER_MESSAGE_BONUS)
    expect(budgetForTurn(3)).toBe(120)
  })

  it('never goes below the base when the log has no user message', () => {
    expect(budgetForTurn(0)).toBe(100)
  })

  it('adds 5 for each successful write operation', () => {
    expect(budgetForTurn(1, 100, 10, 2)).toBe(110)
    expect(DEFAULT_WRITE_BONUS).toBe(5)
  })
})

describe('userMessagesInTurn', () => {
  it('counts only source.kind === user messages after this turn starts', () => {
    const events = [
      turnStart(1),
      humanMessage(1),
      { type: 'user/message', data: { source: { kind: 'time-context' }, content: [] } },
      { type: 'user/message', data: { source: { kind: 'dsh-memory' }, content: [] } },
      { type: 'user/message', data: { message: { source: { kind: 'user' } } } },
    ]
    expect(userMessagesInTurn(sessionWith(events), 1)).toBe(2)
  })

  it('ignores user messages from an earlier turn', () => {
    const events = [turnStart(1), humanMessage(1), turnStart(2), humanMessage(2)]
    expect(userMessagesInTurn(sessionWith(events), 2)).toBe(1)
  })

  it('answers 0 when the log cannot be read', () => {
    const session: StepBudgetSession = {
      snapshotEvents: () => {
        throw new Error('log gone')
      },
    }
    expect(userMessagesInTurn(session, 1)).toBe(0)
  })

  it('answers 0 when the turn has no turn/start boundary', () => {
    expect(userMessagesInTurn(sessionWith([humanMessage(1)]), 1)).toBe(0)
  })
})

describe('writeOperationsInTurn', () => {
  it('counts successful write/edit/apply_patch/str_replace_editor calls only', () => {
    const events = [
      turnStart(1),
      writeCall('c1', 'write'), writeResult('c1'),
      writeCall('c2', 'edit'), writeResult('c2'),
      writeCall('c3', 'apply_patch'), writeResult('c3'),
      writeCall('c4', 'str_replace_editor'), writeResult('c4'),
      writeCall('c5', 'read'), writeResult('c5'),
      writeCall('c6', 'pwsh'), writeResult('c6'),
    ]
    expect(writeOperationsInTurn(sessionWith(events), 1)).toBe(4)
  })

  it('does not count a failed write (isError true)', () => {
    const events = [turnStart(1), writeCall('c1'), writeResult('c1', true)]
    expect(writeOperationsInTurn(sessionWith(events), 1)).toBe(0)
  })

  it('does not count a write call with no tool/result yet', () => {
    const events = [turnStart(1), writeCall('c1')]
    expect(writeOperationsInTurn(sessionWith(events), 1)).toBe(0)
  })

  it('ignores writes from an earlier turn', () => {
    const events = [turnStart(1), writeCall('c1'), writeResult('c1'), turnStart(2)]
    expect(writeOperationsInTurn(sessionWith(events), 2)).toBe(0)
  })

  it('answers 0 when the log cannot be read', () => {
    const session: StepBudgetSession = {
      snapshotEvents: () => { throw new Error('log gone') },
    }
    expect(writeOperationsInTurn(session, 1)).toBe(0)
  })
})

describe('evaluateStep — the 100-step ladder', () => {
  it('is silent for the opening steps', () => {
    const state = createStepBudgetState()
    for (const step of [1, 2, 30, 50]) {
      expect(evaluateStep(state, payload(step)).kind).toBe('ok')
    }
  })

  it('warns at 50 / 25 / 10 / 3 remaining and rejects at 0', () => {
    const state = createStepBudgetState()
    const seen: Array<number | undefined> = []
    for (let step = 1; step <= 100; step += 1) {
      const verdict = evaluateStep(state, payload(step))
      if (verdict.kind === 'warn') {
        seen.push(verdict.tier)
        state.warned.add(verdict.tier as number)
      }
      expect(verdict.kind === 'reject').toBe(false)
    }
    expect(seen).toEqual([50, 25, 10, 3])
    expect(evaluateStep(state, payload(101)).kind).toBe('reject')
  })

  it('announces a tier only once across steps', () => {
    const state = createStepBudgetState()
    state.turn = 1
    state.warned.add(50)
    expect(evaluateStep(state, payload(51)).kind).toBe('ok')
    expect(evaluateStep(state, payload(76)).tier).toBe(25)
  })

  it('a user message in the mid-turn extends the budget by 10', () => {
    const state = createStepBudgetState()
    // The opening message plus one mid-turn message => budget 110.
    const session = sessionWith([turnStart(1), humanMessage(1), humanMessage(1)])
    expect(evaluateStep(state, payload(101, 1, [], session)).kind).toBe('warn')
    expect(evaluateStep(state, payload(111, 1, [], session)).kind).toBe('reject')
  })

  it('counts a just-claimed user message that is not in the log yet', () => {
    // At pre-step time the claimed message has no user/message event yet.
    const state = createStepBudgetState()
    const session = sessionWith([turnStart(1), humanMessage(1)])
    const claimed = [{ source: { kind: 'user' } }]
    const verdict = evaluateStep(state, payload(101, 1, claimed, session))
    expect(verdict.kind).toBe('warn')
    expect(verdict.tier).toBe(10)
  })

  it('a successful write operation in the turn extends the budget by 5', () => {
    const state = createStepBudgetState()
    const session = sessionWith([turnStart(1), humanMessage(1), writeCall('c1'), writeResult('c1')])
    // budget = 100 + 1 write * 5 = 105
    expect(evaluateStep(state, payload(102, 1, [], session)).kind).toBe('warn')
    expect(evaluateStep(state, payload(106, 1, [], session)).kind).toBe('reject')
  })

  it('does not count injected context as a user message', () => {
    const claimed = [{ source: { kind: 'time-context' } }, { source: { kind: 'dsh-memory' } }]
    expect(evaluateStep(createStepBudgetState(), payload(101, 1, claimed)).kind).toBe('reject')
  })

  it('resets warning tiers and the counter when the turn changes', () => {
    const state = createStepBudgetState()
    state.warned.add(50)
    state.turn = 1
    expect(evaluateStep(state, payload(1, 2)).kind).toBe('ok')
    expect(state.turn).toBe(2)
    expect(state.warned.size).toBe(0)
  })
})

describe('stepBudgetNoticeText', () => {
  it('fills the three numbers and matches each tier tone', () => {
    expect(stepBudgetNoticeText(50, 50, 100)).toContain('已用 50/100 步')
    expect(stepBudgetNoticeText(50, 50, 100)).toContain('还剩 50 步')
    expect(stepBudgetNoticeText(50, 50, 100)).toContain('别顺手扩大范围')
    expect(stepBudgetNoticeText(25, 75, 100)).toContain('开始收尾')
    expect(stepBudgetNoticeText(10, 90, 100)).toContain('只做收尾')
    expect(stepBudgetNoticeText(3, 97, 100)).toBe(
      '【步数预算】只剩 3 步。立即给出最终答复，结束本轮；如果觉得当前信息不足以给出可靠结论，就如实说明还缺什么，不要硬凑。',
    )
  })

  it('is written for execution work too, not only for investigation', () => {
    // A turn is often implementation, not research: the text must not tell a
    // model that is halfway through writing code to "stop investigating".
    const all = [50, 25, 10, 3].map(tier => stepBudgetNoticeText(tier, 100 - tier, 100)).join('\n')
    expect(all).not.toContain('调查')
    expect(all).not.toContain('证据')
    expect(all).not.toContain('不得再调用工具')
  })

  it('lets the last tiers admit insufficient information instead of forcing a low-quality answer', () => {
    for (const tier of [10, 3]) {
      expect(stepBudgetNoticeText(tier, 100 - tier, 100)).toContain('信息不足')
      expect(stepBudgetNoticeText(tier, 100 - tier, 100)).toContain('如实说明还缺什么')
    }
  })
})

describe('pickWarningTier', () => {
  it('returns the most urgent fresh tier and never mutates the set', () => {
    const warned = new Set<number>()
    expect(pickWarningTier(50, warned)).toBe(50)
    expect(warned.size).toBe(0)
    expect(pickWarningTier(25, new Set([50]))).toBe(25)
    expect(pickWarningTier(25, new Set([50, 25]))).toBeUndefined()
    expect(pickWarningTier(0, new Set())).toBeUndefined()
  })
})

describe('withStepBudget', () => {
  it('appends the notice to an enter decision and stamps its own source kind', async () => {
    const state = createStepBudgetState()
    const decision = await withStepBudget(state, payload(51), ENTER, { warn: () => {} })
    expect(decision.kind).toBe('enter')
    const messages = decision.kind === 'enter' ? decision.messages : []
    expect(messages).toHaveLength(1)
    expect((messages[0] as { source: { kind: string } }).source.kind).toBe(STEP_BUDGET_SOURCE_KIND)
    expect(STEP_BUDGET_SOURCE_KIND).not.toBe('user')
  })

  it('keeps the messages the downstream decision already carried', async () => {
    const existing = { source: { kind: 'dsh-memory' } }
    const decision = await withStepBudget(
      createStepBudgetState(),
      payload(51),
      () => Promise.resolve({ kind: 'enter', messages: [existing] }),
      { warn: () => {} },
    )
    expect(decision.kind === 'enter' ? decision.messages.length : 0).toBe(2)
  })

  it('turns into reject at the ceiling without calling next twice', async () => {
    let calls = 0
    const decision = await withStepBudget(
      createStepBudgetState(),
      payload(101),
      () => {
        calls += 1
        return Promise.resolve({ kind: 'enter', messages: [] })
      },
      { warn: () => {} },
    )
    expect(decision).toEqual({ kind: 'reject' })
    expect(calls).toBe(1)
  })

  it('leaves an already rejected decision rejected', async () => {
    const decision = await withStepBudget(
      createStepBudgetState(),
      payload(51),
      () => Promise.resolve({ kind: 'reject' }),
      { warn: () => {} },
    )
    expect(decision).toEqual({ kind: 'reject' })
  })

  it('yields to a pi-mode progress reminder in the same decision, keeping the tier unspent', async () => {
    const state = createStepBudgetState()
    const reminder = { source: { kind: 'pi-progress-reminder' } }
    const first = await withStepBudget(
      state,
      payload(51),
      () => Promise.resolve({ kind: 'enter', messages: [reminder] }),
      { warn: () => {} },
    )
    expect(first.kind === 'enter' ? first.messages.length : -1).toBe(1)

    const second = await withStepBudget(state, payload(52), ENTER, { warn: () => {} })
    const messages = second.kind === 'enter' ? second.messages : []
    expect(messages).toHaveLength(1)
    expect((messages[0] as { source: { kind: string } }).source.kind).toBe(STEP_BUDGET_SOURCE_KIND)
  })

  it('a rejection is not yielded to the progress reminder', async () => {
    const state = createStepBudgetState()
    const reminder = { source: { kind: 'pi-progress-reminder' } }
    const decision = await withStepBudget(
      state,
      payload(101),
      () => Promise.resolve({ kind: 'enter', messages: [reminder] }),
      { warn: () => {} },
    )
    expect(decision).toEqual({ kind: 'reject' })
  })

  it('reports an evaluation failure without blocking the step', async () => {
    const warnings: string[] = []
    const decision = await withStepBudget(
      createStepBudgetState(),
      payload(51, 1, null as unknown as []),
      ENTER,
      { warn: message => warnings.push(message) },
    )
    expect(decision.kind).toBe('enter')
    expect(warnings.length).toBe(1)
  })
})

describe('stepBudgetMessage', () => {
  it('gives the notice a message id — a user/message without one fails session validation', () => {
    const first = stepBudgetMessage('a')
    const second = stepBudgetMessage('a')
    expect(typeof first.id).toBe('string')
    expect(first.id.length).toBeGreaterThan(0)
    expect(first.id).not.toBe(second.id)
  })
})

describe('WARNING_TIERS', () => {
  it('is the agreed 50 / 25 / 10 / 3 ladder, ascending', () => {
    expect([...WARNING_TIERS]).toEqual([3, 10, 25, 50])
  })
})
