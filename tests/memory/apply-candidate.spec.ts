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
  const patches: Array<{ match?: string; id?: string; text: string }> = []
  return {
    calls,
    patches,
    brain: {
      retain: vi.fn(async (input: { text: string; scope: string; kind: string; machine?: string }) => {
        calls.push(input)
        return { accepted: true, detail: 'queued' }
      }),
      patch: vi.fn(async (input: { match?: string; id?: string; text: string }) => {
        patches.push(input)
        return { status: 'patched' as const, detail: '已改写' }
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

describe('applyCandidate brain correction', () => {
  it('rewrites the superseded brain entry through patch instead of retaining a second fact', async () => {
    const store = new HotStore({ projectRoot: scratch(), userRoot: scratch() })
    const { calls, patches, brain } = brainStub()
    const candidate: MemoryCandidate = {
      scope: 'brain',
      section: '评测结论',
      text: 'qwen38-27b-w8a8 的 22 是 910C 实测结果，与 4×910B2 的 32 不可比',
      confidence: 0.9,
      supersedes: '同网关 qwen38-27b-w8a8 的既有结果为 22（最大可持续并发）。',
    }
    await applyCandidate(store, brain, candidate, evidence('公司机'))
    expect(patches).toHaveLength(1)
    expect(patches[0]?.match).toBe(candidate.supersedes)
    expect(patches[0]?.text).toBe(candidate.text)
    expect(calls).toHaveLength(0)
  })

  it('still retains a brain candidate with no supersedes', async () => {
    const store = new HotStore({ projectRoot: scratch(), userRoot: scratch() })
    const { calls, patches, brain } = brainStub()
    const candidate: MemoryCandidate = {
      scope: 'brain',
      section: '评测结论',
      text: '新事实',
      confidence: 0.9,
    }
    await applyCandidate(store, brain, candidate, evidence('公司机'))
    expect(calls).toHaveLength(1)
    expect(patches).toHaveLength(0)
  })
})
