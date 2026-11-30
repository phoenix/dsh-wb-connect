import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isGitIgnored, resolveProjectRoot } from '../../src/memory/project-identity.ts'

/**
 * Project memory lives inside the project, which makes the project-root
 * decision load-bearing: running from a subdirectory must not create a second
 * memory file, and a linked worktree must not drift away from its main repo.
 */

const CLEANUP: string[] = []

/**
 * Per-test budget for this file.
 *
 * Every case here shells out to real `git` several times (`init`, `config`,
 * `add`, `commit`, `worktree add`), and the whole suite runs its files in
 * parallel. Vitest's 5000ms default is what a *quiet* machine needs — under a
 * full parallel run the same cases measured 5.9s and 6.2s and failed on
 * latency alone, while passing consistently when this file ran alone. The
 * budget is raised here rather than globally so a genuine slowdown elsewhere
 * still trips the project default instead of hiding behind a looser one.
 */
const GIT_CASE_TIMEOUT_MS = 30_000

afterEach(() => {
  for (const path of CLEANUP.splice(0)) rmSync(path, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-identity-'))
  CLEANUP.push(dir)
  return dir
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function repo(): string {
  const dir = scratch()
  git(dir, 'init', '--initial-branch=main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  writeFileSync(join(dir, 'README.md'), '# test\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'init')
  return dir
}

describe('project root resolution', () => {
  it('returns the repository root when started from a subdirectory', () => {
    const root = repo()
    const nested = join(root, 'src', 'deep')
    mkdirSync(nested, { recursive: true })
    expect(resolveProjectRoot(nested)).toBe(root)
  }, GIT_CASE_TIMEOUT_MS)

  it('returns the same root for a linked worktree as for the main checkout', () => {
    const root = repo()
    const worktree = join(scratch(), 'wt')
    git(root, 'worktree', 'add', worktree, '-b', 'side')
    expect(resolveProjectRoot(worktree)).toBe(root)
  }, GIT_CASE_TIMEOUT_MS)

  it('falls back to the normalized directory outside git', () => {
    const dir = scratch()
    expect(resolveProjectRoot(dir)).toBe(dir)
    expect(resolveProjectRoot(join(dir, '.'))).toBe(dir)
  }, GIT_CASE_TIMEOUT_MS)

  it('does not treat the ".dsh" directory as its own project root', () => {
    const root = repo()
    const memoryDir = join(root, '.dsh', 'memory')
    mkdirSync(memoryDir, { recursive: true })
    expect(resolveProjectRoot(memoryDir)).toBe(root)
  }, GIT_CASE_TIMEOUT_MS)
})

describe('git ignore detection', () => {
  it('reports an untracked memory directory as not ignored', () => {
    const root = repo()
    mkdirSync(join(root, '.dsh', 'memory'), { recursive: true })
    expect(isGitIgnored(join(root, '.dsh', 'memory', 'MEMORY.md'), root)).toBe(false)
  }, GIT_CASE_TIMEOUT_MS)

  it('detects a directory ignored through .gitignore', () => {
    const root = repo()
    writeFileSync(join(root, '.gitignore'), '.dsh/\n')
    expect(isGitIgnored(join(root, '.dsh', 'memory', 'MEMORY.md'), root)).toBe(true)
  }, GIT_CASE_TIMEOUT_MS)

  it('detects a path ignored through .git/info/exclude', () => {
    const root = repo()
    mkdirSync(join(root, '.git', 'info'), { recursive: true })
    writeFileSync(join(root, '.git', 'info', 'exclude'), '.dsh/memory/\n')
    expect(isGitIgnored(join(root, '.dsh', 'memory', 'MEMORY.md'), root)).toBe(true)
  }, GIT_CASE_TIMEOUT_MS)

  it('reports a non-git directory as not ignored', () => {
    const dir = scratch()
    expect(isGitIgnored(join(dir, '.dsh', 'memory', 'MEMORY.md'), dir)).toBe(false)
  }, GIT_CASE_TIMEOUT_MS)
})
