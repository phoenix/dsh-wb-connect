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
