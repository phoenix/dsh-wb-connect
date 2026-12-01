import { describe, expect, it } from 'vitest'
import { collectTurn, type TurnCollectorAgent } from '../../src/memory/plugin.ts'

/**
 * `collectTurn` reads a closing turn out of DSH's own session log.
 *
 * The shape below is the one DSH 0.2.2 actually commits — every event is
 * `{ type, seq, time, data }`, message text lives in `data.message.content` as
 * content blocks, and a tool result names its tool only through the `callId`
 * its `tool/call` event declared. These tests pin that contract: reading an
 * `events` array that does not exist, or fields on the envelope that DSH keeps
 * under `data`, silently yields an empty turn — and an empty turn is never
 * substantive, so automatic extraction would never run at all.
 */

/** One committed session event, as DSH writes it. */
interface Event {
  type: string
  seq: number
  data: Record<string, unknown>
}

function textBlocks(text: string) {
  return [{ type: 'text', text }]
}

/** Build a fake Agent whose Session exposes only the real reading API. */
function agentWith(events: readonly Event[], cwd = 'D:/repo'): TurnCollectorAgent {
  return {
    session: {
      header: { cwd },
      // DSH's Session has no `events` property; this is the documented reader.
      snapshotEvents: () => events,
    },
  }
}

const TURN_START: Event = { type: 'turn/start', seq: 0, data: { turn: 1 } }

describe('collectTurn reads the real session log', () => {
  it('finds the user text, the assistant answer, and the tool calls of the closing turn', async () => {
    const events: Event[] = [
      TURN_START,
      {
        type: 'user/message',
        seq: 1,
        data: { role: 'user', content: textBlocks('记住：这个项目只用 pnpm'), source: { kind: 'user' } },
      },
      { type: 'tool/call', seq: 2, data: { turn: 1, step: 0, callId: 'c1', name: 'write', arguments: '{}' } },
      {
        type: 'tool/result',
        seq: 3,
        data: {
          turn: 1,
          step: 0,
          message: { role: 'tool', toolCallId: 'c1', content: textBlocks('written') },
        },
      },
      {
        type: 'assistant/message',
        seq: 4,
        data: {
          turn: 1,
          step: 0,
          message: { role: 'assistant', content: textBlocks('已写入 package.json') },
          stream: [],
        },
      },
    ]

    const { signals, evidence } = await collectTurn(agentWith(events), 1)

    expect(signals.succeededTools).toEqual(['write'])
    expect(signals.filesChanged).toBe(true)
    expect(signals.producedText).toBe(true)
    expect(evidence.userText).toContain('只用 pnpm')
    expect(evidence.assistantText).toContain('已写入 package.json')
    expect(evidence.toolDigest[0]).toContain('write')
  })

  it('reports no work for a read-only turn, so the classifier can skip it', async () => {
    const events: Event[] = [
      TURN_START,
      { type: 'user/message', seq: 1, data: { role: 'user', content: textBlocks('看看这个文件') } },
      { type: 'tool/call', seq: 2, data: { turn: 1, step: 0, callId: 'c1', name: 'read', arguments: '{}' } },
      {
        type: 'tool/result',
        seq: 3,
        data: { turn: 1, step: 0, message: { role: 'tool', toolCallId: 'c1', content: textBlocks('file body') } },
      },
      { type: 'assistant/message', seq: 4, data: { turn: 1, step: 0, message: { role: 'assistant', content: textBlocks('看完了') }, stream: [] } },
    ]

    const { signals } = await collectTurn(agentWith(events), 1)
    expect(signals.succeededTools).toEqual(['read'])
    expect(signals.filesChanged).toBe(false)
  })

  it('ignores other turns in the same session', async () => {
    const events: Event[] = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'tool/call', seq: 1, data: { turn: 1, step: 0, callId: 'old', name: 'write', arguments: '{}' } },
      { type: 'turn/start', seq: 2, data: { turn: 2 } },
      { type: 'user/message', seq: 3, data: { role: 'user', content: textBlocks('只读一下') } },
      { type: 'tool/call', seq: 4, data: { turn: 2, step: 0, callId: 'now', name: 'grep', arguments: '{}' } },
      {
        type: 'tool/result',
        seq: 5,
        data: { turn: 2, step: 0, message: { role: 'tool', toolCallId: 'now', content: textBlocks('hit') } },
      },
      { type: 'assistant/message', seq: 6, data: { turn: 2, step: 0, message: { role: 'assistant', content: textBlocks('完成') }, stream: [] } },
    ]

    const { signals, evidence } = await collectTurn(agentWith(events), 2)
    expect(signals.succeededTools).toEqual(['grep'])
    expect(signals.filesChanged).toBe(false)
    expect(evidence.userText).toContain('只读一下')
  })

  it('does not claim a name for a tool result whose call event is missing', async () => {
    const events: Event[] = [
      TURN_START,
      {
        type: 'tool/result',
        seq: 1,
        data: { turn: 1, step: 0, message: { role: 'tool', toolCallId: 'ghost', content: textBlocks('x') } },
      },
    ]
    const { signals } = await collectTurn(agentWith(events), 1)
    expect(signals.succeededTools).toEqual([])
  })

  it('survives a Session that cannot be read, reporting an empty turn instead of throwing', async () => {
    const broken: TurnCollectorAgent = {
      session: {
        header: { cwd: 'D:/repo' },
        snapshotEvents: () => {
          throw new Error('log unavailable')
        },
      },
    }
    const { signals } = await collectTurn(broken, 1)
    expect(signals.producedText).toBe(false)
    expect(signals.succeededTools).toEqual([])
  })
})

/**
 * A `user/message` carries no `turn` field — only `assistant/message`,
 * `tool/call` and `tool/result` do. Filtering user text by `data.turn`
 * therefore matched nothing, and every extraction re-read the whole
 * conversation from its first word, so a long session was always summarized
 * from its oldest turns. The tests below pin the two things that make the
 * window correct: `turn/start` as the boundary, and `source.kind` as the test
 * for whether a message is the user's own.
 */
describe('collectTurn bounds the window to the closing turn', () => {
  it('reads only the user text after this turn started', async () => {
    const events: Event[] = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 1,
        data: { role: 'user', content: textBlocks('第一轮的旧要求'), source: { kind: 'user' } },
      },
      { type: 'assistant/message', seq: 2, data: { turn: 1, step: 0, message: { role: 'assistant', content: textBlocks('好') }, stream: [] } },
      { type: 'turn/start', seq: 3, data: { turn: 2 } },
      {
        type: 'user/message',
        seq: 4,
        data: { role: 'user', content: textBlocks('第二轮的新要求'), source: { kind: 'user' } },
      },
      { type: 'assistant/message', seq: 5, data: { turn: 2, step: 0, message: { role: 'assistant', content: textBlocks('收到') }, stream: [] } },
    ]

    const { evidence } = await collectTurn(agentWith(events), 2)
    expect(evidence.userText).toContain('第二轮的新要求')
    expect(evidence.userText).not.toContain('第一轮的旧要求')
  })

  it('excludes every injected message, so the user request is not pushed out of the window', async () => {
    // The shape that broke this: one huge injection sits between the user's
    // words and the 2000-character cut, and the real request is lost.
    const events: Event[] = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 1,
        data: { role: 'user', content: textBlocks('记住：这个项目只用 pnpm'), source: { kind: 'user' } },
      },
      {
        type: 'user/message',
        seq: 2,
        data: { role: 'user', content: textBlocks('I'.repeat(3000)), source: { kind: 'agent-instructions' } },
      },
      {
        type: 'user/message',
        seq: 3,
        data: { role: 'user', content: textBlocks('M'.repeat(4000)), source: { kind: 'dsh-memory', form: 'snapshot' } },
      },
      {
        type: 'user/message',
        seq: 4,
        data: { role: 'user', content: textBlocks('S'.repeat(6000)), source: { kind: 'skill-catalog', form: 'catalog' } },
      },
      { type: 'assistant/message', seq: 5, data: { turn: 1, step: 0, message: { role: 'assistant', content: textBlocks('好') }, stream: [] } },
    ]

    const { evidence } = await collectTurn(agentWith(events), 1)
    expect(evidence.userText).toBe('记住：这个项目只用 pnpm')
  })

  it('does not treat a compaction checkpoint as fresh user input', async () => {
    const events: Event[] = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 1,
        data: { role: 'user', content: textBlocks('压缩摘要里的旧话'), source: { kind: 'compact-checkpoint' } },
      },
      {
        type: 'user/message',
        seq: 2,
        data: { role: 'user', content: textBlocks('压缩后我说的话'), source: { kind: 'user' } },
      },
    ]

    const { evidence } = await collectTurn(agentWith(events), 1)
    expect(evidence.userText).toBe('压缩后我说的话')
  })

  it('keeps the user text when the log carries no turn marker', async () => {
    // Losing the user's own words is worse than reading a wider window, and
    // the signals still come from turn-tagged events, so they cannot inflate.
    const events: Event[] = [
      {
        type: 'user/message',
        seq: 0,
        data: { role: 'user', content: textBlocks('没有 turn/start 也要读到'), source: { kind: 'user' } },
      },
    ]

    const { evidence } = await collectTurn(agentWith(events), 1)
    expect(evidence.userText).toContain('没有 turn/start 也要读到')
  })

  it('flags a turn where the user restated a standing rule, so a read-only turn still extracts', async () => {
    const events: Event[] = [
      TURN_START,
      {
        type: 'user/message',
        seq: 1,
        data: { role: 'user', content: textBlocks('以后都用 pnpm，不要用 npm'), source: { kind: 'user' } },
      },
    ]

    const { signals } = await collectTurn(agentWith(events), 1)
    expect(signals.userStatedRule).toBe(true)
  })

  it('does not flag an ordinary request as a stated rule', async () => {
    const events: Event[] = [
      TURN_START,
      {
        type: 'user/message',
        seq: 1,
        data: { role: 'user', content: textBlocks('这个功能都还没做完，先看看代码'), source: { kind: 'user' } },
      },
    ]

    const { signals } = await collectTurn(agentWith(events), 1)
    expect(signals.userStatedRule).toBe(false)
  })
})
