/**
 * Locating the project a session belongs to, and telling the user when the
 * project's memory directory is not excluded from version control.
 *
 * Project memory lives inside the project, so this module carries the cost of
 * that choice: a subdirectory must resolve upward to one root, a linked
 * worktree must agree with its main checkout, and the result must never be the
 * `.dsh` directory itself.
 *
 * @module memory/project-identity
 */

import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** Directory under the project root holding its memory. */
export const PROJECT_MEMORY_DIR = join('.dsh', 'memory')

/** Git invocation shared by every probe here. */
function git(cwd: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim()
  } catch {
    return undefined
  }
}

/**
 * Normalize a path for comparison without requiring it to exist.
 * @param path - input path.
 * @returns an absolute, symlink-resolved path when possible.
 */
function canonical(path: string): string {
  const absolute = isAbsolute(path) ? path : resolve(path)
  try {
    return realpathSync.native(absolute)
  } catch {
    return absolute
  }
}

/**
 * Resolve the root that owns project memory for a working directory.
 *
 * Inside a Git repository this is the main working tree, so a subdirectory and
 * a linked worktree both resolve to one project. Outside Git it is the
 * directory itself.
 * @param cwd - the session's working directory.
 * @returns the canonical project root.
 */
export function resolveProjectRoot(cwd: string): string {
  const start = canonical(cwd)
  const commonDir = git(start, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (commonDir !== undefined && commonDir !== '') {
    // `--git-common-dir` names the main repository's git directory, so its
    // parent is the main working tree — shared by linked worktrees. A bare
    // repository has no working tree; fall back to the caller's directory.
    const candidate = dirname(canonical(commonDir))
    if (existsSync(candidate) && isInsideGitWorkTree(candidate)) return candidate
  }
  return start
}

/**
 * Ask Git whether a path is excluded from version control.
 *
 * Uses the caller's own Git configuration, so `.gitignore`, `.git/info/exclude`,
 * and a global excludes file all count.
 * @param path - the path to test; need not exist.
 * @param cwd - a directory inside the repository.
 * @returns true when Git would ignore the path, false otherwise.
 */
export function isGitIgnored(path: string, cwd: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '--quiet', '--no-index', path], {
      cwd,
      stdio: ['ignore', 'ignore', 'ignore'],
      windowsHide: true,
    })
    return true
  } catch {
    return false
  }
}

/**
 * Whether the directory is inside a Git working tree at all.
 * @param cwd - directory to test.
 * @returns true inside a work tree.
 */
export function isInsideGitWorkTree(cwd: string): boolean {
  return git(cwd, ['rev-parse', '--is-inside-work-tree']) === 'true'
}

/**
 * Compose the actionable hint shown when project memory is untracked.
 * @param memoryDir - absolute memory directory.
 * @returns one line the user can act on.
 */
export function ignoreHint(memoryDir: string): string {
  return `项目记忆目录未被 Git 忽略：${memoryDir}\n建议加入 .gitignore 或 .git/info/exclude：.dsh/memory/`
}
