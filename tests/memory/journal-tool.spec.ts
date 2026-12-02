import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memoryJournalTool, memoryUpdateTool } from '../../src/memory/tools.ts'
import { journalDate, journalDirFor, journalFilePath, listJournalDates } from '../../src/memory/journal.ts'
import { HotStore } from '../../src/memory/hot-store.ts'
import { DENSITY_RULES } from '../../src/memory/wording.ts'
import { memorySectionText } from '../../src/memory/plugin.ts'

/**
 * `memory_journal` is the model's own work log. It has two failure modes worth
 * pinning: writing without a project (which must refuse rather than drop the
 * note) and reading with no log yet (which must answer plainly rather than
 * pretending the search failed).
 */

const CLEANUP: string[] = []

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-journal-tool-'))
  CLEANUP.push(dir)
  return dir
}

function cleanup(): void {
  for (const path of CLEANUP.splice(0)) rmSync(path, { recursive: true, force: true })
}

function issue(root: string) {
  return memoryJournalTool({
    store: new HotStore({ projectRoot: root, userRoot: join(root, 'home') }),
    logger: { warn: vi.fn(), info: vi.fn() },
    projectRoot: root,
  })
}

/** Place one day file directly, without going through the append path. */
function writeDayFile(root: string, date: string): void {
  mkdirSync(journalDirFor(root), { recursive: true })
  writeFileSync(join(journalDirFor(root), `${date}.md`), `# ${date}\n\n旧记录\n`, 'utf8')
}

/** Run one call the way the executor would: validated args in, value out. */
async function call(root: string, args: Record<string, unknown>) {
  return await issue(root).execute(args as never, {} as never) as Record<string, unknown>
}

describe('memory_journal write', () => {
  it('states the constraints the model needs at the moment it writes', async () => {
    const root = scratch()
    const tool = issue(root)
    // The tool description is what the model reads while holding the note in
    // mind, so the secret ban and the "does not replace the reply" clause have
    // to live here too, not only in the injected checklist.
    expect(tool.description).toMatch(/密钥|Token/)
    expect(tool.description).toContain('不能替代回复')
    expect(tool.description).toContain('重构')
    expect(tool.description).toContain('没有实质工作就不要写')
    // The pitfall rule has to reach the tool too: this is the description the
    // model reads while actually writing, which is later than the injection.
    expect(tool.description).toContain('参数用错')
    expect(tool.description).toContain('不是第一次')
    // Density is part of the contract, not a style note: a day of verbose
    // entries is a file nobody re-reads, which defeats the log's only purpose.
    // The strongest lever is telling the model it may skip the body entirely.
    expect(tool.description).toContain('扫一眼')
    expect(tool.description).toContain('提交号')
    expect(tool.description).toContain('就不要写 body')
    expect(tool.description).toContain('空 body 是正常的')
    // Compression must never cost a negation: a dropped 不要 turns a warning
    // into an instruction, which is worse than an extra ten characters.
    expect(tool.description).toContain('否定和限定一个都不能删')
    expect(tool.description).toContain('不要为省字数生造')
    expect(tool.description).toContain('清楚优先')
  })

  it('carries the shared compression rules exactly once', async () => {
    const root = scratch()
    const tool = issue(root)
    // The rules live in one module and are rendered in this description alone.
    // The injected checklist and `memory_update` point here rather than copying
    // them, so any rule appearing twice inside this one paragraph would mean the
    // deduplication regressed. Only the prose rules are checked: a bare phrase
    // like "否定和限定" may legitimately recur in the surrounding sentences.
    for (const rule of DENSITY_RULES) {
      const first = tool.description.indexOf(rule)
      expect(first).toBeGreaterThanOrEqual(0)
      expect(tool.description.indexOf(rule, first + 1)).toBe(-1)
    }
  })

  it('leaves the injected checklist and memory_update pointing here, not restating', async () => {
    const root = scratch()
    const update = memoryUpdateTool({
      store: new HotStore({ projectRoot: root, userRoot: join(root, 'home') }),
      logger: { warn: vi.fn(), info: vi.fn() },
      projectRoot: root,
    })
    // The rules ride along with every step already, because the journal tool's
    // description is in the tool schema. Restating them in the other two prompts
    // spends the same tokens twice and lets the copies drift; the pointers are
    // what has to survive.
    const checklist = memorySectionText(new HotStore({ projectRoot: root, userRoot: join(root, 'home') }))
    for (const text of [checklist, update.description]) {
      expect(text).toContain('省字数规则')
      for (const rule of DENSITY_RULES) expect(text).not.toContain(rule)
    }
    // The budget is the exception: an over-limit batch is refused outright, so
    // the model has to see the numbers where it composes a memory entry.
    expect(update.description).toContain('2200')
    expect(update.description).toContain('4000')
  })

  it('cuts an oversized body and says so instead of storing it whole', async () => {
    const root = scratch()
    const value = await call(root, { action: 'write', title: '超长', body: 'x'.repeat(2000) })
    expect(value.ok).toBe(true)
    // Silently truncating would teach the model that 2000 characters is an
    // acceptable length, and the next entry would be just as long.
    expect(String(value.detail)).toContain('已截断')
    const stored = readFileSync(journalFilePath(root, new Date()), 'utf8')
    expect(stored.length).toBeLessThan(800)
  })

  it('does not complain about a body inside the cap', async () => {
    const root = scratch()
    const value = await call(root, { action: 'write', title: '正常', body: '一句话结论。' })
    expect(String(value.detail)).not.toContain('已截断')
  })

  it('accepts a title-only note, because most work needs no body', async () => {
    const root = scratch()
    const value = await call(root, { action: 'write', title: '把日志预算从 4000 提到 8000' })
    expect(value.ok).toBe(true)
    const stored = readFileSync(journalFilePath(root, new Date()), 'utf8')
    // A heading with an empty paragraph under it would waste the one line a
    // reader scans; the entry has to end at its title.
    expect(stored).toMatch(/## \d{2}:\d{2} 把日志预算从 4000 提到 8000\n$/)
  })

  it('rejects a body with no title, because nothing would be scannable', async () => {
    const root = scratch()
    const value = await call(root, { action: 'write', body: '只有正文没标题' })
    expect(value.ok).toBe(false)
    // The old generic "进展" heading made the scannable line carry no
    // information, which is the opposite of what the log is for.
    expect(String(value.detail)).toContain('title 不能为空')
  })

  it('appends the note to today\'s file and reports where it went', async () => {
    const root = scratch()
    const value = await call(root, { action: 'write', title: '修了窗口 bug', body: '按 turn/start 定位。' })
    expect(value.ok).toBe(true)
    const path = journalFilePath(root, new Date())
    expect(value.path).toBe(path)
    expect(readFileSync(path, 'utf8')).toContain('按 turn/start 定位。')
  })

  it('refuses an empty note instead of writing a blank entry', async () => {
    const root = scratch()
    const value = await call(root, { action: 'write', title: '  ', body: '   ' })
    expect(value.ok).toBe(false)
    expect(String(value.detail)).toContain('至少给一个')
  })
})

describe('memory_journal read', () => {
  it('says the project has no journal rather than reporting a failed search', async () => {
    const root = scratch()
    const value = await call(root, { action: 'read' })
    expect(value.ok).toBe(true)
    expect(value.days).toBe(0)
    expect(String(value.detail)).toContain('还没有工作日志')
  })

  it('returns the written day back to the model', async () => {
    const root = scratch()
    await call(root, { action: 'write', title: '第一节', body: '正文甲' })
    const value = await call(root, { action: 'read' })
    expect(value.days).toBe(1)
    expect(String(value.markdown)).toContain('正文甲')
  })

  it('distinguishes "no match" from "no journal at all"', async () => {
    const root = scratch()
    await call(root, { action: 'write', title: '第一节', body: '正文甲' })
    const value = await call(root, { action: 'read', contains: '从来没有提过' })
    expect(value.ok).toBe(true)
    expect(value.days).toBe(0)
    // The model must learn that the log exists and the filter missed, not that
    // the project has no history.
    expect(String(value.detail)).toContain('没有符合')
    expect(String(value.detail)).toContain('共 1 天')
  })

  it('says how many entries the keyword selected out of the day', async () => {
    const root = scratch()
    mkdirSync(journalDirFor(root), { recursive: true })
    writeFileSync(
      join(journalDirFor(root), '2026-11-20.md'),
      '# 2026-11-20\n\n## 09:00 甲\n\n无关的正文\n\n## 11:00 乙\n\n这里提到 readdirSync\n',
      'utf8',
    )
    const value = await call(root, { action: 'read', contains: 'readdirSync' })
    // Telling the model it saw 1 of 2 entries is what stops it assuming the day
    // held nothing else.
    expect(String(value.detail)).toContain('1/2 条')
    expect(String(value.markdown)).toContain('readdirSync')
    expect(String(value.markdown)).not.toContain('无关的正文')
  })
})

describe('memory_journal without a project', () => {
  it('refuses both directions instead of writing into the working directory', async () => {
    const tool = memoryJournalTool({
      store: new HotStore({ userRoot: scratch() }),
      logger: { warn: vi.fn(), info: vi.fn() },
    })
    const write = await tool.execute({ action: 'write', title: 't', body: 'b' } as never, {} as never)
    const read = await tool.execute({ action: 'read' } as never, {} as never)
    expect((write as { ok: boolean }).ok).toBe(false)
    expect((read as { ok: boolean }).ok).toBe(false)
  })
})

describe('cleanup', () => {
  it('removes every scratch directory after the suite', () => {
    cleanup()
    expect(CLEANUP).toEqual([])
  })
})
describe('memory_journal retire', () => {
  it('deletes the named past days and reports them', async () => {
    const root = scratch()
    writeDayFile(root, '2026-10-01')
    writeDayFile(root, '2026-10-02')
    writeDayFile(root, '2026-10-03')
    const value = await call(root, { action: 'retire', dates: ['2026-10-01', '2026-10-02'] })
    expect(value.ok).toBe(true)
    expect(value.days).toBe(2)
    expect(String(value.detail)).toContain('已删除 2 天')
    expect(await listJournalDates(root)).toEqual(['2026-10-03'])
  })

  it('refuses today, because that file is still being appended to', async () => {
    const root = scratch()
    await call(root, { action: 'write', title: '今天', body: '正在做的事' })
    const today = journalDate(new Date())
    const value = await call(root, { action: 'retire', dates: [today] })
    // Today is never a distillation target: its work may still be running, and
    // a distilled log is deleted, so deleting it here would lose the day.
    expect(value.ok).toBe(false)
    expect(String(value.detail)).toContain('没有删除任何日志')
    expect(await listJournalDates(root)).toEqual([today])
  })

  it('refuses the whole batch when one date is malformed', async () => {
    const root = scratch()
    writeDayFile(root, '2026-10-01')
    const value = await call(root, { action: 'retire', dates: ['2026-10-01', '../../MEMORY'] })
    // Partial success would read as success: the model would report the batch
    // as done while one file survived. Refusing wholesale is unambiguous.
    expect(value.ok).toBe(false)
    expect(await listJournalDates(root)).toEqual(['2026-10-01'])
  })

  it('says plainly that a day was already gone', async () => {
    const root = scratch()
    const value = await call(root, { action: 'retire', dates: ['2026-10-01'] })
    expect(value.ok).toBe(false)
    expect(String(value.detail)).toContain('都不在工作日志里')
  })

  it('requires at least one date', async () => {
    const root = scratch()
    const value = await call(root, { action: 'retire' })
    expect(value.ok).toBe(false)
    expect(String(value.detail)).toContain('至少给一个')
  })

  it('tells the model when retire is allowed, and that it is not free rein', async () => {
    const tool = issue(scratch())
    // Retirement is destructive and irreversible, so the description has to both
    // advertise it (the notice names it) and bound it to the named window.
    expect(tool.description).toContain('action=retire')
    expect(tool.description).toContain('注入的提醒点名了具体日期')
    expect(tool.description).toContain('不要自行决定删除还没提炼过的日志')
  })
})
