/**
 * Node-free contract shared by the memory Host route and its browser card.
 *
 * The two halves are built independently, so the path and the document shape
 * live in one literal place: a shared expression is one build-config drift away
 * from the card asking a route the host never mounted.
 *
 * @module memory/status-path
 */

/** Plugin-owned read/write endpoint behind the memory card. */
export const MEMORY_STATUS_PATH = '/plugins/dsh-workbuddy-connect/memory'

/**
 * The header the route authenticates a write with.
 *
 * Named here because both halves need the same literal: the route reads it and
 * the card must send it. A card that saved without it was refused with `403
 * invalid-memory-key`, which reads like the Hindsight endpoint failing while
 * nothing ever left the browser.
 */
export const MEMORY_KEY_HEADER = 'X-WorkBuddy-Probe-Key'

/**
 * Headers for one write to {@link MEMORY_STATUS_PATH}.
 *
 * The key is minted per process and handed out only by the read, so a save
 * that never read the document has nothing to send — that is a refusal from
 * this side, not a remote failure.
 * @param key - the key from the status document, absent before the first read.
 * @returns the headers to send.
 */
export function memoryWriteHeaders(key: string | undefined): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'application/json',
    ...key === undefined || key === '' ? {} : { [MEMORY_KEY_HEADER]: key },
  }
}

/** The four switches, as the card and the route both name them. */
export type MemoryCardField =
  | 'enabled'
  | 'hotMemoryEnabled'
  | 'coldMemoryEnabled'
  | 'autoExtractionEnabled'

/** The configured state the card renders. */
export interface MemoryCardConfig {
  enabled: boolean
  hotMemoryEnabled: boolean
  coldMemoryEnabled: boolean
  autoExtractionEnabled: boolean
  /** Hindsight base URL, absent until the user sets one. */
  hindsightUrl?: string
  /** Hindsight bank id in effect. */
  hindsightBankId?: string
  /** This machine's name; not a storage scope, and tagged only on machine-bound facts. */
  machine?: string
}

/** The files the memory row is actually writing to. */
export interface MemoryCardPaths {
  /** `<DSH home>/memory` — the user scope lives here. */
  userMemory: string
  /** `<project>/.dsh/memory`, absent when the session's directory has no project. */
  projectMemory?: string
  /**
   * Whether Git would commit the project memory directory. `undefined` means
   * "not a Git work tree here", which is not a warning.
   */
  projectUntracked?: boolean
}

/** The document the card renders. */
export interface MemoryCardStatus {
  config: MemoryCardConfig
  paths: MemoryCardPaths
  /** How many turns the extraction ledger has met, for the "is it working" line. */
  extractionCount: number
  /** Whether this profile lets the plugin persist configuration at all. */
  canSave: boolean
}

/** One write the card can request. */
export type MemoryCardUpdate =
  | Partial<Record<MemoryCardField, boolean>>
  | { hindsightUrl: string; hindsightBankId: string }

/** Result of one write. */
export interface MemoryCardSaveResult {
  saved: boolean
  /** Why the write was refused, shown to the user verbatim. */
  detail?: string
}

/**
 * Whether a value is the write the card may send.
 *
 * Kept on the shared module rather than duplicated per half: the browser uses
 * it to refuse to send nonsense, and the route uses it to refuse to trust what
 * arrived.
 * @param value - parsed request body.
 * @returns true when the body is one recognised update.
 */
export function isMemoryCardUpdate(value: unknown): value is MemoryCardUpdate {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record['hindsightUrl'] === 'string' && typeof record['hindsightBankId'] === 'string') return true
  const fields: readonly string[] = ['enabled', 'hotMemoryEnabled', 'coldMemoryEnabled', 'autoExtractionEnabled']
  const named = Object.keys(record)
  return named.length > 0 && named.every(key => fields.includes(key) && typeof record[key] === 'boolean')
}
