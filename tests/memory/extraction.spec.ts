import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EXTRACTION_SYSTEM_PROMPT,
  ExtractionLedger,
  ExtractionRunner,
  extractionKey,
  extractionLedgerPath,
  isSubstantive,
  parseCandidates,
  type MemoryCandidate,
  type TurnEvidence,
} from '../../src/memory/extraction.ts'

/**
 * Automatic extraction is the one place where a normal turn could quietly cost
 * a model call, in the wrong order, twice. The tests here defend the two
 * guarantees that make it acceptable: ordinary chat costs nothing, and one turn
 * is extracted at most once.
 */

const CLEANUP: string[] = []

afterEach(() => {
  for (const path of CLEANUP.splice(0)) rmSync(path, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-extract-'))
  CLEANUP.push(dir)
  return dir
}

function evidence(overrides: Partial<TurnEvidence> = {}): TurnEvidence {
  return {
    sessionId: 'session-a',
    turnId: 3,
    cwd: 'D:/repo',
    projectRoot: 'D:/repo',
    machine: '公司机',
    userText: '把这个插件的记忆逻辑实现一下',
    assistantText: '已实现热记忆注入。',
    toolDigest: ['write src/memory/plugin.ts'],
    existingMemory: '',
    ...overrides,
  }
}

describe('substantive classifier', () => {
  it('skips plain conversation', () => {
    expect(isSubstantive({ completed: true, producedText: true, succeededTools: [] })).toBe(false)
  })

  it('skips a read-only turn', () => {
    expect(isSubstantive({
      completed: true,
      producedText: true,
      succeededTools: ['read', 'grep', 'glob'],
    })).toBe(false)
  })

  it('accepts a turn that changed files', () => {
    expect(isSubstantive({
      completed: true,
      producedText: true,
      succeededTools: ['edit'],
    })).toBe(true)
  })

  it('accepts a turn where the user stated a rule even with no tools', () => {
    expect(isSubstantive({ completed: true, producedText: true, userStatedRule: true })).toBe(true)
  })

  it('rejects an aborted or failed turn', () => {
    expect(isSubstantive({
      completed: false,
      producedText: true,
      succeededTools: ['write'],
    })).toBe(false)
  })

  it('rejects a turn with no assistant output', () => {
    expect(isSubstantive({ completed: true, producedText: false, filesChanged: true })).toBe(false)
  })

  it('does not treat memory or session tools as substantive work', () => {
    expect(isSubstantive({
      completed: true,
      producedText: true,
      succeededTools: ['memory_update', 'session_search'],
    })).toBe(false)
  })
})

describe('candidate parsing', () => {
  it('reads a well-formed reply', () => {
    const reply = JSON.stringify({
      candidates: [{ scope: 'project', section: '项目约定', text: '只改必要逻辑', confidence: 0.9 }],
    })
    expect(parseCandidates(reply)).toHaveLength(1)
  })

  it('drops a low-confidence guess', () => {
    const reply = JSON.stringify({
      candidates: [
        { scope: 'user', section: '用户偏好', text: '可能喜欢简短', confidence: 0.2 },
        { scope: 'user', section: '用户偏好', text: '使用 pnpm', confidence: 0.95 },
      ],
    })
    expect(parseCandidates(reply).map(c => c.text)).toEqual(['使用 pnpm'])
  })

  it('returns nothing for prose instead of throwing', () => {
    expect(parseCandidates('我觉得这条值得记住。')).toEqual([])
  })

  it('returns nothing for broken JSON', () => {
    expect(parseCandidates('{"candidates": [')).toEqual([])
  })

  it('rejects an unknown scope', () => {
    const reply = JSON.stringify({
      candidates: [{ scope: 'global', section: 'x', text: 'y', confidence: 1 }],
    })
    expect(parseCandidates(reply)).toEqual([])
  })

  it('accepts an empty candidate list as a normal answer', () => {
    expect(parseCandidates('{"candidates":[]}')).toEqual([])
  })
})

describe('idempotency ledger', () => {
  it('runs a turn once and refuses to run it again', async () => {
    const dir = scratch()
    const ledger = new ExtractionLedger(join(dir, 'extractions.json'))
    const key = extractionKey('s1', 1)
    expect(await ledger.shouldRun(key)).toBe(true)
    await ledger.record(key, { state: 'succeeded', at: new Date().toISOString(), written: 1 })
    expect(await ledger.shouldRun(key)).toBe(false)
  })

  it('keeps an empty result terminal so a replayed notification costs nothing', async () => {
    const ledger = new ExtractionLedger(join(scratch(), 'extractions.json'))
    const key = extractionKey('s1', 2)
    await ledger.record(key, { state: 'empty', at: new Date().toISOString() })
    expect(await ledger.shouldRun(key)).toBe(false)
  })

  it('retries a previously failed turn', async () => {
    const ledger = new ExtractionLedger(join(scratch(), 'extractions.json'))
    const key = extractionKey('s1', 3)
    await ledger.record(key, { state: 'failed', at: new Date().toISOString(), reason: 'timeout' })
    expect(await ledger.shouldRun(key)).toBe(true)
  })

  it('separates policy versions so a policy change can reprocess', () => {
    expect(extractionKey('s1', 1, 1)).not.toBe(extractionKey('s1', 1, 2))
  })

  it('treats a corrupt ledger as empty rather than blocking forever', async () => {
    const dir = scratch()
    const path = join(dir, 'extractions.json')
    writeFileSync(path, 'not json')
    const ledger = new ExtractionLedger(path)
    expect(await ledger.shouldRun(extractionKey('s1', 1))).toBe(true)
  })

  it('writes the ledger under the user memory root', () => {
    expect(extractionLedgerPath('C:/home/.dsh/memory'))
      .toBe(join('C:/home/.dsh/memory', 'state', 'extractions.json'))
  })

  it('persists state across instances', async () => {
    const dir = scratch()
    const path = join(dir, 'extractions.json')
    await new ExtractionLedger(path).record(extractionKey('s1', 1), {
      state: 'succeeded',
      at: new Date().toISOString(),
    })
    expect(await new ExtractionLedger(path).shouldRun(extractionKey('s1', 1))).toBe(false)
    expect(readFileSync(path, 'utf8')).toContain('succeeded')
  })
})

describe('extraction runner', () => {
  function runner(options: {
    reply: string
    applied?: MemoryCandidate[]
    failApply?: boolean
    modelThrows?: boolean
  }) {
    const ledger = new ExtractionLedger(join(scratch(), 'extractions.json'))
    const applied: MemoryCandidate[] = options.applied ?? []
    const model = {
      complete: vi.fn(async () => {
        if (options.modelThrows === true) throw new Error('model down')
        return options.reply
      }),
    }
    const instance = new ExtractionRunner({
      ledger,
      model,
      readExisting: async () => '（空）',
      apply: async (candidate) => {
        if (options.failApply === true) throw new Error('limit exceeded')
        applied.push(candidate)
      },
      logger: { warn: vi.fn() },
    })
    return { instance, ledger, model, applied }
  }

  it('applies candidates from one reply', async () => {
    const reply = JSON.stringify({
      candidates: [{ scope: 'project', section: '项目约定', text: '只改必要逻辑', confidence: 0.9 }],
    })
    const { instance, applied } = runner({ reply })
    const outcome = await instance.run(evidence())
    expect(outcome.state).toBe('succeeded')
    expect(outcome.written).toBe(1)
    expect(applied[0]?.text).toBe('只改必要逻辑')
  })

  it('calls the model once for a repeated notification', async () => {
    const reply = JSON.stringify({ candidates: [] })
    const { instance, model } = runner({ reply })
    await instance.run(evidence())
    await instance.run(evidence())
    expect(model.complete).toHaveBeenCalledTimes(1)
  })

  it('reports an empty turn without writing anything', async () => {
    const { instance, applied } = runner({ reply: '{"candidates":[]}' })
    const outcome = await instance.run(evidence())
    expect(outcome.state).toBe('empty')
    expect(applied).toEqual([])
  })

  it('never propagates a model failure to the caller', async () => {
    const { instance } = runner({ reply: '', modelThrows: true })
    const outcome = await instance.run(evidence())
    expect(outcome.state).toBe('failed')
    expect(outcome.written).toBe(0)
  })

  it('keeps other candidates when one is rejected', async () => {
    const reply = JSON.stringify({
      candidates: [
        { scope: 'project', section: '项目约定', text: 'a', confidence: 0.9 },
        { scope: 'project', section: '项目约定', text: 'b', confidence: 0.9 },
      ],
    })
    const { instance } = runner({ reply, failApply: true })
    const outcome = await instance.run(evidence())
    expect(outcome.state).toBe('succeeded')
    expect(outcome.written).toBe(0)
  })

  it('bounds how many candidates one reply may add', async () => {
    const many = Array.from({ length: 12 }, (_, index) => ({
      scope: 'project',
      section: '项目约定',
      text: `fact ${index}`,
      confidence: 0.9,
    }))
    const { instance, applied } = runner({ reply: JSON.stringify({ candidates: many }) })
    await instance.run(evidence())
    expect(applied.length).toBeLessThanOrEqual(5)
  })
})

/**
 * The prompt is the whole quality of an extraction: the reply is parsed
 * strictly, so a rule that is missing here cannot be recovered downstream. Each
 * assertion below pins a failure that was actually observed, not a preference.
 */
describe('extraction prompt', () => {
  const prompt = EXTRACTION_SYSTEM_PROMPT

  it('demands evidence from this conversation instead of inferring traits', () => {
    // Without this the extractor filed the user's role, skill level and mood as
    // facts, inferred from topic and tone alone.
    expect(prompt).toMatch(/接地|出处/)
    expect(prompt).toMatch(/推断/)
  })

  it('allows an empty result and says so plainly', () => {
    // A prompt that only describes what to save pressures the model to save
    // something, which is how a turn gets restated into memory.
    expect(prompt).toContain('{"candidates":[]}')
    expect(prompt).toMatch(/空结果/)
  })

  it('refuses environment-dependent failures as durable rules', () => {
    expect(prompt).toMatch(/环境依赖/)
    expect(prompt).toMatch(/缺命令|未配置凭据/)
  })

  it('refuses negative claims about tools, which harden into self-citations', () => {
    expect(prompt).toMatch(/负面断言/)
    expect(prompt).toMatch(/自我拒绝|固化成/)
  })

  it('stores how to work around a third-party limit, not that it is broken', () => {
    expect(prompt).toMatch(/限流|风控/)
    expect(prompt).toMatch(/只记“怎么绕”|只记.怎么绕/)
  })

  it('forbids dressing an unresolved failure up as a reliable procedure', () => {
    expect(prompt).toMatch(/未解决的失败/)
  })

  it('keeps one fact in exactly one scope', () => {
    expect(prompt).toMatch(/只进一个 scope/)
  })
})