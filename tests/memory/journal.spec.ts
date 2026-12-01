import { describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendJournal,
  isJournalFile,
  journalDate,
  journalDirFor,
  journalFilePath,
  listJournalDates,
  readJournal,
  renderJournalEntry,
} from '../../src/memory/journal.ts'

/**
 * The journal is the one memory a session can grow without a model call: the
 * model appends what it did, in its own words, while the context is still in
 * hand. These tests pin the properties that make that safe — append-only,
 * day-scoped, bounded on read — rather than the exact prose written today.
 */

const CLEANUP: string[] = []

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-journal-'))
  CLEANUP.push(dir)
  return dir
}

function cleanup(): void {
  for (const path of CLEANUP.splice(0)) rmSync(path, { recursive: true, force: true })
}

/** A date at a fixed local time, so the file stem is not a moving target. */
function at(year: number, month: number, day: number, hour = 10, minute = 30): Date {
  return new Date(year, month - 1, day, hour, minute, 0, 0)
}

describe('journal paths', () => {
  it('keeps the journal beside the project memory but out of its file', () => {
    const root = scratch()
    expect(journalDirFor(root)).toBe(join(root, '.dsh', 'memory', 'journal'))
    expect(journalFilePath(root, at(2026, 12, 1))).toBe(
      join(root, '.dsh', 'memory', 'journal', '2026-12-01.md'),
    )
  })

  it('names the file by local calendar day', () => {
    // Local, not UTC: work done at 23:30 belongs to the evening the person
    // experienced, not to tomorrow's UTC date.
    expect(journalDate(at(2026, 12, 1, 23, 30))).toBe('2026-12-01')
    expect(journalDate(at(2026, 1, 5, 0, 0))).toBe('2026-01-05')
  })

  it('recognises only its own dated files', () => {
    expect(isJournalFile('2026-12-01.md')).toBe(true)
    expect(isJournalFile('MEMORY.md')).toBe(false)
    expect(isJournalFile('2026-12-01.md.bak')).toBe(false)
    expect(isJournalFile('notes-2026-12-01.md')).toBe(false)
  })
})

describe('appendJournal', () => {
  it('creates the directory and the day heading on the first write', async () => {
    const root = scratch()
    const result = await appendJournal(root, at(2026, 12, 1), { title: '修了窗口 bug', body: '证据窗口按 turn/start 定位。' })
    expect(result.path).toBe(join(root, '.dsh', 'memory', 'journal', '2026-12-01.md'))
    const text = readFileSync(result.path, 'utf8')
    expect(text.startsWith('# 2026-12-01\n')).toBe(true)
    expect(text).toContain('10:30 修了窗口 bug')
    expect(text).toContain('证据窗口按 turn/start 定位。')
    expect(result.length).toBe(text.length)
  })

  it('appends to the same day without rewriting what is already there', async () => {
    const root = scratch()
    const first = await appendJournal(root, at(2026, 12, 1, 9), { title: '一', body: '第一条' })
    const before = readFileSync(first.path, 'utf8')
    const second = await appendJournal(root, at(2026, 12, 1, 15), { title: '二', body: '第二条' })
    const after = readFileSync(second.path, 'utf8')
    // Append-only is the whole safety story: a bad entry costs a line, not the day.
    expect(after.startsWith(before)).toBe(true)
    expect(after).toContain('第一条')
    expect(after).toContain('第二条')
    expect(after.match(/^# 2026-12-01$/gm)).toHaveLength(1)
  })

  it('gives each new day its own file', async () => {
    const root = scratch()
    await appendJournal(root, at(2026, 12, 1), { title: '一', body: '第一条' })
    await appendJournal(root, at(2026, 12, 2), { title: '二', body: '第二条' })
    expect(readdirSync(journalDirFor(root)).sort()).toEqual(['2026-12-01.md', '2026-12-02.md'])
  })

  it('falls back to a generic heading when the model gives no title', async () => {
    const root = scratch()
    const { path } = await appendJournal(root, at(2026, 12, 1), { title: '   ', body: '只有正文' })
    expect(readFileSync(path, 'utf8')).toContain('## 10:30 进展')
  })

  it('restores the day heading to a truncated or emptied file', async () => {
    const root = scratch()
    const dir = journalDirFor(root)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '2026-12-01.md'), '', 'utf8')
    const { path } = await appendJournal(root, at(2026, 12, 1), { title: '续写', body: '正文' })
    // A zero-length file would otherwise produce a log with no date at all.
    expect(readFileSync(path, 'utf8').startsWith('# 2026-12-01\n')).toBe(true)
  })
})

describe('readJournal', () => {
  async function seeded(): Promise<string> {
    const root = scratch()
    await appendJournal(root, at(2026, 11, 28, 9), { title: '旧工作', body: '讨论记忆 scope 拆分。' })
    await appendJournal(root, at(2026, 12, 1, 9), { title: '窗口 bug', body: 'userText 被注入消息占满。' })
    await appendJournal(root, at(2026, 12, 1, 16), { title: '收尾', body: '补了 userStatedRule 信号。' })
    return root
  }

  it('returns nothing before the first write', async () => {
    const root = scratch()
    const result = await readJournal(root)
    expect(result.days).toEqual([])
    expect(result.total).toBe(0)
  })

  it('lists days newest first and keeps a whole day together', async () => {
    const root = await seeded()
    expect(await listJournalDates(root)).toEqual(['2026-12-01', '2026-11-28'])
    const result = await readJournal(root)
    expect(result.days.map(day => day.date)).toEqual(['2026-12-01', '2026-11-28'])
    // Both entries of the newest day survive; a reader never sees half a day.
    expect(result.days[0]?.markdown).toContain('窗口 bug')
    expect(result.days[0]?.markdown).toContain('收尾')
  })

  it('filters by an inclusive date range', async () => {
    const root = await seeded()
    const onlyFirst = await readJournal(root, { since: '2026-12-01', until: '2026-12-01' })
    expect(onlyFirst.days.map(day => day.date)).toEqual(['2026-12-01'])
    const older = await readJournal(root, { until: '2026-11-28' })
    expect(older.days.map(day => day.date)).toEqual(['2026-11-28'])
  })

  it('matches a substring case-insensitively', async () => {
    const root = await seeded()
    const hit = await readJournal(root, { contains: 'USERTEXT' })
    expect(hit.days.map(day => day.date)).toEqual(['2026-12-01'])
    const miss = await readJournal(root, { contains: '从来没有提过' })
    expect(miss.days).toEqual([])
    expect(miss.total).toBe(2)
  })

  it('stops at the character budget and admits the cut', async () => {
    const root = scratch()
    await appendJournal(root, at(2026, 12, 1), { title: '长', body: 'x'.repeat(3000) })
    await appendJournal(root, at(2026, 11, 30), { title: '也长', body: 'y'.repeat(3000) })
    const result = await readJournal(root, { limit: 3200 })
    // The newest day fits; the second does not, and silently dropping it would
    // read as "there was no work that day".
    expect(result.days).toHaveLength(1)
    expect(result.truncated).toBe(true)
  })

  it('returns the head of an oversized first day rather than nothing', async () => {
    const root = scratch()
    await appendJournal(root, at(2026, 12, 1), { title: '巨长', body: 'z'.repeat(9000) })
    const result = await readJournal(root, { limit: 1000 })
    expect(result.days).toHaveLength(1)
    expect(result.days[0]?.markdown.length).toBeLessThan(1100)
    expect(result.truncated).toBe(true)
  })

  it('describes the query it ran, for the reply', async () => {
    const root = await seeded()
    expect((await readJournal(root, {})).described).toBe('最近日志')
    const described = (await readJournal(root, { since: '2026-12-01', contains: '窗口' })).described
    expect(described).toContain('2026-12-01')
    expect(described).toContain('窗口')
  })
})

describe('renderJournalEntry', () => {
  it('leads with the time and the title so a reader can scan a day', () => {
    expect(renderJournalEntry({ title: '定方案', body: '正文' }, at(2026, 12, 1, 8, 5)))
      .toBe('\n## 08:05 定方案\n\n正文\n')
  })

  it('trims surrounding whitespace but keeps the body\'s own line breaks', () => {
    const rendered = renderJournalEntry({ title: ' 多行 ', body: '\n第一段\n\n第二段\n' }, at(2026, 12, 1))
    expect(rendered).toBe('\n## 10:30 多行\n\n第一段\n\n第二段\n')
  })
})

describe('cleanup', () => {
  it('removes every scratch directory after the suite', () => {
    cleanup()
    expect(CLEANUP).toEqual([])
  })
})
