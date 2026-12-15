import { describe, expect, it, vi } from 'vitest'
import {
  MEMORY_SECTION_NAME,
  MEMORY_SOURCE_KIND,
  backlogNotice,
  createMemoryPlugin,
  memorySectionText,
  type MemoryPluginDeps,
} from '../../src/memory/plugin.ts'
import { HotStore } from '../../src/memory/hot-store.ts'
import { memoryJournalTool, memoryUpdateTool } from '../../src/memory/tools.ts'
import { DENSITY_RULES, ENTRY_RULES } from '../../src/memory/wording.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The plugin's whole job is to make hot memory visible without the model asking
 * for it. These tests drive the lifecycle hooks directly, so the guarantee
 * ("the first request already contains the memory") is checked where it is
 * actually decided, not through a model.
 */

const CLEANUP: string[] = []

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-plugin-'))
  CLEANUP.push(dir)
  return dir
}

function cleanup(): void {
  for (const path of CLEANUP.splice(0)) rmSync(path, { recursive: true, force: true })
}

interface Harness {
  readonly deps: MemoryPluginDeps
  readonly tools: Array<{ name: string }>
}

function harness(projectRoot: string, userRoot: string): Harness {
  const tools: Harness['tools'] = []
  return {
    tools,
    deps: {
      store: new HotStore({ projectRoot, userRoot }),
      registerTool: (tool: unknown) => {
        tools.push({ name: (tool as { name: string }).name })
        return () => {}
      },
      logger: { warn: vi.fn(), info: vi.fn() },
    },
  }
}

describe('hot memory prompt section', () => {
  it('still teaches the model how to record when nothing is stored yet', () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    // Automatic extraction is off, so this block is the only thing that tells
    // the model memory exists. A fresh install returning '' would leave memory
    // permanently empty: nothing is stored, and nothing says how to store.
    const text = memorySectionText(h.deps.store)
    expect(text).toContain('memory_update')
    expect(text).toContain('memory_journal')
    expect(text).toContain('还没有保存任何长期记忆')
  })

  it('forbids secrets in a free-text note, even on request', () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    // A journal is free text, so nothing but this line stands between a model
    // and a pasted token. WorkBuddy states the ban "even if the user asks", and
    // that clause is exactly the one a model will otherwise reason its way past.
    const text = memorySectionText(h.deps.store)
    expect(text).toMatch(/密钥|Token|口令/)
    expect(text).toContain('用户明确要求也不行')
  })

  it('says a log note supplements the reply rather than replacing it', () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    // Without this a model logs first, considers itself reported, and answers
    // with a summary of its own log.
    expect(memorySectionText(h.deps.store)).toContain('不能替代回复')
  })

  it('counts refactoring and new work as substantive, not only bug fixes', () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    const text = memorySectionText(h.deps.store)
    expect(text).toContain('重构')
    expect(text).toContain('新建或改造功能')
  })

  it('does not suppress facts merely because the code already states them', () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    // That rule belongs to extraction, where it stops duplicate facts. In a
    // journal it would drop the only thing a journal can hold: why the code
    // changed. Keeping it here would quietly reduce every entry to a changelog.
    expect(memorySectionText(h.deps.store)).not.toContain('从代码或配置文件直接读到')
  })

  it('logs an avoidable scripting mistake without logging noise', () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    // Two rules that look contradictory: "record the pitfalls" and "skip
    // incidental runtime details". They only coexist if the checklist draws the
    // line, so pin the line rather than the prose around it.
    const text = memorySectionText(h.deps.store)
    expect(text).toContain('参数用错')
    expect(text).toContain('网络抖动')
    expect(text).toContain('偶发的运行时细节')
  })

  it('promotes a repeated pitfall to memory instead of leaving it in the log', () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    // A journal entry is cheap and stays local to one day. Once the same slip
    // happens again, keeping it in the log means the next session reads a
    // different day's file, or none.
    const text = memorySectionText(h.deps.store)
    expect(text).toContain('不是第一次')
    expect(text).toContain('scope=brain')
  })

  it('carries the distillation rules once, in their own section', () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    // Composition advice belongs to the injection, not to a tool schema: the
    // schema is re-sent on every step, so a copy there would be paid for twice.
    const text = memorySectionText(h.deps.store)
    expect(text).toContain('【日志和记忆提炼规则】')
    for (const rule of [...DENSITY_RULES, ...ENTRY_RULES]) {
      const first = text.indexOf(rule)
      expect(first).toBeGreaterThanOrEqual(0)
      expect(text.indexOf(rule, first + 1)).toBe(-1)
    }
  })

  it('keeps the rules out of the tool schemas that ride every step', () => {
    // The other half of the same contract: nothing from `wording.ts` may leak
    // back into a description, which is how the rules drifted apart the first
    // time.
    const root = scratch()
    const toolDeps = {
      store: new HotStore({ projectRoot: root, userRoot: join(root, 'home') }),
      logger: { warn: vi.fn(), info: vi.fn() },
      projectRoot: root,
    }
    for (const description of [memoryJournalTool(toolDeps).description, memoryUpdateTool(toolDeps).description]) {
      for (const rule of [...DENSITY_RULES, ...ENTRY_RULES]) {
        expect(description).not.toContain(rule)
      }
    }
  })

  it('tells the model that section is required for user/project and not for brain', () => {
    // The write checklist rides every step, so the rule that breaks a call is
    // stated before the call is composed — not only in the parameter schema.
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    const text = memorySectionText(h.deps.store)
    expect(text).toContain('scope=user/project 的 memory_update 必填 section')
    expect(text).toContain('scope=brain 没有章节，不要传 section')
  })

  it('tells the model to search cold memory on a history question', () => {
    // The trigger rule has to live here rather than in a workspace prompt:
    // memory is meant to be one closed loop inside this plugin, and a rule the
    // plugin does not state is a rule a user has to restate in every project.
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    const text = memorySectionText(h.deps.store)
    expect(text).toContain('memory_recall')
    // The trigger is a general ownership rule (recall before touching
    // machine-bound problems), not a maintained phrase list.
    expect(text).toContain('本机相关')
    expect(text).toContain('先 recall')
  })

  it('forbids silently skipping recall when cold memory is unreachable', () => {
    // The dangerous failure is a model that decides "recall is probably empty"
    // and answers anyway, so the rule has to name the fallback explicitly.
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    const text = memorySectionText(h.deps.store)
    expect(text).toMatch(/不可用|不可达|报错/)
    expect(text).toContain('不要')
  })

  it('renders the user and project scopes in one bounded section', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('user', { operation: 'add', section: '用户偏好', text: '回复简洁' })
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '只改必要逻辑' })

    const text = memorySectionText(h.deps.store)
    expect(text).toContain('回复简洁')
    expect(text).toContain('只改必要逻辑')
    expect(text.indexOf('用户偏好')).toBeLessThan(text.indexOf('当前项目'))
  })

  it('renders the user scope under a heading that no longer promises machine facts', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('user', { operation: 'add', section: '用户偏好', text: '公司机路径用 D 盘' })
    const text = memorySectionText(h.deps.store)
    expect(text).toContain('公司机路径用 D 盘')
    expect(text).toContain('用户偏好与长期约定')
  })

  it('marks injected memory as background rather than current truth', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('user', { operation: 'add', section: '用户偏好', text: '回复简洁' })
    expect(memorySectionText(h.deps.store)).toMatch(/背景|当前代码|验证/)
  })

  it('never interpolates prompt variables inside a memory entry', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '模板写作 {{cwd}} 不要解析' })
    const text = memorySectionText(h.deps.store)
    expect(text).toContain('{{cwd}}')
  })
})

describe('agent lifecycle wiring', () => {
  it('injects hot memory as a step message rather than a prompt section', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '起始事实' })
    const plugin = createMemoryPlugin(h.deps)

    plugin.onAgentCreated('session-a', join(root, 'repo'))
    const injected = plugin.onPreStep('session-a', [])
    expect(injected).toBeDefined()
    expect(injected?.role).toBe('user')
    expect(injected?.source.kind).toBe(MEMORY_SOURCE_KIND)
    expect(injected?.source.form).toBe('snapshot')
    expect(injected?.source.sections[0]?.name).toBe(MEMORY_SECTION_NAME)
    expect(injected?.content[0]?.text).toContain('起始事实')
  })

  it('injects nothing on a later step while the memory is unchanged', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '起始事实' })
    const plugin = createMemoryPlugin(h.deps)
    plugin.onAgentCreated('session-a', join(root, 'repo'))

    const first = plugin.onPreStep('session-a', [])
    expect(first).toBeDefined()
    // The snapshot is still on the surface, so the same text must not be
    // appended again: every step would otherwise spend its tokens twice.
    const second = plugin.onPreStep(
      'session-a',
      [{ seq: 1, text: first?.content[0]?.text ?? '' }],
      new Set([1]),
    )
    expect(second).toBeUndefined()
  })

  it('does not re-send a merely changed snapshot while the old one is visible', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '起始事实' })
    const plugin = createMemoryPlugin(h.deps)
    plugin.onAgentCreated('session-a', join(root, 'repo'))

    const first = plugin.onPreStep('session-a', [], new Set([1]))
    expect(first).toBeDefined()
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '后来的事实' })
    // The conversation already carries the change: this step saw the write
    // happen. Re-sending the whole document would spend tokens telling the
    // model something it watched itself. The next copy is emitted when the
    // earlier one leaves the surface, not when the file moves.
    const second = plugin.onPreStep('session-a', [{ seq: 1, text: first?.content[0]?.text ?? '' }], new Set([1]))
    expect(second).toBeUndefined()
  })

  it('injects the current snapshot after compaction removed the earlier one', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '起始事实' })
    const plugin = createMemoryPlugin(h.deps)
    plugin.onAgentCreated('session-a', join(root, 'repo'))

    const first = plugin.onPreStep('session-a', [], new Set([1]))
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '后来的事实' })
    // Compaction shadowed seq 1; the model now sees only the summary, so the
    // current memory has to be restored in full.
    const second = plugin.onPreStep(
      'session-a',
      [{ seq: 1, text: first?.content[0]?.text ?? '' }],
      new Set([20, 21]),
    )
    expect(second?.content[0]?.text).toContain('后来的事实')
  })

  it('keeps the Agent alive when memory cannot be read', () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    const deps: MemoryPluginDeps = {
      ...h.deps,
      store: {
        ...h.deps.store,
        readAllSync: () => {
          throw new Error('disk gone')
        },
      } as unknown as HotStore,
    }
    const plugin = createMemoryPlugin(deps)
    plugin.onAgentCreated('session-a', join(root, 'repo'))
    expect(plugin.onPreStep('session-a', [])).toBeUndefined()
    expect(deps.logger.warn).toHaveBeenCalled()
  })

  it('injects nothing for an Agent that was disposed', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('user', { operation: 'add', section: '用户偏好', text: '回复简洁' })
    const plugin = createMemoryPlugin(h.deps)
    plugin.onAgentCreated('session-a', join(root, 'repo'))
    plugin.onAgentDisposed('session-a')
    expect(plugin.isTracked('session-a')).toBe(false)
    expect(plugin.onPreStep('session-a', [])).toBeUndefined()
  })

  it('injects nothing when the card\'s injection switch is off', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('user', { operation: 'add', section: '用户偏好', text: '回复简洁' })
    const plugin = createMemoryPlugin({ ...h.deps, inject: false })
    plugin.onAgentCreated('session-a', join(root, 'repo'))
    // The switch existed on the card but nothing read it: turning it off used
    // to inject anyway. A user who switches injection off wants no memory text.
    expect(plugin.onPreStep('session-a', [])).toBeUndefined()
  })

  it('registers the model-facing tools exactly once', () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    const plugin = createMemoryPlugin(h.deps)
    plugin.registerTools()
    // `session_search` is intentionally absent: its backend reaches this machine
    // with `openAt: 'never'` and the unicode61 tokenizer cannot match Chinese.
    // `memory_journal` answers the same question from a file this plugin writes.
    // See registerMemoryTools in src/memory/tools.ts before re-adding it.
    expect(h.tools.map(tool => tool.name).sort())
      .toEqual(['memory_journal', 'memory_recall', 'memory_update'])
  })
})

describe('journal backlog notice', () => {
  it('names the stale window and the tool call that fetches it', () => {
    const notice = backlogNotice({ days: 4, oldest: '2026-10-01', newest: '2026-11-30', totalChars: 900, stale: ['2026-10-01', '2026-10-31'] })
    // The window is computed by code, so the model must not be asked to work it
    // out: naming the exact dates and the exact call is what keeps this from
    // costing a discovery round trip on the one step it fires.
    expect(notice).toContain('2 天')
    expect(notice).toContain('2026-10-01 至 2026-10-31')
    expect(notice).toContain('action=read')
    expect(notice).toContain('since=2026-10-01')
    expect(notice).toContain('until=2026-10-31')
    expect(notice).toContain('action=retire')
  })

  it('keeps distillation ahead of the user\'s actual request', () => {
    const notice = backlogNotice({ days: 1, oldest: '2026-10-01', newest: '2026-10-01', totalChars: 10, stale: ['2026-10-01'] })
    // A backlog handled "later" is a backlog that silently rots, so the notice
    // has to place the work before the answer rather than beside it.
    expect(notice).toContain('动手之前')
  })

  it('says nothing when nothing is due', () => {
    expect(backlogNotice({ days: 3, oldest: '2026-11-20', newest: '2026-11-30', totalChars: 10, stale: [] }))
      .toBeUndefined()
  })

  it('rides the injected snapshot so it costs nothing on an ordinary step', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    mkdirSync(join(root, 'repo', '.dsh', 'memory', 'journal'), { recursive: true })
    writeFileSync(join(root, 'repo', '.dsh', 'memory', 'journal', '2020-01-01.md'), '# 2020-01-01\n\n老日志\n')
    const plugin = createMemoryPlugin({ ...h.deps, projectRoot: join(root, 'repo') })
    plugin.onAgentCreated('session-a', join(root, 'repo'))
    const first = plugin.onPreStep('session-a', [])
    expect(first?.content[0]?.text).toContain('待提炼的工作日志')
    // Second step, snapshot still visible: the notice must not be re-sent, or it
    // would nag on every single step until the model complied.
    const second = plugin.onPreStep('session-a', [{ seq: 1, text: first?.content[0]?.text ?? '' }], new Set([1]))
    expect(second).toBeUndefined()
  })

  it('leaves the snapshot untouched when no journal is stale', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    const plugin = createMemoryPlugin({ ...h.deps, projectRoot: join(root, 'repo') })
    plugin.onAgentCreated('session-a', join(root, 'repo'))
    expect(plugin.onPreStep('session-a', [])?.content[0]?.text).not.toContain('待提炼')
  })
})

describe('cleanup', () => {
  it('removes every scratch directory after the suite', () => {
    cleanup()
    expect(CLEANUP).toEqual([])
  })
})
