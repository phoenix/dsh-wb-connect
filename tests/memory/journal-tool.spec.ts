import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memoryJournalTool, memoryUpdateTool, type BrainInvalidateOutcome, type BrainMemoryPort } from '../../src/memory/tools.ts'
import { journalDate, journalDirFor, journalFilePath, listJournalDates } from '../../src/memory/journal.ts'
import { HotStore } from '../../src/memory/hot-store.ts'
import { DENSITY_RULES, ENTRY_RULES } from '../../src/memory/wording.ts'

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
  it('describes mechanism, not composition advice', async () => {
    const root = scratch()
    const tool = issue(root)
    // Tool descriptions are the schema the model reads every step. Composition
    // advice lives in the injected 【日志和记忆提炼规则】 section instead, so the
    // same paragraph is not paid for twice. What belongs here is what the model
    // cannot act without: the actions, the truncation failure mode, and where
    // the writing standard went.
    expect(tool.description).toContain('action=write')
    expect(tool.description).toContain('action=read')
    expect(tool.description).toContain('action=retire')
    expect(tool.description).toContain('截断')
    expect(tool.description).toContain('【日志和记忆提炼规则】')
    // The density rules themselves must not appear here.
    for (const rule of DENSITY_RULES) expect(tool.description).not.toContain(rule)
    expect(tool.description).not.toContain('空正文正常')
  })

  it('states the memory budget where the model composes an entry', async () => {
    const root = scratch()
    const update = memoryUpdateTool({
      store: new HotStore({ projectRoot: root, userRoot: join(root, 'home') }),
      logger: { warn: vi.fn(), info: vi.fn() },
      projectRoot: root,
    })
    // A refusal the model only meets after composing is a wasted round trip, so
    // the numbers stay in the description. That is a failure mode, not style —
    // the composition rules themselves are injected separately.
    expect(update.description).toContain('2200')
    expect(update.description).toContain('4000')
    expect(update.description).toContain('整批写入被拒')
    // A pointer, not a second copy.
    expect(update.description).toContain('【日志和记忆提炼规则】')
    for (const rule of [...DENSITY_RULES, ...ENTRY_RULES]) {
      expect(update.description).not.toContain(rule)
    }
  })

  it('says when the machine field applies, matching where tags are written', async () => {
    const root = scratch()
    const update = memoryUpdateTool({
      store: new HotStore({ projectRoot: root, userRoot: join(root, 'home') }),
      logger: { warn: vi.fn(), info: vi.fn() },
      projectRoot: root,
    })
    // Only a brain write reaches the knowledge base, and only there does a
    // `machine:` tag exist — `user` and `project` are local files whose location
    // already says which machine they live on. Telling the model otherwise sends
    // it looking for a tag that is never written.
    expect(update.description).toContain('machine')
    expect(update.description).toContain('只对某台机器成立')
    expect(update.description).toContain('scope=brain')
    expect(update.description).toContain('每会话都会注入')
    // The parameter hint must draw the same line as the description above.
    const machineSchema = (update.parameters as { properties: Record<string, { description?: string }> })
      .properties.machine
    expect(String(machineSchema?.description)).toContain('scope=brain')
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

describe('memory_update scope=brain invalidate', () => {
  function brainStub(outcome: BrainInvalidateOutcome) {
    const invalidate = vi.fn(async () => outcome)
    const patch = vi.fn(async () => ({ status: 'patched' as const, detail: '已改写' }))
    const retain = vi.fn(async () => ({ accepted: true, detail: 'queued' }))
    const brain: BrainMemoryPort = {
      recall: vi.fn(async () => []),
      retain,
      patch,
      invalidate,
    }
    return { brain, invalidate, patch, retain }
  }

  function updateTool(brain: BrainMemoryPort) {
    const root = scratch()
    return memoryUpdateTool({
      store: new HotStore({ projectRoot: root, userRoot: join(root, 'home') }),
      logger: { warn: vi.fn(), info: vi.fn() },
      brain,
    })
  }

  it('rejects brain invalidate without match or id, before calling the bank', async () => {
    const { brain, invalidate } = brainStub({ status: 'invalidated', detail: 'x' })
    const update = updateTool(brain)
    const value = await update.execute(
      { operation: 'invalidate', scope: 'brain', section: '排障结论' } as never, {} as never,
    ) as Record<string, unknown>
    expect(value.status).toBe('rejected')
    expect(String(value.detail)).toContain('需要 match')
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('forwards match and id to the brain port and reports the invalidated id', async () => {
    const { brain, invalidate } = brainStub({ status: 'invalidated', id: 'world-1', detail: '已在知识库中作废' })
    const update = updateTool(brain)
    const value = await update.execute(
      { operation: 'invalidate', scope: 'brain', section: '排障结论', match: '甲', id: 'world-1' } as never, {} as never,
    ) as Record<string, unknown>
    expect(value.status).toBe('written')
    expect(value.id).toBe('world-1')
    expect(String(value.detail)).toContain('已在知识库中作废')
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ match: '甲', id: 'world-1' }))
  })

  it('surfaces an ambiguous outcome as a rejection with the candidate detail', async () => {
    const detail = '「甲」命中 2 条，请指定 id 再试：\n1. [a-1] 甲条目：规则一'
    const { brain } = brainStub({ status: 'ambiguous', candidates: [{ id: 'a-1', text: '甲条目：规则一' }], detail })
    const update = updateTool(brain)
    const value = await update.execute(
      { operation: 'invalidate', scope: 'brain', section: '排障结论', match: '甲' } as never, {} as never,
    ) as Record<string, unknown>
    expect(value.status).toBe('rejected')
    expect(String(value.detail)).toContain('请指定 id')
    expect(String(value.detail)).toContain('a-1')
  })

  it('advertises the brain invalidate contract in the description', async () => {
    const { brain } = brainStub({ status: 'invalidated', detail: 'x' })
    const update = updateTool(brain)
    expect(update.description).toContain('scope=brain')
    expect(update.description).toContain('id 优先')
    expect(update.description).toContain('多命中')
  })

  it('does not require section for a brain call (it has no meaning there)', async () => {
    const { brain, patch } = brainStub({ status: 'invalidated', detail: 'x' })
    const update = updateTool(brain)
    const value = await update.execute(
      { operation: 'patch', scope: 'brain', match: '甲', text: '乙' } as never, {} as never,
    ) as Record<string, unknown>
    expect(value.status).toBe('written')
    expect(patch).toHaveBeenCalledWith(expect.objectContaining({ match: '甲', text: '乙' }))
    // The schema must not list section as required: a brain call without it
    // must not be stopped by the argument validator.
    const required = (update.parameters as { required?: string[] }).required ?? []
    expect(required).not.toContain('section')
  })

  it('rejects a hot write with no section instead of guessing one', async () => {
    const root = scratch()
    const update = memoryUpdateTool({
      store: new HotStore({ projectRoot: root, userRoot: join(root, 'home') }),
      logger: { warn: vi.fn(), info: vi.fn() },
      projectRoot: root,
    })
    await expect(update.execute(
      { operation: 'add', scope: 'project', text: '只改必要逻辑' } as never, {} as never,
    )).rejects.toThrow(/section/)
  })

  it('names the existing sections when section is missing, so the retry needs no guess', async () => {
    const root = scratch()
    const store = new HotStore({ projectRoot: root, userRoot: join(root, 'home') })
    await store.update('project', { operation: 'add', section: '项目约定', text: '只改必要逻辑' })
    const update = memoryUpdateTool({
      store,
      logger: { warn: vi.fn(), info: vi.fn() },
      projectRoot: root,
    })
    await expect(update.execute(
      { operation: 'add', scope: 'project', text: '新约定' } as never, {} as never,
    )).rejects.toThrow(/现有章节：项目约定/)
  })

  it('says in the description when section is required and when it is not', async () => {
    const root = scratch()
    const update = memoryUpdateTool({
      store: new HotStore({ projectRoot: root, userRoot: join(root, 'home') }),
      logger: { warn: vi.fn(), info: vi.fn() },
      projectRoot: root,
    })
    // The model reads the schema before it composes the call; a rule that only
    // surfaces as a validation error costs a round trip every time.
    expect(update.description).toContain('section')
    expect(update.description).toContain('scope=user/project 时必填')
    expect(update.description).toContain('scope=brain 没有章节概念')
    const sectionSchema = (update.parameters as { properties: Record<string, { description?: string }> })
      .properties.section
    expect(String(sectionSchema?.description)).toContain('scope=user/project 必填')
  })

  it('routes brain patch through the brain patch port, not retain', async () => {
    const { brain, patch, retain } = brainStub({ status: 'invalidated', detail: 'x' })
    const update = updateTool(brain)
    const value = await update.execute(
      { operation: 'patch', scope: 'brain', match: '甲', text: '乙' } as never, {} as never,
    ) as Record<string, unknown>
    expect(value.status).toBe('written')
    expect(patch).toHaveBeenCalledWith({ match: '甲', text: '乙' })
    expect(retain).not.toHaveBeenCalled()
  })

  it('rejects a brain patch without text or without a match position', async () => {
    const { brain, patch } = brainStub({ status: 'invalidated', detail: 'x' })
    const update = updateTool(brain)
    const noText = await update.execute(
      { operation: 'patch', scope: 'brain', match: '甲' } as never, {} as never,
    ) as Record<string, unknown>
    expect(noText.status).toBe('rejected')
    const noMatch = await update.execute(
      { operation: 'patch', scope: 'brain', text: '乙' } as never, {} as never,
    ) as Record<string, unknown>
    expect(noMatch.status).toBe('rejected')
    expect(patch).not.toHaveBeenCalled()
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
