/**
 * The project journal: an append-only daily log beside the hot memory.
 *
 * Hot memory is a bounded document with a hard character budget, so it can only
 * hold the conclusions that survived distillation. Work in progress, the reason
 * a decision was made, and what is still broken do not fit there, which is why
 * they used to disappear with the session. The journal is where they go: one
 * Markdown file per calendar day, appended to, never rewritten.
 *
 * A journal is plain Markdown on disk, so the model can read it with the
 * ordinary file tools; {@link readJournal} additionally backs a dedicated tool
 * that returns only the matching days, which keeps a search from costing the
 * tokens of every log ever written.
 *
 * @module memory/journal
 */

import { readdirSync, statSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { PROJECT_MEMORY_DIR } from './project-identity.ts'

/** Directory name of the journal inside the memory directory. */
export const JOURNAL_DIR_NAME = 'journal'

/** Default number of characters one journal read returns. */
export const DEFAULT_JOURNAL_CHAR_BUDGET = 4000

/**
 * Default age at which a journal day is due for distillation, in days.
 *
 * Matches the maintenance rule the model is told about: anything older than a
 * month has stopped changing and its surviving conclusions belong in the hot
 * memory, which is bounded, instead of in an ever-growing pile of day files.
 */
export const DEFAULT_JOURNAL_RETENTION_DAYS = 30

/**
 * Hard cap on one entry's body, in characters.
 *
 * The log is scanned months later, so an entry earns its space by being the
 * sentence someone needs then, not by being complete. Without a cap the model
 * writes a commit message with evidence attached — file paths, counts, prompt
 * excerpts — and a working day turns into a file nobody re-reads.
 */
export const JOURNAL_ENTRY_CHAR_LIMIT = 600

/**
 * Absolute path of the journal directory for one project.
 * @param projectRoot - the Git work tree root (or the session directory).
 * @returns the directory holding `YYYY-MM-DD.md` files.
 */
export function journalDirFor(projectRoot: string): string {
  return join(projectRoot, PROJECT_MEMORY_DIR, JOURNAL_DIR_NAME)
}

/**
 * Format a date as the journal file stem.
 *
 * Uses the local calendar day on purpose: a log belongs to the day the work
 * happened for the person doing it, not to the UTC day that may have already
 * rolled over in the evening.
 * @param date - the moment to name.
 * @returns `YYYY-MM-DD`.
 */
export function journalDate(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * Absolute path of one day's journal file.
 * @param projectRoot - the project root.
 * @param date - the day to address.
 * @returns the file path.
 */
export function journalFilePath(projectRoot: string, date: Date): string {
  return join(journalDirFor(projectRoot), `${journalDate(date)}.md`)
}

/**
 * Whether a file name is a journal entry this module wrote.
 * @param name - a directory entry name.
 * @returns true for `YYYY-MM-DD.md`.
 */
export function isJournalFile(name: string): boolean {
  return /^\d{4}-\d{2}-\d{2}\.md$/.test(name)
}

/** One appended note. */
export interface JournalEntry {
  /** Heading placed above the note, e.g. the work item. */
  readonly title: string
  /** The note body; blank lines are preserved. */
  readonly body: string
}

/**
 * Render one entry as the lines appended to today's file.
 *
 * The day heading is written by {@link appendJournal} so a file created at
 * midnight is not mistaken for an empty one; an entry only contributes its own
 * heading and body.
 *
 * A body-less entry renders as the heading alone, the way a commit with nothing
 * but a subject carries no dangling blank paragraph. Most work needs no body:
 * the title already says what happened, and the reasons live in the conversation
 * or in the code, not in a log read months later.
 * @param entry - the note.
 * @param at - the moment, for the time stamp.
 * @returns the block to append.
 */
export function renderJournalEntry(entry: JournalEntry, at: Date): string {
  const time = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  const title = entry.title.trim() === '' ? '进展' : entry.title.trim()
  const body = entry.body.trim()
  return body === '' ? `\n## ${time} ${title}\n` : `\n## ${time} ${title}\n\n${body}\n`
}

/**
 * Append one entry to a day's journal, creating the file when needed.
 *
 * Append-only is enforced rather than promised: the existing file is never
 * rewritten, so a bad entry costs one line instead of the day's history. A
 * file-locked `appendFile` keeps two concurrent Agents from interleaving their
 * writes inside one entry.
 * @param projectRoot - the project root.
 * @param at - the moment to log, which also picks the file.
 * @param entry - the note.
 * @param entryLimit - hard cap on the body, applied before anything is written.
 * @returns the path, the file's length afterwards, and whether the body was cut.
 */
export async function appendJournal(
  projectRoot: string,
  at: Date,
  entry: JournalEntry,
  entryLimit = JOURNAL_ENTRY_CHAR_LIMIT,
): Promise<{ path: string; length: number; truncated: boolean }> {
  const dir = journalDirFor(projectRoot)
  const path = journalFilePath(projectRoot, at)
  // The cap is applied here rather than in the tool so no caller can bypass it.
  // A cut body is reported upward: silently shortening a note teaches the model
  // that its length is acceptable and the next one is just as long.
  const full = entry.body.trim()
  const truncated = full.length > entryLimit
  const bounded: JournalEntry = {
    title: entry.title,
    body: truncated ? `${full.slice(0, entryLimit)}…` : full,
  }
  await mkdir(dir, { recursive: true, mode: 0o700 })
  // The header decision and the append both run inside the lock: reading the
  // file outside it would let two Agents both see "absent" and both write a
  // day heading.
  const length = await withFileLock(path, async () => {
    let header = ''
    try {
      const existing = await readFile(path, 'utf8')
      if (existing.trim() === '') header = `# ${journalDate(at)}\n`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      header = `# ${journalDate(at)}\n`
    }
    const block = `${header}${renderJournalEntry(bounded, at)}`
    await appendFile(path, block, { encoding: 'utf8', mode: 0o600 })
    return (await readFile(path, 'utf8')).length
  })
  return { path, length, truncated }
}

/** One journal day, as a reader sees it. */
export interface JournalDay {
  /** The `YYYY-MM-DD` stem, which is also the sort key. */
  readonly date: string
  /**
   * The day's Markdown, holding only the entries the query selected.
   *
   * Without a text filter this is the whole file. With one, it is the matching
   * entries and nothing else: a day commonly carries several unrelated pieces of
   * work, and returning all of them because one matched spends the read budget
   * on lines the caller did not ask for.
   */
  readonly markdown: string
  /** Entries returned for this day. */
  readonly entries: number
  /** Entries the day holds in total, so a partial reply can say so. */
  readonly totalEntries: number
}

/**
 * Split one day's Markdown into entries, keeping each entry's heading.
 *
 * The file layout is fixed by {@link appendJournal}: a single `# <date>` line
 * followed by any number of `## <HH:MM> <title>` blocks. Anything before the
 * first `##` is the day heading and is not an entry.
 * @param markdown - the whole day file.
 * @returns one string per entry, in file order.
 */
export function splitJournalEntries(markdown: string): string[] {
  const entries: string[] = []
  let current: string[] | undefined
  let preamble: string[] = []
  for (const line of markdown.split('\n')) {
    if (line.startsWith('## ')) {
      if (current !== undefined) entries.push(current.join('\n').trim())
      current = [line]
      continue
    }
    if (current === undefined) preamble.push(line)
    else current.push(line)
  }
  if (current !== undefined) entries.push(current.join('\n').trim())
  if (entries.length > 0) return entries.filter(entry => entry !== '')
  // A file with no entry headings is still a day's log: it may have been written
  // by hand or by an older version. Dropping its preamble would make the whole
  // day unreadable, so the remaining text becomes one entry — minus the bare day
  // heading, which carries no work.
  const body = preamble.join('\n').replace(/^#\s+\d{4}-\d{2}-\d{2}\s*$/m, '').trim()
  return body === '' ? [] : [body]
}

/**
 * List the journal days present on disk, newest first.
 * @param projectRoot - the project root.
 * @returns dates in descending order; empty when no journal exists.
 */
export async function listJournalDates(projectRoot: string): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(journalDirFor(projectRoot))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return names
    .filter(isJournalFile)
    .map(name => name.slice(0, -'.md'.length))
    .sort((left, right) => right.localeCompare(left))
}

/** A query against the journal. */
export interface JournalQuery {
  /** Only days at or after this date (`YYYY-MM-DD`), inclusive. */
  readonly since?: string | undefined
  /** Only days at or before this date (`YYYY-MM-DD`), inclusive. */
  readonly until?: string | undefined
  /**
   * When set, keep only the entries containing this text, case-insensitively.
   *
   * Entry-level rather than day-level on purpose: one day holds several
   * unrelated pieces of work, so a day-level filter either drags every other
   * entry along with the match or drops the day entirely.
   */
  readonly contains?: string | undefined
  /** Hard cap on returned characters. */
  readonly limit?: number | undefined
}

/** What one journal read produced. */
export interface JournalReadResult {
  /** Matched days, newest first. */
  readonly days: readonly JournalDay[]
  /** Total journal days on disk, before filtering. */
  readonly total: number
  /** Whether the character budget cut the result short. */
  readonly truncated: boolean
  /** The query's text form, echoed so the reply can state what ran. */
  readonly described: string
}

/**
 * Describe a query in one line.
 * @param query - the query.
 * @returns a human-readable summary.
 */
function describeQuery(query: JournalQuery): string {
  const parts: string[] = []
  if (query.since !== undefined && query.since !== '') parts.push(`从 ${query.since}`)
  if (query.until !== undefined && query.until !== '') parts.push(`到 ${query.until}`)
  if (query.contains !== undefined && query.contains.trim() !== '') parts.push(`含“${query.contains.trim()}”`)
  return parts.length === 0 ? '最近日志' : parts.join('，')
}

/**
 * Read the journal days a query selects.
 *
 * Newest first and bounded by characters, because the caller is a model whose
 * next request carries whatever this returns. When the budget cannot hold the
 * newest matching day whole, the reply is truncated and says so: a silently
 * clipped log reads like the day simply ended there.
 *
 * A text query filters entries, not days. Selecting whole days by keyword was
 * the wrong unit: a day holds several unrelated pieces of work, so matching one
 * line returned the rest of the day's contents too, and the read budget went to
 * lines nobody asked for.
 * @param projectRoot - the project root.
 * @param query - the selection.
 * @returns matched days plus what the bound did.
 */
export async function readJournal(
  projectRoot: string,
  query: JournalQuery = {},
): Promise<JournalReadResult> {
  const all = await listJournalDates(projectRoot)
  const since = query.since ?? ''
  const until = query.until ?? ''
  const needle = query.contains?.trim().toLowerCase() ?? ''
  const selected = all.filter(date => (since === '' || date >= since) && (until === '' || date <= until))
  const days: JournalDay[] = []
  const budget = query.limit ?? DEFAULT_JOURNAL_CHAR_BUDGET
  let used = 0
  let truncated = false
  for (const date of selected) {
    const whole = await readFile(join(journalDirFor(projectRoot), `${date}.md`), 'utf8')
    const entries = splitJournalEntries(whole)
    const matched = needle === ''
      ? entries
      : entries.filter(entry => entry.toLowerCase().includes(needle))
    if (matched.length === 0) continue
    const markdown = matched.join('\n\n')
    if (used + markdown.length > budget) {
      if (days.length === 0) {
        // Nothing would be returned at all; return the head of the newest match
        // and admit the cut rather than answering "no journal".
        days.push({ date, markdown: `${markdown.slice(0, budget)}…`, entries: 1, totalEntries: entries.length })
        truncated = true
      } else {
        truncated = true
      }
      break
    }
    used += markdown.length
    days.push({ date, markdown, entries: matched.length, totalEntries: entries.length })
  }
  return { days, total: all.length, truncated, described: describeQuery(query) }
}

/** One directory read of the journal, as the prompt builder sees it. */
export interface JournalIndex {
  /** Total journal days on disk. */
  readonly days: number
  /** Oldest day on disk, or undefined when there is no journal. */
  readonly oldest?: string | undefined
  /** Newest day on disk, or undefined when there is no journal. */
  readonly newest?: string | undefined
  /** Total characters across every day, cheap to compute from file sizes. */
  readonly totalChars: number
  /** Days older than the retention window, oldest first. */
  readonly stale: readonly string[]
}

/**
 * Summarise the journal for the prompt, synchronously and without reading bodies.
 *
 * Synchronous because the caller builds a prompt inside a step hook that cannot
 * await: a `readdir` plus `stat` per file is the cheapest thing that can run
 * there. Bodies are deliberately not read — their size is enough to decide
 * whether the pile has grown past what one read can carry, and the model reads
 * the bodies itself when it distils them.
 *
 * The retention cut compares date strings, which is exact for `YYYY-MM-DD` and
 * immune to the time-zone arithmetic a `Date` comparison would drag in: a day is
 * stale once its own label is at or before the label of the cut-off day.
 * @param projectRoot - the project root.
 * @param now - the current moment, for the retention cut.
 * @param retentionDays - how many days a journal day stays current.
 * @returns the summary; an unreadable directory reports an empty journal.
 */
export function journalIndexSync(
  projectRoot: string,
  now: Date,
  retentionDays = DEFAULT_JOURNAL_RETENTION_DAYS,
): JournalIndex {
  let names: string[]
  try {
    names = readdirSync(journalDirFor(projectRoot))
  } catch {
    // An absent directory is the normal state of a fresh project, and any other
    // failure means the journal cannot be described — which must not block the
    // step that was about to inject memory.
    return { days: 0, totalChars: 0, stale: [] }
  }
  const dates = names.filter(isJournalFile).map(name => name.slice(0, -'.md'.length)).sort()
  if (dates.length === 0) return { days: 0, totalChars: 0, stale: [] }
  const cutoff = new Date(now.getTime())
  cutoff.setDate(cutoff.getDate() - retentionDays)
  const cutoffLabel = journalDate(cutoff)
  let totalChars = 0
  for (const date of dates) {
    try {
      totalChars += statSync(join(journalDirFor(projectRoot), `${date}.md`)).size
    } catch {
      // A file that vanished between the listing and the stat contributes
      // nothing; the backlog hint degrades rather than throwing.
    }
  }
  return {
    days: dates.length,
    oldest: dates[0],
    newest: dates[dates.length - 1],
    totalChars,
    stale: dates.filter(date => date <= cutoffLabel),
  }
}

/**
 * Delete distilled journal days.
 *
 * Every date is validated against the journal file pattern and resolved inside
 * the journal directory before anything is removed, so the one destructive
 * operation in this module cannot be steered outside it. A failed deletion is
 * reported per date instead of aborting the batch: the memory write it followed
 * already succeeded, and a day that survives is merely distilled twice.
 * @param projectRoot - the project root.
 * @param dates - `YYYY-MM-DD` stems to remove.
 * @returns the dates removed and the dates that could not be.
 */
export async function retireJournalDays(
  projectRoot: string,
  dates: readonly string[],
): Promise<{ removed: string[]; failed: string[] }> {
  const removed: string[] = []
  const failed: string[] = []
  for (const date of dates) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      failed.push(date)
      continue
    }
    try {
      await unlink(join(journalDirFor(projectRoot), `${date}.md`))
      removed.push(date)
    } catch {
      failed.push(date)
    }
  }
  return { removed, failed }
}
