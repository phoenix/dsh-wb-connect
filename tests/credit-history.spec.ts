import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkBuddyCreditHistoryStore } from '../src/credit-history.ts'
import type { WorkBuddyCredits } from '../src/upstream.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function store(): WorkBuddyCreditHistoryStore {
  const dir = mkdtempSync(join(tmpdir(), 'wb-credit-history-'))
  dirs.push(dir)
  return new WorkBuddyCreditHistoryStore({ path: join(dir, 'history.json') })
}
function credits(startTimeMs: number, endTimeMs: number, remain: number): WorkBuddyCredits {
  return { total: remain, accounts: [{ resourceId: 'resource-a', packageName: 'Pro', size: 1000, remain, startTimeMs, endTimeMs }] }
}
const start = new Date(2026, 10, 1).getTime()
const end = new Date(2026, 11, 1).getTime()

describe('WorkBuddyCreditHistoryStore', () => {
  it('keeps only the last reading of each local day, including a balance increase', () => {
    const history = store()
    history.record('account', credits(start, end, 800), new Date(2026, 10, 20, 9).getTime())
    history.record('account', credits(start, end, 750), new Date(2026, 10, 20, 10).getTime())
    history.record('account', credits(start, end, 900), new Date(2026, 10, 20, 18).getTime())
    history.record('account', credits(start, end, 850), new Date(2026, 10, 21, 8).getTime())
    expect(history.points('account')).toEqual([
      { key: 'resource-a', packageName: 'Pro', size: 1000, startTimeMs: start, endTimeMs: end, estimated: false, points: [
        { at: new Date(2026, 10, 20, 18).getTime(), remain: 900 },
        { at: new Date(2026, 10, 21, 8).getTime(), remain: 850 },
      ] },
    ])
  })

  it('replaces a package history when its cycle changes and isolates accounts', () => {
    const history = store()
    history.record('a', credits(start, end, 800), new Date(2026, 10, 20).getTime())
    history.record('b', credits(start, end, 700), new Date(2026, 10, 20).getTime())
    history.record('a', credits(new Date(2026, 11, 1).getTime(), new Date(2027, 0, 1).getTime(), 1000), new Date(2026, 11, 2).getTime())
    expect(history.points('a')[0]?.points).toHaveLength(1)
    expect(history.points('a')[0]?.points[0]?.remain).toBe(1000)
    expect(history.points('b')[0]?.points[0]?.remain).toBe(700)
  })

  it('persists and ignores malformed files and unavailable storage', () => {
    const history = store()
    history.record('account', credits(start, end, 800), new Date(2026, 10, 20).getTime())
    expect(new WorkBuddyCreditHistoryStore({ path: history.filePath() }).points('account')[0]?.points).toHaveLength(1)
    writeFileSync(history.filePath(), '{broken')
    expect(store().points('account')).toEqual([])
    expect(() => new WorkBuddyCreditHistoryStore({ path: join(history.filePath(), 'child.json') }).record('a', credits(start, end, 800), Date.now())).not.toThrow()
  })

  it('does not write secrets or unlimited accounts to the history', () => {
    const history = store()
    history.record('account', { total: 0, unlimited: true, accounts: [{ packageName: 'enterprise', remain: 0, size: 0, unlimited: true }] }, Date.now())
    expect(history.points('account')).toEqual([])
    expect(existsSync(history.filePath())).toBe(false)
  })
})
