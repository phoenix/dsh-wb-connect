/**
 * The hot memory file's format: one readable Markdown document, edited in
 * place. Sections carry the memory kind, so no per-entry ids, timestamps, or
 * provenance arrays accumulate. Entries are list items and may wrap across
 * lines; anything else in a section is kept verbatim as a note.
 *
 * Every operation returns a new document. Ambiguity is an error rather than a
 * guess: a patch that matches two entries asks the caller to disambiguate.
 *
 * @module memory/document
 */

/** Section title owning one class of memory. */
export type SectionTitle = string

/** The section the agent may rewrite on its own; every other section is user-owned. */
export const AGENT_SECTION: SectionTitle = '自动整理'

/** Why the extractor may or may not rewrite a section. */
export type SectionOwnership = 'explicit' | 'agent'

/** One list item in a section, kept as its original lines. */
export interface MemoryEntry {
  /** Body text with continuation lines joined by `\n`, trimmed. */
  readonly text: string
}

/** One `## title` section of the document. */
export interface MemorySection {
  readonly title: SectionTitle
  readonly entries: readonly MemoryEntry[]
  /** Non-list prose that belongs to this section and is preserved untouched. */
  readonly notes: readonly string[]
}

/** A parsed hot memory file. */
export interface MemoryDocument {
  readonly sections: readonly MemorySection[]
}

/** An empty document, ready for the first entry. */
export const EMPTY_MEMORY_DOCUMENT: MemoryDocument = { sections: [] }

/** Where an entry goes: the section it belongs to. */
export interface EntryTarget {
  readonly section: SectionTitle
  readonly text: string
}

/** A patch addressed by the section and the current text of its target. */
export interface EntryPatch {
  readonly section: SectionTitle
  /** Current text, or a unique prefix of it. */
  readonly match: string
  readonly text: string
}

const BULLET = /^[-*]\s+(.*)$/
const HEADING = /^##\s+(.+?)\s*$/

/**
 * Decide whether the agent may rewrite a section on its own.
 * Unknown titles are user-owned: silence must never authorize a rewrite.
 * @param title - section heading text.
 * @returns `agent` only for the dedicated auto section.
 */
export function classifySection(title: SectionTitle): SectionOwnership {
  return title.trim() === AGENT_SECTION ? 'agent' : 'explicit'
}

/**
 * Normalize text for duplicate comparison.
 * @param text - entry text.
 * @returns the text with whitespace runs collapsed.
 */
function normalize(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

/**
 * Read one Markdown file into sections.
 * @param markdown - raw file content.
 * @returns the parsed document.
 * @throws when a section heading appears twice, because editing it would be ambiguous.
 */
export function parseMemoryDocument(markdown: string): MemoryDocument {
  const sections: MemorySection[] = []
  const seen = new Set<string>()
  const preface: string[] = []
  let current:
    | { title: SectionTitle; entries: MemoryEntry[]; notes: string[] }
    | undefined

  const flush = (): void => {
    if (current === undefined) return
    sections.push({ title: current.title, entries: current.entries, notes: current.notes })
    current = undefined
  }

  for (const line of markdown.split(/\r?\n/)) {
    const heading = HEADING.exec(line)
    if (heading !== null) {
      flush()
      const title = heading[1]!.trim()
      if (seen.has(title)) throw new Error(`memory document has a duplicate section: ${title}`)
      seen.add(title)
      current = { title, entries: [], notes: [] }
      continue
    }
    if (current === undefined) {
      preface.push(line)
      continue
    }
    const bullet = BULLET.exec(line)
    if (bullet !== null) {
      current.entries.push({ text: bullet[1]!.trim() })
      continue
    }
    if (line.trim() === '') {
      current.entries.push({ text: '' })
      continue
    }
    // A continuation line either extends the previous entry or is a note.
    const last = current.entries.pop()
    if (last !== undefined && last.text !== '') {
      current.entries.push({ text: `${last.text}\n${line.trim()}` })
    } else {
      if (last !== undefined) current.entries.push(last)
      current.notes.push(line)
    }
  }
  flush()

  const cleaned = sections
    .map(section => ({
      title: section.title,
      entries: section.entries
        .filter(entry => entry.text !== '')
        .map(entry => ({ text: entry.text })),
      notes: section.notes,
    }))
    .filter(section => section.entries.length > 0 || section.notes.length > 0)

  void preface
  return { sections: cleaned }
}

/**
 * Render a document back to Markdown, one blank line between sections.
 * @param document - the document to render.
 * @returns the file content, always ending in a newline (or empty).
 */
export function renderMemoryDocument(document: MemoryDocument): string {
  const blocks: string[] = []
  for (const section of document.sections) {
    const lines: string[] = [`## ${section.title}`, '']
    for (const entry of section.entries) {
      const [first, ...rest] = entry.text.split('\n')
      lines.push(`- ${first ?? ''}`)
      for (const line of rest) lines.push(`  ${line}`)
    }
    if (section.entries.length > 0 && section.notes.length > 0) lines.push('')
    for (const note of section.notes) lines.push(note)
    blocks.push(lines.join('\n'))
  }
  if (blocks.length === 0) return ''
  return `${blocks.join('\n\n')}\n`
}

/**
 * Read the display text of an entry.
 * @param entry - the entry.
 * @returns its text.
 */
export function entryText(entry: MemoryEntry): string {
  return entry.text
}

/**
 * Find a section by title.
 * @param document - the document.
 * @param title - section title.
 * @returns the section, or undefined.
 */
function findSection(document: MemoryDocument, title: SectionTitle): MemorySection | undefined {
  return document.sections.find(section => section.title === title.trim())
}

/**
 * Replace one section, keeping the rest of the document in place.
 * @param document - the document.
 * @param title - section title.
 * @param replacement - new section body, or undefined to drop the section.
 * @returns the updated document.
 */
function replaceSection(
  document: MemoryDocument,
  title: SectionTitle,
  replacement: MemorySection | undefined,
): MemoryDocument {
  const target = title.trim()
  const sections: MemorySection[] = []
  let replaced = false
  for (const section of document.sections) {
    if (section.title !== target) {
      sections.push(section)
      continue
    }
    replaced = true
    if (replacement !== undefined) sections.push(replacement)
  }
  if (!replaced && replacement !== undefined) sections.push(replacement)
  return { sections: sections.filter(section => section.entries.length > 0 || section.notes.length > 0) }
}

/**
 * Identify the single entry a match addresses.
 * @param section - the section being edited.
 * @param match - exact text or a unique prefix.
 * @returns the entry index.
 * @throws when nothing matches or several entries do.
 */
function locateEntry(section: MemorySection, match: string): number {
  const wanted = normalize(match)
  const exact = section.entries.flatMap((entry, index) => (normalize(entry.text) === wanted ? [index] : []))
  if (exact.length === 1) return exact[0]!
  if (exact.length > 1) throw new Error(`ambiguous: ${exact.length} entries match "${match}" exactly`)
  const prefixed = section.entries.flatMap((entry, index) => (normalize(entry.text).startsWith(wanted) ? [index] : []))
  if (prefixed.length === 1) return prefixed[0]!
  if (prefixed.length > 1) {
    const candidates = prefixed.map(index => `- ${section.entries[index]!.text}`).join('\n')
    throw new Error(`ambiguous: "${match}" matches several entries:\n${candidates}`)
  }
  throw new Error(`not found: no entry matches "${match}" in section ${section.title}`)
}

/**
 * Append one entry, creating the section when needed.
 * @param document - the document.
 * @param target - section and text.
 * @returns the updated document.
 * @throws when an equivalent entry already exists.
 */
export function appendEntry(document: MemoryDocument, target: EntryTarget): MemoryDocument {
  const section = findSection(document, target.section)
  const normalized = normalize(target.text)
  if (normalized === '') throw new Error('refusing to store an empty memory entry')
  if (section?.entries.some(entry => normalize(entry.text) === normalized) === true) {
    throw new Error(`already stored: "${target.text}" is already in ${target.section}`)
  }
  const entry: MemoryEntry = { text: target.text.trim() }
  const next: MemorySection = section === undefined
    ? { title: target.section.trim(), entries: [entry], notes: [] }
    : { ...section, entries: [...section.entries, entry] }
  return replaceSection(document, target.section, next)
}

/**
 * Rewrite one entry in place, keeping its position.
 * @param document - the document.
 * @param patch - section, match, and replacement text.
 * @returns the updated document.
 */
export function patchEntry(document: MemoryDocument, patch: EntryPatch): MemoryDocument {
  const section = findSection(document, patch.section)
  if (section === undefined) throw new Error(`not found: section ${patch.section} does not exist`)
  const index = locateEntry(section, patch.match)
  const entries = section.entries.map((entry, at) => (at === index ? { text: patch.text.trim() } : entry))
  return replaceSection(document, patch.section, { ...section, entries })
}

/**
 * Remove one entry, dropping the section when it becomes empty.
 * @param document - the document.
 * @param patch - section and match.
 * @returns the updated document.
 */
export function removeEntry(document: MemoryDocument, patch: Omit<EntryPatch, 'text'>): MemoryDocument {
  const section = findSection(document, patch.section)
  if (section === undefined) throw new Error(`not found: section ${patch.section} does not exist`)
  const index = locateEntry(section, patch.match)
  const entries = section.entries.filter((_entry, at) => at !== index)
  return replaceSection(document, patch.section, { ...section, entries })
}

/**
 * Replace an outdated entry with its correction, keeping its position.
 * @param document - the document.
 * @param patch - section, match, and corrected text.
 * @returns the updated document.
 */
export function supersedeEntry(document: MemoryDocument, patch: EntryPatch): MemoryDocument {
  return patchEntry(document, patch)
}

/**
 * List the sections the agent may not rewrite.
 * @param document - the document.
 * @returns user-owned section titles, in file order.
 */
export function protectedSections(document: MemoryDocument): SectionTitle[] {
  return document.sections
    .filter(section => classifySection(section.title) === 'explicit')
    .map(section => section.title)
}

/**
 * Render the document for a prompt or an extractor input.
 * @param document - the document.
 * @param options.onlyWritable - include only sections the agent may rewrite.
 * @returns Markdown text, or an empty string when nothing qualifies.
 */
export function visibleText(document: MemoryDocument, options: { onlyWritable?: boolean } = {}): string {
  const sections = options.onlyWritable === true
    ? document.sections.filter(section => classifySection(section.title) === 'agent')
    : document.sections
  if (sections.length === 0) return ''
  return renderMemoryDocument({ sections }).trimEnd()
}

/**
 * Total character count of a document as it will be rendered.
 * @param document - the document.
 * @returns rendered length.
 */
export function renderedLength(document: MemoryDocument): number {
  return [...renderMemoryDocument(document)].length
}
