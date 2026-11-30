import { describe, expect, it, vi } from 'vitest'
import {
  MEMORY_SECTION_NAME,
  createMemoryPlugin,
  memorySectionText,
  type MemoryPluginDeps,
} from '../../src/memory/plugin.ts'
import { HotStore } from '../../src/memory/hot-store.ts'
import { mkdtempSync, rmSync } from 'node:fs'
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
  readonly sectionCalls: Array<{ name: string; order: number; text: string; interpolate?: boolean }>
  readonly tools: Array<{ name: string }>
}

function harness(projectRoot: string, userRoot: string): Harness {
  const sectionCalls: Harness['sectionCalls'] = []
  const tools: Harness['tools'] = []
  return {
    sectionCalls,
    tools,
    deps: {
      store: new HotStore({ projectRoot, userRoot, machine: '公司机' }),
      section: (input) => {
        sectionCalls.push(input)
        return () => {}
      },
      registerTool: (tool: unknown) => {
        tools.push({ name: (tool as { name: string }).name })
        return () => {}
      },
      logger: { warn: vi.fn(), info: vi.fn() },
    },
  }
}

describe('hot memory prompt section', () => {
  it('registers nothing visible when every scope is empty', () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    expect(memorySectionText(h.deps.store)).toBe('')
  })

  it('renders user, machine, and project scopes in one bounded section', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('user', { operation: 'add', section: '用户偏好', text: '回复简洁' })
    await h.deps.store.update('machine', { operation: 'add', section: '本机环境', text: '公司机路径用 D 盘' })
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '只改必要逻辑' })

    const text = memorySectionText(h.deps.store)
    expect(text).toContain('回复简洁')
    expect(text).toContain('公司机路径用 D 盘')
    expect(text).toContain('只改必要逻辑')
    expect(text.indexOf('用户偏好')).toBeLessThan(text.indexOf('当前项目'))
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
  it('registers the section once per Agent and freezes it for that Agent', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '起始事实' })
    const plugin = createMemoryPlugin(h.deps)

    plugin.onAgentCreated('session-a', join(root, 'repo'))
    expect(h.sectionCalls).toHaveLength(1)
    expect(h.sectionCalls[0]?.name).toBe(MEMORY_SECTION_NAME)
    expect(h.sectionCalls[0]?.interpolate).toBe(false)
    expect(h.sectionCalls[0]?.text).toContain('起始事实')

    // A later write must not rewrite the frozen snapshot of a live Agent.
    await h.deps.store.update('project', { operation: 'add', section: '项目约定', text: '后来的事实' })
    plugin.onAgentCreated('session-b', join(root, 'repo'))
    expect(h.sectionCalls).toHaveLength(2)
    expect(h.sectionCalls[0]?.text).not.toContain('后来的事实')
    expect(h.sectionCalls[1]?.text).toContain('后来的事实')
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
    expect(() => plugin.onAgentCreated('session-a', join(root, 'repo'))).not.toThrow()
    expect(h.sectionCalls).toHaveLength(0)
    expect(deps.logger.warn).toHaveBeenCalled()
  })

  it('stops injecting for an Agent that was disposed', async () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    await h.deps.store.update('user', { operation: 'add', section: '用户偏好', text: '回复简洁' })
    const plugin = createMemoryPlugin(h.deps)
    plugin.onAgentCreated('session-a', join(root, 'repo'))
    plugin.onAgentDisposed('session-a')
    expect(plugin.isTracked('session-a')).toBe(false)
  })

  it('registers the three memory tools exactly once', () => {
    const root = scratch()
    const h = harness(join(root, 'repo'), join(root, 'home'))
    const plugin = createMemoryPlugin(h.deps)
    plugin.registerTools()
    expect(h.tools.map(tool => tool.name).sort()).toEqual(['memory_recall', 'memory_update', 'session_search'])
  })
})

describe('cleanup', () => {
  it('removes every scratch directory after the suite', () => {
    cleanup()
    expect(CLEANUP).toEqual([])
  })
})
