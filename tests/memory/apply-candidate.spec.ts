import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyCandidate } from '../../src/memory/plugin.ts'
import { HotStore } from '../../src/memory/hot-store.ts'
import { brainTags } from '../../src/memory/hindsight-adapter.ts'
import type { MemoryCandidate } from '../../src/memory/extraction.ts'
import type { TurnEvidence } from '../../src/memory/extraction.ts'

/**
 * Whether a fact carries a machine tag is a judgement about *where the fact is
 * true*, not about which host typed it. `brainTags` already draws that line —
 * only an explicit machine, or a `user` fact, may claim one — so the caller that
 * forwards extracted candidates has to honour the same rule. It did not: every
 * auto-extracted brain fact was stamped with the writer's host name, which made
 * general conclusions read as machine-specific and invited the model to hedge
 * about a rule that holds everywhere.
 */

const CLEANUP: string[] = []

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-apply-candidate-'))
  CLEANUP.push(dir)
  return dir
}

function evidence(machine: string): TurnEvidence {
  return { projectRoot: '/repo', machine } as TurnEvidence
}

function brainStub() {
  const calls: Array<{ text: string; scope: string; kind: string; machine?: string }> = []
  return {
    calls,
    brain: {
      retain: vi.fn(async (input: { text: string; scope: string; kind: string; machine?: string }) => {
        calls.push(input)
        return { accepted: true, detail: 'queued' }
      }),
      recall: vi.fn(async () => []),
      invalidate: vi.fn(async () => ({ status: 'invalidated' as const, detail: 'stub' })),
    },
  }
}

describe('applyCandidate machine tagging', () => {
  it('does not stamp a general brain fact with the writer machine', async () => {
    const store = new HotStore({ projectRoot: scratch(), userRoot: scratch() })
    const { calls, brain } = brainStub()
    const candidate: MemoryCandidate = {
      scope: 'brain',
      section: '排障结论',
      text: 'DSH 插件改动后必须重建 lib 才生效',
      confidence: 0.9,
    }
    await applyCandidate(store, brain, candidate, evidence('公司机'))
    expect(calls[0]?.machine).toBeUndefined()
    // The consequence, stated the way the bank will read it.
    expect(brainTags({ scope: 'brain', kind: 'note', machine: calls[0]?.machine }, { machine: '公司机' }))
      .not.toContain('machine:公司机')
  })

  it('keeps an explicit machine the extractor attached', async () => {
    const store = new HotStore({ projectRoot: scratch(), userRoot: scratch() })
    const { calls, brain } = brainStub()
    const candidate: MemoryCandidate = {
      scope: 'brain',
      section: '排障结论',
      text: '这台机器上 WSL 的 wslpath 输出带 BOM',
      confidence: 0.9,
      machine: '公司机',
    }
    await applyCandidate(store, brain, candidate, evidence('公司机'))
    expect(calls[0]?.machine).toBe('公司机')
  })
})
