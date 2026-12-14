/**
 * The hot store: bounded Markdown files read on Agent creation and written
 * through one serialized path. Scope lives in the file location, so a user
 * preference carries no project or source-session fields and a
 * project fact cannot be read from another project.
 *
 * There is deliberately no machine scope. A memory file already lives on one
 * machine, so a per-machine store duplicated the same fact once per host while
 * inviting every fact whose owner was unclear — third-party API limits, harness
 * behaviour — into a scope that claimed to be about hardware. Machine-specific
 * facts are written to the user scope with the machine named in the text, which
 * is what the global AGENTS.md rule already requires.
 *
 * @module memory/hot-store
 */

import { readFileSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import {
  EMPTY_MEMORY_DOCUMENT,
  appendEntry,
  parseMemoryDocument,
  patchEntry,
  removeEntry,
  renderMemoryDocument,
  renderedLength,
  type MemoryDocument,
} from './document.ts'
import { PROJECT_MEMORY_DIR, ignoreHint, isGitIgnored, isInsideGitWorkTree } from './project-identity.ts'

export { classifySection, type SectionOwnership } from './document.ts'

/** Default user budget in characters. */
export const DEFAULT_USER_CHAR_LIMIT = 2200

/**
 * Default project budget in characters.
 *
 * Larger than the user budget because a project's conventions (build artifacts
 * that must be committed, known-flaky tests, install paths) are specific and
 * numerous in a way cross-project preferences are not.
 */
export const DEFAULT_PROJECT_CHAR_LIMIT = 4000

/** Which memory file an operation addresses. */
export type MemoryScope = 'user' | 'project'

/** One hot-store operation, applied in order inside a single atomic batch. */
export type MemoryOperation =
  | { readonly operation: 'add'; readonly section: string; readonly text: string }
  | { readonly operation: 'patch'; readonly section: string; readonly match: string; readonly text: string }
  | { readonly operation: 'invalidate'; readonly section: string; readonly match: string }

/** Result of a committed batch. */
export interface MemoryWriteResult {
  readonly scope: MemoryScope
  readonly path: string
  /** Rendered length after the write. */
  readonly length: number
  /** Configured limit for this scope. */
  readonly limit: number
  /** Set when the file is inside Git and not excluded; the caller should relay it. */
  readonly warning?: string
  /**
   * Set when the write lands within 20% of the limit, so the caller can free
   * space on the next write instead of hitting the hard rejection blind.
   */
  readonly nearLimit?: string
}

/** A file read back from disk. */
export interface MemorySnapshot {
  readonly scope: MemoryScope
  readonly path: string
  readonly markdown: string
  readonly document: MemoryDocument
}

/** Where one scoped file lives. */
export interface MemoryLocation {
  readonly scope: MemoryScope
  readonly projectRoot?: string
  readonly userRoot?: string
}

/** Options for {@link HotStore}. */
export interface HotStoreOptions {
  readonly projectRoot?: string
  readonly userRoot: string
  readonly userCharLimit?: number
  readonly projectCharLimit?: number
}

/**
 * Read the machine's display name.
 *
 * An explicit `DSH_MACHINE_NAME` wins so a user can name the machine the way
 * the global AGENTS.md rule requires; otherwise the host name keeps two
 * machines' facts apart without any configuration.
 *
 * This name is no longer a storage scope: it tags cold-memory facts and is
 * available to the extractor, so a fact that really is machine-bound can still
 * say which machine it means.
 * @param env - environment to read.
 * @param fallback - host name to use when the variable is absent.
 * @returns the machine name.
 */
export function readMachineName(env: NodeJS.ProcessEnv, fallback: string): string {
  const configured = env.DSH_MACHINE_NAME?.trim()
  if (configured !== undefined && configured !== '') return configured
  return fallback.trim()
}

/**
 * Compose the absolute path of one scoped memory file.
 * @param location - scope plus the roots that apply.
 * @returns the file path.
 * @throws when a project scope lacks its required root.
 */
export function memoryFilePathFor(location: MemoryLocation): string {
  if (location.scope === 'project') {
    if (location.projectRoot === undefined) throw new Error('project scope requires a project root')
    return join(location.projectRoot, PROJECT_MEMORY_DIR, 'MEMORY.md')
  }
  if (location.userRoot === undefined) throw new Error(`${location.scope} scope requires a user memory root`)
  // `userRoot` is the memory root itself: <memory-root>/MEMORY.md.
  return join(location.userRoot, 'MEMORY.md')
}

/**
 * Whether a decoded buffer starts with a UTF-8 BOM.
 * @param buffer - file contents.
 * @returns true when a BOM is present.
 */
function hasBom(buffer: Buffer): boolean {
  return buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
}

/**
 * Decode a hot memory file, refusing anything that is not valid UTF-8.
 *
 * A decode failure must never be treated as an empty file: writing then would
 * destroy the user's notes.
 * @param buffer - raw bytes.
 * @param path - path used in the error message.
 * @returns decoded text without a BOM.
 * @throws when the bytes are not valid UTF-8.
 */
function decode(buffer: Buffer, path: string): string {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    throw new Error(`cannot decode ${path} as UTF-8; refusing to overwrite it`)
  }
  return hasBom(buffer) ? text.replace(/^\uFEFF/, '') : text
}

/**
 * Parse decoded text into a snapshot.
 * @param scope - the scope being read.
 * @param path - file path.
 * @param markdown - decoded content.
 * @returns the snapshot.
 */
function snapshotOf(scope: MemoryScope, path: string, markdown: string): MemorySnapshot {
  return { scope, path, markdown, document: parseMemoryDocument(markdown) }
}

/**
 * The hot memory store.
 *
 * All writes for one file run through a process-local queue and a cross-process
 * lock, and each write re-reads the file first, so a concurrent writer's entry
 * is never replaced by stale state.
 */
export class HotStore {
  readonly #userRoot: string
  readonly #projectRoot: string | undefined
  readonly #userCharLimit: number
  readonly #projectCharLimit: number
  readonly #queues = new Map<string, Promise<unknown>>()

  constructor(options: HotStoreOptions) {
    this.#userRoot = options.userRoot
    this.#projectRoot = options.projectRoot
    this.#userCharLimit = options.userCharLimit ?? DEFAULT_USER_CHAR_LIMIT
    this.#projectCharLimit = options.projectCharLimit ?? DEFAULT_PROJECT_CHAR_LIMIT
  }

  /** The project root in effect, when project memory is available. */
  get projectRoot(): string | undefined {
    return this.#projectRoot
  }

  /**
   * Absolute path of one scoped file.
   * @param scope - target scope.
   * @returns the path.
   */
  pathFor(scope: MemoryScope): string {
    return memoryFilePathFor({
      scope,
      ...(this.#projectRoot === undefined ? {} : { projectRoot: this.#projectRoot }),
      userRoot: this.#userRoot,
    })
  }

  /**
   * Character budget for one scope.
   * @param scope - target scope.
   * @returns the configured limit.
   */
  limitFor(scope: MemoryScope): number {
    return scope === 'project' ? this.#projectCharLimit : this.#userCharLimit
  }

  /**
   * Read one scoped file, treating an absent file as empty.
   * @param scope - target scope.
   * @returns the snapshot.
   */
  readSync(scope: MemoryScope): MemorySnapshot {
    const path = this.pathFor(scope)
    try {
      return snapshotOf(scope, path, decode(readFileSync(path), path))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return snapshotOf(scope, path, '')
      }
      throw error
    }
  }

  /**
   * Read one scoped file asynchronously.
   * @param scope - target scope.
   * @returns the snapshot.
   */
  async read(scope: MemoryScope): Promise<MemorySnapshot> {
    const path = this.pathFor(scope)
    try {
      return snapshotOf(scope, path, decode(await readFile(path), path))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return snapshotOf(scope, path, '')
      }
      throw error
    }
  }

  /**
   * Read every scope an Agent should see.
   * @returns user and project snapshots in prompt order.
   */
  readAllSync(): MemorySnapshot[] {
    const parts = [this.readSync('user')]
    if (this.#projectRoot !== undefined) parts.push(this.readSync('project'))
    return parts
  }

  /**
   * Read every scope an Agent should see.
   * @returns user and project snapshots in prompt order.
   */
  async readAll(): Promise<MemorySnapshot[]> {
    const parts = [await this.read('user')]
    if (this.#projectRoot !== undefined) parts.push(await this.read('project'))
    return parts
  }

  /**
   * Apply one batch of operations to a scoped file.
   * @param scope - target scope.
   * @param operations - one operation or an ordered batch.
   * @returns the committed result.
   */
  async update(
    scope: MemoryScope,
    operations: MemoryOperation | readonly MemoryOperation[],
  ): Promise<MemoryWriteResult> {
    const batch: readonly MemoryOperation[] = Array.isArray(operations)
      ? operations
      : [operations as MemoryOperation]
    const path = this.pathFor(scope)
    const previous = this.#queues.get(path) ?? Promise.resolve()
    const run = previous.then(
      async () => this.#writeLocked(scope, path, batch),
      async () => this.#writeLocked(scope, path, batch),
    )
    this.#queues.set(path, run.catch(() => undefined))
    return run
  }

  async #writeLocked(
    scope: MemoryScope,
    path: string,
    batch: readonly MemoryOperation[],
  ): Promise<MemoryWriteResult> {
    if (batch.length === 0) throw new Error('refusing an empty memory update')
    const limit = this.limitFor(scope)
    await mkdir(dirname(path), { recursive: true })
    return withFileLock(path, async () => {
      const current = await this.read(scope)
      let document: MemoryDocument = current.document
      for (const operation of batch) document = applyOperation(document, operation)
      const markdown = renderMemoryDocument(document)
      const length = renderedLength(document)
      if (length > limit) {
        throw new Error(
          `memory limit exceeded for ${scope}: ${length} > ${limit} characters. `
          + 'Shorten or remove an existing entry in the same update.',
        )
      }
      await writeFileAtomic(path, markdown, { mode: 0o600 })
      const warning = this.#trackingWarning(scope, path)
      const nearLimit = length >= Math.ceil(limit * 0.8)
        ? `已用 ${length}/${limit} 字符（剩 ${limit - length}），接近上限：下次写入前先压缩或 invalidate 低价值的旧条目，避免整批被拒。`
        : undefined
      return {
        scope, path, length, limit,
        ...(warning === undefined ? {} : { warning }),
        ...(nearLimit === undefined ? {} : { nearLimit }),
      }
    })
  }

  #trackingWarning(scope: MemoryScope, path: string): string | undefined {
    if (scope !== 'project' || this.#projectRoot === undefined) return undefined
    if (!isInsideGitWorkTree(this.#projectRoot)) return undefined
    if (isGitIgnored(path, this.#projectRoot)) return undefined
    return ignoreHint(join(this.#projectRoot, PROJECT_MEMORY_DIR))
  }
}

/**
 * Apply one operation to a document.
 * @param document - current document.
 * @param operation - the operation.
 * @returns the updated document.
 */
function applyOperation(document: MemoryDocument, operation: MemoryOperation): MemoryDocument {
  switch (operation.operation) {
    case 'add':
      return appendEntry(document, { section: operation.section, text: operation.text })
    case 'patch':
      return patchEntry(document, { section: operation.section, match: operation.match, text: operation.text })
    case 'invalidate':
      return removeEntry(document, { section: operation.section, match: operation.match })
  }
}

/**
 * Render the hot memory a new Agent should see.
 *
 * Returns an empty string when every scope is empty, so an unconfigured install
 * adds no prompt text at all.
 * @param parts - per-scope snapshots in prompt order.
 * @returns the prompt section body.
 */
export function renderHotMemory(parts: readonly MemorySnapshot[]): string {
  const usable = parts.filter(part => part.markdown.trim() !== '')
  if (usable.length === 0) return ''
  const blocks = usable.map(part => {
    const heading = part.scope === 'user' ? '用户偏好与长期约定' : '当前项目'
    return `### ${heading}\n\n${part.markdown.trim()}`
  })
  return blocks.join('\n\n')
}
