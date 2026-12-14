import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HotStore,
  classifySection,
  memoryFilePathFor,
  readMachineName,
} from '../../src/memory/hot-store.ts'

/**
 * The hot store owns three promises that outlive any single run: the file is
 * always complete, a user-owned entry is never lost to cleanup, and a project
 * fact never leaks into another project. Everything else here supports those.
 *
 * The machine scope is gone by design: a file already lives on one machine, so
 * a per-machine store only reproduced facts once per host.
 */

const CLEANUP: string[] = []

afterEach(() => {
  for (const path of CLEANUP.splice(0)) rmSync(path, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-'))
  CLEANUP.push(dir)
  return dir
}

describe('section ownership', () => {
  it('treats the user-facing section names as explicit', () => {
    expect(classifySection('用户偏好')).toBe('explicit')
    expect(classifySection('项目约定')).toBe('explicit')
  })

  it('treats the auto section as agent-owned', () => {
    expect(classifySection('自动整理')).toBe('agent')
  })

  it('defaults an unknown section to explicit so nothing is silently rewritten', () => {
    expect(classifySection('我自己加的')).toBe('explicit')
  })
})

describe('hot store layout', () => {
  it('keeps project memory inside the project and user memory in the harness home', () => {
    const root = scratch()
    const project = join(root, 'repo')
    const home = join(root, 'home')
    expect(memoryFilePathFor({ scope: 'project', projectRoot: project, userRoot: home }))
      .toBe(join(project, '.dsh', 'memory', 'MEMORY.md'))
    expect(memoryFilePathFor({ scope: 'user', projectRoot: project, userRoot: home }))
      .toBe(join(home, 'MEMORY.md'))
  })

  it('writes a machine fact into the single user file instead of a per-machine tree', async () => {
    const home = scratch()
    const store = new HotStore({ userRoot: home })
    await store.update('user', { operation: 'add', section: '本机环境', text: '公司机路径用 D 盘' })
    expect(readdirSync(home)).toEqual(['MEMORY.md'])
    expect(readFileSync(join(home, 'MEMORY.md'), 'utf8')).toContain('公司机路径用 D 盘')
  })

  it('reads an absent file as an empty document', () => {
    const store = new HotStore({ projectRoot: join(scratch(), 'repo'), userRoot: scratch() })
    expect(store.readSync('project').markdown).toBe('')
    expect(store.readSync('project').document.sections).toEqual([])
  })

  it('writes UTF-8 without a BOM and reads it back', async () => {
    const project = join(scratch(), 'repo')
    const store = new HotStore({ projectRoot: project, userRoot: scratch() })
    await store.update('project', { operation: 'add', section: '项目约定', text: '只改必要逻辑' })
    const raw = readFileSync(join(project, '.dsh', 'memory', 'MEMORY.md'))
    expect(raw[0]).not.toBe(0xef)
    expect(raw.toString('utf8')).toContain('只改必要逻辑')
    expect(store.readSync('project').document.sections[0]?.title).toBe('项目约定')
  })

  it('refuses to overwrite a file it cannot decode', async () => {
    const project = join(scratch(), 'repo')
    const dir = join(project, '.dsh', 'memory')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'MEMORY.md'), Buffer.from([0xff, 0xfe, 0x00]))
    const store = new HotStore({ projectRoot: project, userRoot: scratch() })
    await expect(store.update('project', { operation: 'add', section: '项目约定', text: 'x' }))
      .rejects.toThrow(/decode|utf-?8/i)
  })

  it('serializes concurrent updates instead of losing one', async () => {
    const project = join(scratch(), 'repo')
    const store = new HotStore({ projectRoot: project, userRoot: scratch() })
    await Promise.all([
      store.update('project', { operation: 'add', section: '项目约定', text: 'a' }),
      store.update('project', { operation: 'add', section: '项目约定', text: 'b' }),
      store.update('project', { operation: 'add', section: '项目约定', text: 'c' }),
    ])
    expect(store.readSync('project').document.sections[0]?.entries).toHaveLength(3)
  })
})

describe('capacity', () => {
  it('rejects growth beyond the configured limit', async () => {
    const project = join(scratch(), 'repo')
    const store = new HotStore({ projectRoot: project, userRoot: scratch(), projectCharLimit: 30 })
    await store.update('project', { operation: 'add', section: '项目约定', text: 'x'.repeat(10) })
    await expect(store.update('project', { operation: 'add', section: '项目约定', text: 'y'.repeat(30) }))
      .rejects.toThrow(/limit/i)
  })

  it('warns when a write lands within 20% of the limit', async () => {
    const project = join(scratch(), 'repo')
    const store = new HotStore({ projectRoot: project, userRoot: scratch(), projectCharLimit: 100 })
    const result = await store.update('project', {
      operation: 'add', section: '项目约定', text: 'x'.repeat(70),
    })
    // 70 + heading overhead crosses 80% of 100, but stays under the limit.
    expect(result.length).toBeLessThanOrEqual(100)
    expect(result.nearLimit).toContain('接近上限')
  })

  it('accepts an atomic batch that shrinks before it grows', async () => {
    const project = join(scratch(), 'repo')
    const store = new HotStore({ projectRoot: project, userRoot: scratch(), projectCharLimit: 60 })
    await store.update('project', { operation: 'add', section: '项目约定', text: 'z'.repeat(30) })
    // Growing alone would exceed 60; the batch is validated on its final state.
    await expect(store.update('project', { operation: 'add', section: '项目约定', text: 'w'.repeat(20) }))
      .rejects.toThrow(/limit/i)
    await store.update('project', [
      { operation: 'patch', section: '项目约定', match: 'z'.repeat(30), text: 'z'.repeat(10) },
      { operation: 'add', section: '项目约定', text: 'w'.repeat(20) },
    ])
    expect(store.readSync('project').document.sections[0]?.entries).toHaveLength(2)
  })
})

describe('machine identity', () => {
  it('reads an explicit machine name from the environment', () => {
    expect(readMachineName({ DSH_MACHINE_NAME: '公司机' }, 'DESKTOP-1')).toBe('公司机')
  })

  it('falls back to the host name so an unconfigured install still separates machines', () => {
    expect(readMachineName({}, 'DESKTOP-1')).toBe('DESKTOP-1')
  })
})
