import { describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  JOURNAL_ENTRY_CHAR_LIMIT,
  appendJournal,
  isJournalFile,
  journalDate,
  journalDirFor,
  journalFilePath,
  journalIndexSync,
  listJournalDates,
  readJournal,
  renderJournalEntry,
  retireJournalDays,
  splitJournalEntries,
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

/** Place one day file directly, without going through the append path. */
function writeDay(root: string, date: string, body: string): void {
  mkdirSync(journalDirFor(root), { recursive: true })
  writeFileSync(join(journalDirFor(root), `${date}.md`), `# ${date}\n\n${body}\n`, 'utf8')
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

  it('keeps a generic heading for direct callers that pass no title', async () => {
    const root = scratch()
    const { path } = await appendJournal(root, at(2026, 12, 1), { title: '   ', body: '只有正文' })
    expect(readFileSync(path, 'utf8')).toContain('## 10:30 进展')
  })

  it('renders a title-only entry without a dangling blank paragraph', async () => {
    const root = scratch()
    const { path } = await appendJournal(root, at(2026, 12, 1), { title: '只留标题', body: '  ' })
    // Most work needs no body; an empty paragraph under the heading would cost
    // the reader a line of nothing on every scan.
    expect(readFileSync(path, 'utf8')).toContain('## 10:30 只留标题\n')
    expect(readFileSync(path, 'utf8')).not.toContain('只留标题\n\n')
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

  it('caps an oversized body and reports the cut', async () => {
    const root = scratch()
    const result = await appendJournal(root, at(2026, 12, 1), { title: '超长', body: 'x'.repeat(2000) })
    // A day of verbose entries is a file nobody scans, so the cap belongs in the
    // only writer rather than in the caller that happens to remember it.
    expect(result.truncated).toBe(true)
    const text = readFileSync(result.path, 'utf8')
    expect(text.length).toBeLessThan(JOURNAL_ENTRY_CHAR_LIMIT + 200)
    expect(text).toContain('…')
  })

  it('leaves a body inside the cap untouched', async () => {
    const root = scratch()
    const body = '简短的结论，' + 'y'.repeat(200)
    const result = await appendJournal(root, at(2026, 12, 1), { title: '正常', body })
    expect(result.truncated).toBe(false)
    expect(readFileSync(result.path, 'utf8')).toContain(body)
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

  it('returns only the matching entries of a mixed day', async () => {
    const root = scratch()
    writeDay(root, '2026-12-01', [
      '## 09:00 重构注入路径',
      '',
      '把 systemPrompt.section 换成 pre-step 消息。',
      '',
      '## 11:00 修 readdirSync 导入',
      '',
      '同步 API 在 node:fs。',
      '',
      '## 15:00 调整卡片开关',
      '',
      '关掉自动抽取。',
    ].join('\n'))
    const result = await readJournal(root, { contains: 'readdirSync' })
    // One day holds several unrelated pieces of work. Matching a day as a whole
    // returned all three entries; the caller only asked about one.
    expect(result.days).toHaveLength(1)
    expect(result.days[0]?.markdown).toContain('readdirSync')
    expect(result.days[0]?.markdown).not.toContain('重构注入路径')
    expect(result.days[0]?.markdown).not.toContain('调整卡片开关')
    expect(result.days[0]?.entries).toBe(1)
    expect(result.days[0]?.totalEntries).toBe(3)
  })

  it('returns every entry when no text filter is given', async () => {
    const root = scratch()
    writeDay(root, '2026-12-01', '## 09:00 甲\n\n正文甲\n\n## 11:00 乙\n\n正文乙')
    const result = await readJournal(root)
    expect(result.days[0]?.entries).toBe(2)
    expect(result.days[0]?.totalEntries).toBe(2)
    expect(result.days[0]?.markdown).toContain('正文甲')
    expect(result.days[0]?.markdown).toContain('正文乙')
  })

  it('matches the entry heading as well as its body', async () => {
    const root = scratch()
    writeDay(root, '2026-12-01', '## 09:00 修了窗口 bug\n\n按 turn/start 定位。\n\n## 11:00 别的事\n\n无关。')
    const result = await readJournal(root, { contains: '窗口' })
    expect(result.days[0]?.entries).toBe(1)
    expect(result.days[0]?.markdown).toContain('turn/start')
    expect(result.days[0]?.markdown).not.toContain('无关')
  })

  it('stops at the character budget and admits the cut', async () => {
    const root = scratch()
    // Written directly: the append path caps an entry at 600 characters, and
    // this test is about the read budget, not the write cap.
    writeDay(root, '2026-12-01', 'x'.repeat(3000))
    writeDay(root, '2026-11-30', 'y'.repeat(3000))
    const result = await readJournal(root, { limit: 3200 })
    // The newest day fits; the second does not, and silently dropping it would
    // read as "there was no work that day".
    expect(result.days).toHaveLength(1)
    expect(result.truncated).toBe(true)
  })

  it('returns the head of an oversized first day rather than nothing', async () => {
    const root = scratch()
    writeDay(root, '2026-12-01', 'z'.repeat(9000))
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

describe('splitJournalEntries', () => {
  it('splits on entry headings and drops the day heading', () => {
    const entries = splitJournalEntries('# 2026-12-01\n\n## 09:00 甲\n\n正文甲\n\n## 11:00 乙\n\n正文乙\n')
    expect(entries).toHaveLength(2)
    expect(entries[0]).toContain('09:00 甲')
    expect(entries[1]).toContain('11:00 乙')
    // The day heading is not work; returning it as an entry would pad every hit.
    expect(entries.join('\n')).not.toContain('# 2026-12-01')
  })

  it('keeps a title-only entry as one unit', () => {
    const entries = splitJournalEntries('# 2026-12-01\n\n## 09:00 只有标题\n\n## 11:00 有正文\n\n正文\n')
    expect(entries).toHaveLength(2)
    expect(entries[0]).toBe('## 09:00 只有标题')
  })

  it('returns nothing for an empty or heading-only file', () => {
    expect(splitJournalEntries('')).toEqual([])
    expect(splitJournalEntries('# 2026-12-01\n')).toEqual([])
  })

  it('keeps a file that has no entry headings readable as one entry', () => {
    // Hand-written or older-format files must not vanish: an unreadable day is
    // worse than a day returned as one lump.
    const entries = splitJournalEntries('# 2026-12-01\n\n手写的笔记，没有小标题。\n')
    expect(entries).toHaveLength(1)
    expect(entries[0]).toContain('手写的笔记')
    expect(entries[0]).not.toContain('# 2026-12-01')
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

describe('journalIndexSync', () => {
  it('reports counts, span, and character total without reading bodies', () => {
    const root = scratch()
    writeDay(root, '2026-11-01', '老的一天')
    writeDay(root, '2026-11-20', '近的一天')
    const index = journalIndexSync(root, new Date(2026, 11, 1), 30)
    expect(index.days).toBe(2)
    expect(index.oldest).toBe('2026-11-01')
    expect(index.newest).toBe('2026-11-20')
    expect(index.totalChars).toBeGreaterThan(0)
  })

  it('marks days at or past the retention cut as stale, oldest first', () => {
    const root = scratch()
    writeDay(root, '2026-10-01', 'a')
    writeDay(root, '2026-10-31', 'b')
    writeDay(root, '2026-11-02', 'c')
    writeDay(root, '2026-11-30', 'd')
    // On 2026-12-01 a 30-day window cuts at 2026-11-01, so both October days
    // are stale and November is not.
    const index = journalIndexSync(root, new Date(2026, 11, 1), 30)
    expect(index.stale).toEqual(['2026-10-01', '2026-10-31'])
  })

  it('treats the cut-off day itself as stale', () => {
    const root = scratch()
    writeDay(root, '2026-11-01', 'boundary')
    const index = journalIndexSync(root, new Date(2026, 11, 1), 30)
    // A day exactly 30 days old has stopped changing, which is the whole point
    // of the window; leaving it current for one more day would only defer it.
    expect(index.stale).toEqual(['2026-11-01'])
  })

  it('reports an empty journal rather than throwing when nothing is on disk', () => {
    const root = scratch()
    const index = journalIndexSync(root, new Date(2026, 11, 1), 30)
    expect(index).toEqual({ days: 0, totalChars: 0, stale: [] })
  })

  it('ignores files that are not journal days', () => {
    const root = scratch()
    writeDay(root, '2026-10-01', 'stale')
    const dir = journalDirFor(root)
    writeFileSync(join(dir, 'notes.md'), 'x')
    writeFileSync(join(dir, '2026-10-01.md.bak'), 'x')
    const index = journalIndexSync(root, new Date(2026, 11, 1), 30)
    expect(index.days).toBe(1)
    expect(index.stale).toEqual(['2026-10-01'])
  })
})

describe('retireJournalDays', () => {
  it('removes exactly the named days and leaves the rest', async () => {
    const root = scratch()
    writeDay(root, '2026-10-01', 'a')
    writeDay(root, '2026-10-02', 'b')
    writeDay(root, '2026-11-30', 'c')
    const result = await retireJournalDays(root, ['2026-10-01'])
    expect(result.removed).toEqual(['2026-10-01'])
    expect(result.failed).toEqual([])
    expect(await listJournalDates(root)).toEqual(['2026-11-30', '2026-10-02'])
  })

  it('refuses anything that is not a plain YYYY-MM-DD date', async () => {
    const root = scratch()
    writeDay(root, '2026-10-01', 'a')
    // The one destructive call in the module must not be steerable outside the
    // journal directory, so traversal and globs are rejected before any unlink.
    const result = await retireJournalDays(root, ['../MEMORY.md', '2026-10-01.md', '*'])
    expect(result.removed).toEqual([])
    expect(result.failed).toEqual(['../MEMORY.md', '2026-10-01.md', '*'])
    expect(await listJournalDates(root)).toEqual(['2026-10-01'])
  })

  it('reports a missing day as failed instead of throwing', async () => {
    const root = scratch()
    const result = await retireJournalDays(root, ['2026-10-01'])
    expect(result.removed).toEqual([])
    expect(result.failed).toEqual(['2026-10-01'])
  })
})
describe('cleanup', () => {
  it('removes every scratch directory after the suite', () => {
    cleanup()
    expect(CLEANUP).toEqual([])
  })
})
