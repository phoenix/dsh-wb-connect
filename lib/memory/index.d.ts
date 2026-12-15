import z from "@deepseek-ai/schemastery";
import { IncomingMessage, ServerResponse } from "node:http";
import { Context } from "@deepseek-ai/cordis";
//#region src/memory/document.d.ts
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
type SectionTitle = string;
/** The section the agent may rewrite on its own; every other section is user-owned. */
declare const AGENT_SECTION: SectionTitle;
/** Why the extractor may or may not rewrite a section. */
type SectionOwnership = 'explicit' | 'agent';
/** One list item in a section, kept as its original lines. */
interface MemoryEntry {
  /** Body text with continuation lines joined by `\n`, trimmed. */
  readonly text: string;
}
/** One `## title` section of the document. */
interface MemorySection {
  readonly title: SectionTitle;
  readonly entries: readonly MemoryEntry[];
  /** Non-list prose that belongs to this section and is preserved untouched. */
  readonly notes: readonly string[];
}
/** A parsed hot memory file. */
interface MemoryDocument {
  readonly sections: readonly MemorySection[];
}
/** An empty document, ready for the first entry. */
declare const EMPTY_MEMORY_DOCUMENT: MemoryDocument;
/** Where an entry goes: the section it belongs to. */
interface EntryTarget {
  readonly section: SectionTitle;
  readonly text: string;
}
/** A patch addressed by the section and the current text of its target. */
interface EntryPatch {
  readonly section: SectionTitle;
  /** Current text, or a unique prefix of it. */
  readonly match: string;
  readonly text: string;
}
/**
 * Decide whether the agent may rewrite a section on its own.
 * Unknown titles are user-owned: silence must never authorize a rewrite.
 * @param title - section heading text.
 * @returns `agent` only for the dedicated auto section.
 */
declare function classifySection(title: SectionTitle): SectionOwnership;
/**
 * Read one Markdown file into sections.
 * @param markdown - raw file content.
 * @returns the parsed document.
 * @throws when a section heading appears twice, because editing it would be ambiguous.
 */
declare function parseMemoryDocument(markdown: string): MemoryDocument;
/**
 * Render a document back to Markdown, one blank line between sections.
 * @param document - the document to render.
 * @returns the file content, always ending in a newline (or empty).
 */
declare function renderMemoryDocument(document: MemoryDocument): string;
/**
 * Read the display text of an entry.
 * @param entry - the entry.
 * @returns its text.
 */
declare function entryText(entry: MemoryEntry): string;
/**
 * Append one entry, creating the section when needed.
 * @param document - the document.
 * @param target - section and text.
 * @returns the updated document.
 * @throws when an equivalent entry already exists.
 */
declare function appendEntry(document: MemoryDocument, target: EntryTarget): MemoryDocument;
/**
 * Rewrite one entry in place, keeping its position.
 * @param document - the document.
 * @param patch - section, match, and replacement text.
 * @returns the updated document.
 */
declare function patchEntry(document: MemoryDocument, patch: EntryPatch): MemoryDocument;
/**
 * Remove one entry, dropping the section when it becomes empty.
 * @param document - the document.
 * @param patch - section and match.
 * @returns the updated document.
 */
declare function removeEntry(document: MemoryDocument, patch: Omit<EntryPatch, 'text'>): MemoryDocument;
/**
 * Replace an outdated entry with its correction, keeping its position.
 * @param document - the document.
 * @param patch - section, match, and corrected text.
 * @returns the updated document.
 */
declare function supersedeEntry(document: MemoryDocument, patch: EntryPatch): MemoryDocument;
/**
 * List the sections the agent may not rewrite.
 * @param document - the document.
 * @returns user-owned section titles, in file order.
 */
declare function protectedSections(document: MemoryDocument): SectionTitle[];
/**
 * Render the document for a prompt or an extractor input.
 * @param document - the document.
 * @param options.onlyWritable - include only sections the agent may rewrite.
 * @returns Markdown text, or an empty string when nothing qualifies.
 */
declare function visibleText(document: MemoryDocument, options?: {
  onlyWritable?: boolean;
}): string;
//#endregion
//#region src/memory/hot-store.d.ts
/** Default user budget in characters. */
declare const DEFAULT_USER_CHAR_LIMIT = 2200;
/**
 * Default project budget in characters.
 *
 * Larger than the user budget because a project's conventions (build artifacts
 * that must be committed, known-flaky tests, install paths) are specific and
 * numerous in a way cross-project preferences are not.
 */
declare const DEFAULT_PROJECT_CHAR_LIMIT = 4000;
/** Which memory file an operation addresses. */
type MemoryScope = 'user' | 'project';
/** One hot-store operation, applied in order inside a single atomic batch. */
type MemoryOperation = {
  readonly operation: 'add';
  readonly section: string;
  readonly text: string;
} | {
  readonly operation: 'patch';
  readonly section: string;
  readonly match: string;
  readonly text: string;
} | {
  readonly operation: 'invalidate';
  readonly section: string;
  readonly match: string;
};
/** Result of a committed batch. */
interface MemoryWriteResult {
  readonly scope: MemoryScope;
  readonly path: string;
  /** Rendered length after the write. */
  readonly length: number;
  /** Configured limit for this scope. */
  readonly limit: number;
  /** Set when the file is inside Git and not excluded; the caller should relay it. */
  readonly warning?: string;
  /**
   * Set when the write lands within 20% of the limit, so the caller can free
   * space on the next write instead of hitting the hard rejection blind.
   */
  readonly nearLimit?: string;
}
/** A file read back from disk. */
interface MemorySnapshot {
  readonly scope: MemoryScope;
  readonly path: string;
  readonly markdown: string;
  readonly document: MemoryDocument;
}
/** Where one scoped file lives. */
interface MemoryLocation {
  readonly scope: MemoryScope;
  readonly projectRoot?: string;
  readonly userRoot?: string;
}
/** Options for {@link HotStore}. */
interface HotStoreOptions {
  readonly projectRoot?: string;
  readonly userRoot: string;
  readonly userCharLimit?: number;
  readonly projectCharLimit?: number;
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
declare function readMachineName(env: NodeJS.ProcessEnv, fallback: string): string;
/**
 * Compose the absolute path of one scoped memory file.
 * @param location - scope plus the roots that apply.
 * @returns the file path.
 * @throws when a project scope lacks its required root.
 */
declare function memoryFilePathFor(location: MemoryLocation): string;
/**
 * The hot memory store.
 *
 * All writes for one file run through a process-local queue and a cross-process
 * lock, and each write re-reads the file first, so a concurrent writer's entry
 * is never replaced by stale state.
 */
declare class HotStore {
  #private;
  constructor(options: HotStoreOptions);
  /** The project root in effect, when project memory is available. */
  get projectRoot(): string | undefined;
  /**
   * Absolute path of one scoped file.
   * @param scope - target scope.
   * @returns the path.
   */
  pathFor(scope: MemoryScope): string;
  /**
   * Character budget for one scope.
   * @param scope - target scope.
   * @returns the configured limit.
   */
  limitFor(scope: MemoryScope): number;
  /**
   * Read one scoped file, treating an absent file as empty.
   * @param scope - target scope.
   * @returns the snapshot.
   */
  readSync(scope: MemoryScope): MemorySnapshot;
  /**
   * Read one scoped file asynchronously.
   * @param scope - target scope.
   * @returns the snapshot.
   */
  read(scope: MemoryScope): Promise<MemorySnapshot>;
  /**
   * Read every scope an Agent should see.
   * @returns user and project snapshots in prompt order.
   */
  readAllSync(): MemorySnapshot[];
  /**
   * Read every scope an Agent should see.
   * @returns user and project snapshots in prompt order.
   */
  readAll(): Promise<MemorySnapshot[]>;
  /**
   * Apply one batch of operations to a scoped file.
   * @param scope - target scope.
   * @param operations - one operation or an ordered batch.
   * @returns the committed result.
   */
  update(scope: MemoryScope, operations: MemoryOperation | readonly MemoryOperation[]): Promise<MemoryWriteResult>;
}
/**
 * Render the hot memory a new Agent should see.
 *
 * Returns an empty string when every scope is empty, so an unconfigured install
 * adds no prompt text at all.
 * @param parts - per-scope snapshots in prompt order.
 * @returns the prompt section body.
 */
declare function renderHotMemory(parts: readonly MemorySnapshot[]): string;
//#endregion
//#region src/memory/journal.d.ts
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
/** Directory name of the journal inside the memory directory. */
declare const JOURNAL_DIR_NAME = "journal";
/** Default number of characters one journal read returns. */
declare const DEFAULT_JOURNAL_CHAR_BUDGET = 4000;
/**
 * Default age at which a journal day is due for distillation, in days.
 *
 * Matches the maintenance rule the model is told about: anything older than a
 * month has stopped changing and its surviving conclusions belong in the hot
 * memory, which is bounded, instead of in an ever-growing pile of day files.
 */
declare const DEFAULT_JOURNAL_RETENTION_DAYS = 30;
/**
 * Hard cap on one entry's body, in characters.
 *
 * The log is scanned months later, so an entry earns its space by being the
 * sentence someone needs then, not by being complete. Without a cap the model
 * writes a commit message with evidence attached — file paths, counts, prompt
 * excerpts — and a working day turns into a file nobody re-reads.
 */
declare const JOURNAL_ENTRY_CHAR_LIMIT = 600;
/**
 * Absolute path of the journal directory for one project.
 * @param projectRoot - the Git work tree root (or the session directory).
 * @returns the directory holding `YYYY-MM-DD.md` files.
 */
declare function journalDirFor(projectRoot: string): string;
/**
 * Format a date as the journal file stem.
 *
 * Uses the local calendar day on purpose: a log belongs to the day the work
 * happened for the person doing it, not to the UTC day that may have already
 * rolled over in the evening.
 * @param date - the moment to name.
 * @returns `YYYY-MM-DD`.
 */
declare function journalDate(date: Date): string;
/**
 * Absolute path of one day's journal file.
 * @param projectRoot - the project root.
 * @param date - the day to address.
 * @returns the file path.
 */
declare function journalFilePath(projectRoot: string, date: Date): string;
/**
 * Whether a file name is a journal entry this module wrote.
 * @param name - a directory entry name.
 * @returns true for `YYYY-MM-DD.md`.
 */
declare function isJournalFile(name: string): boolean;
/** One appended note. */
interface JournalEntry {
  /** Heading placed above the note, e.g. the work item. */
  readonly title: string;
  /** The note body; blank lines are preserved. */
  readonly body: string;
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
declare function renderJournalEntry(entry: JournalEntry, at: Date): string;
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
declare function appendJournal(projectRoot: string, at: Date, entry: JournalEntry, entryLimit?: number): Promise<{
  path: string;
  length: number;
  truncated: boolean;
}>;
/** One journal day, as a reader sees it. */
interface JournalDay {
  /** The `YYYY-MM-DD` stem, which is also the sort key. */
  readonly date: string;
  /**
   * The day's Markdown, holding only the entries the query selected.
   *
   * Without a text filter this is the whole file. With one, it is the matching
   * entries and nothing else: a day commonly carries several unrelated pieces of
   * work, and returning all of them because one matched spends the read budget
   * on lines the caller did not ask for.
   */
  readonly markdown: string;
  /** Entries returned for this day. */
  readonly entries: number;
  /** Entries the day holds in total, so a partial reply can say so. */
  readonly totalEntries: number;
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
declare function splitJournalEntries(markdown: string): string[];
/**
 * List the journal days present on disk, newest first.
 * @param projectRoot - the project root.
 * @returns dates in descending order; empty when no journal exists.
 */
declare function listJournalDates(projectRoot: string): Promise<string[]>;
/** A query against the journal. */
interface JournalQuery {
  /** Only days at or after this date (`YYYY-MM-DD`), inclusive. */
  readonly since?: string | undefined;
  /** Only days at or before this date (`YYYY-MM-DD`), inclusive. */
  readonly until?: string | undefined;
  /**
   * When set, keep only the entries containing this text, case-insensitively.
   *
   * Entry-level rather than day-level on purpose: one day holds several
   * unrelated pieces of work, so a day-level filter either drags every other
   * entry along with the match or drops the day entirely.
   */
  readonly contains?: string | undefined;
  /** Hard cap on returned characters. */
  readonly limit?: number | undefined;
}
/** What one journal read produced. */
interface JournalReadResult {
  /** Matched days, newest first. */
  readonly days: readonly JournalDay[];
  /** Total journal days on disk, before filtering. */
  readonly total: number;
  /** Whether the character budget cut the result short. */
  readonly truncated: boolean;
  /** The query's text form, echoed so the reply can state what ran. */
  readonly described: string;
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
declare function readJournal(projectRoot: string, query?: JournalQuery): Promise<JournalReadResult>;
/** One directory read of the journal, as the prompt builder sees it. */
interface JournalIndex {
  /** Total journal days on disk. */
  readonly days: number;
  /** Oldest day on disk, or undefined when there is no journal. */
  readonly oldest?: string | undefined;
  /** Newest day on disk, or undefined when there is no journal. */
  readonly newest?: string | undefined;
  /** Total characters across every day, cheap to compute from file sizes. */
  readonly totalChars: number;
  /** Days older than the retention window, oldest first. */
  readonly stale: readonly string[];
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
declare function journalIndexSync(projectRoot: string, now: Date, retentionDays?: number): JournalIndex;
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
declare function retireJournalDays(projectRoot: string, dates: readonly string[]): Promise<{
  removed: string[];
  failed: string[];
}>;
//#endregion
//#region src/memory/tools.d.ts
/**
 * Scope names the model may pass, mapped onto the hot store's scopes.
 *
 * `brain` covers distilled knowledge: decisions, troubleshooting conclusions,
 * outcomes. It is named for what it holds rather than for a cache tier — these
 * facts outlive the session, they are not a colder copy of it.
 */
declare const SCOPE_VALUES: readonly ["user", "project", "brain"];
/** Scope literal accepted from the model. */
type ToolScope = (typeof SCOPE_VALUES)[number];
/** One brain-memory hit, as this plugin reports it. */
interface BrainMemoryHit {
  /** Server-side unit id; present so an ambiguous match can be retried by id. */
  readonly id?: string;
  readonly text: string;
  readonly kind?: string;
  readonly project?: string;
  readonly machine?: string;
  readonly observedAt?: string;
}
/** One candidate a brain invalidate could not pin down to a single unit. */
interface BrainInvalidateCandidate {
  readonly id?: string;
  readonly text: string;
}
/** What a brain invalidate resolved to. */
type BrainInvalidateOutcome = {
  readonly status: 'invalidated';
  readonly id?: string;
  readonly detail: string;
} | {
  readonly status: 'ambiguous';
  readonly candidates: readonly BrainInvalidateCandidate[];
  readonly detail: string;
} | {
  readonly status: 'not_found';
  readonly detail: string;
} | {
  readonly status: 'rejected';
  readonly detail: string;
};
/** What a brain patch resolved to. */
type BrainPatchOutcome = {
  readonly status: 'patched';
  readonly id?: string;
  readonly detail: string;
} | {
  readonly status: 'ambiguous';
  readonly candidates: readonly BrainInvalidateCandidate[];
  readonly detail: string;
} | {
  readonly status: 'not_found';
  readonly detail: string;
} | {
  readonly status: 'rejected';
  readonly detail: string;
};
/** The brain-memory port. Absent when Hindsight is not configured. */
interface BrainMemoryPort {
  recall(input: {
    query: string;
    budget: 'mid';
    maxTokens: number;
  }): Promise<readonly BrainMemoryHit[]>;
  retain(input: {
    text: string;
    scope: ToolScope;
    kind: string;
    project?: string;
    machine?: string;
    evidence?: string;
  }): Promise<{
    accepted: boolean;
    detail: string;
  }>;
  /**
   * Invalidate one knowledge-base entry.
   *
   * `id` wins when present (it is the only unambiguous address); `match` is the
   * entry text or a unique prefix, mirroring hot memory's `locateEntry`.
   * Ambiguity is reported, never guessed: the caller retries with a candidate
   * `id` or a longer unique `match`.
   */
  invalidate(input: {
    match?: string;
    id?: string;
    section?: string;
  }): Promise<BrainInvalidateOutcome>;
  /**
   * Rewrite one knowledge-base entry's text in place.
   *
   * Same addressing as {@link invalidate}: `id` wins over `match`; `match` is
   * the entry text or a unique prefix; ambiguity is reported with candidate
   * ids, never guessed. Without this, a brain `patch` could only fall through
   * to `retain` and append a second, contradictory fact.
   */
  patch(input: {
    match?: string;
    id?: string;
    text: string;
  }): Promise<BrainPatchOutcome>;
}
/** The raw-history port, backed by DSH's own session query service. */
interface HistoryPort {
  search(input: {
    query: string;
    limit: number;
  }): Promise<readonly {
    sessionId: string;
    title?: string;
    createdAt?: string;
    excerpt: string;
  }[]>;
  read(input: {
    sessionId: string;
    before: number;
    after: number;
  }): Promise<readonly {
    seq: number;
    type: string;
    text: string;
  }[]>;
}
/** Everything the tools need. */
interface ToolDeps {
  readonly store: HotStore;
  readonly logger: MemoryLogger;
  readonly brain?: BrainMemoryPort | undefined;
  readonly history?: HistoryPort | undefined;
  /** The project root, which both scopes the journal and names it. Absent outside a project. */
  readonly projectRoot?: string | undefined;
}
/**
 * Build the `memory_update` tool.
 * @param deps - tool dependencies.
 * @returns the tool definition.
 */
declare function memoryUpdateTool(deps: ToolDeps): import("@deepseek-ai/dsh-tools").ToolDefinition;
/**
 * Build the `memory_recall` tool.
 * @param deps - tool dependencies.
 * @returns the tool definition.
 */
declare function memoryRecallTool(deps: ToolDeps): import("@deepseek-ai/dsh-tools").ToolDefinition;
/**
 * Build the `memory_journal` tool: append a work note, or read the log back.
 *
 * Two directions in one tool because they address one file with one mental
 * model. The read direction exists for the question `session_search` used to
 * answer — "what did we do a while ago" — without a search backend: journal
 * days are plain Markdown, newest first, filtered by date range and substring.
 * @param deps - tool dependencies.
 * @returns the tool definition.
 */
declare function memoryJournalTool(deps: ToolDeps): import("@deepseek-ai/dsh-tools").ToolDefinition;
/**
 * Build the `session_search` tool.
 * @param deps - tool dependencies.
 * @returns the tool definition.
 */
declare function sessionSearchTool(deps: ToolDeps): import("@deepseek-ai/dsh-tools").ToolDefinition;
/**
 * Register the memory tools.
 *
 * `session_search` is deliberately NOT registered. Its backend,
 * `ctx.sessionQuery`, reaches this machine with `openAt: 'never'`, so keyword
 * search fails with `SESSION_QUERY_SEARCH_DISABLED`; and even when enabled the
 * `unicode61` tokenizer treats each run of Chinese between punctuation as one
 * token, so Chinese queries match nothing short of the exact full span. A tool
 * that cannot answer the question it advertises is worse than no tool: the model
 * retries a dead end. Semantic recall covers the same intent and reads Chinese
 * correctly, and `memory_journal` answers the work-history question from a file
 * this plugin writes itself.
 *
 * The implementation stays in this module, and `HistoryPort` stays on
 * {@link ToolDeps}, so registering it again is a one-line change once a DSH
 * release ships a tokenizer that handles Chinese (or exposes a working search
 * backend). Re-enable by appending `deps.registerTool(sessionSearchTool(deps))`.
 * @param deps - tool dependencies and the registrar.
 */
declare function registerMemoryTools(deps: ToolDeps & {
  registerTool: (tool: unknown) => () => void;
}): void;
//#endregion
//#region src/memory/extraction.d.ts
/**
 * Automatic extraction after a substantive turn.
 *
 * The cost rule is the whole design: ordinary chat must cost nothing, so a free
 * classifier decides first, and only a turn that produced work reaches the
 * bounded extractor. Idempotency lives in its own state file keyed by
 * `sessionId + turnId + policyVersion` — that state is not memory content and is
 * never injected into a prompt.
 *
 * @module memory/extraction
 */
/** Bump when the extraction policy changes enough to warrant re-processing. */
declare const EXTRACTION_POLICY_VERSION = 1;
/** Free signals that mark a turn as worth inspecting. */
interface TurnSignals {
  /** Tool names that ran successfully in this turn. */
  readonly succeededTools?: readonly string[];
  /** Whether any file was created or modified. */
  readonly filesChanged?: boolean;
  /** Whether the user stated a rule or preference in this turn. */
  readonly userStatedRule?: boolean;
  /** Whether the turn produced a deliverable the user can open. */
  readonly deliveredArtifact?: boolean;
  /** Whether the turn ended by completing (not cancelled, failed, or blocked). */
  readonly completed?: boolean;
  /** Whether the assistant produced any text at all. */
  readonly producedText?: boolean;
}
/**
 * Decide whether a turn is worth a bounded extraction.
 *
 * Deliberately conservative: only a completed turn that changed something, or
 * one where the user stated a rule, qualifies. A read-only or failed turn costs
 * nothing.
 * @param signals - what the turn produced.
 * @returns true when extraction may run.
 */
declare function isSubstantive(signals: TurnSignals): boolean;
/** One extracted candidate, as the extractor reports it. */
interface MemoryCandidate {
  readonly scope: 'user' | 'project' | 'brain';
  readonly section: string;
  readonly text: string;
  readonly confidence: number;
  /** For a correction: the existing text this replaces. */
  readonly supersedes?: string;
  /** For brain memory: what kind of fact this is. */
  readonly kind?: string;
  /**
   * Only when the fact is true on one machine alone.
   *
   * The extractor decides; the plugin never assumes. A fact stamped with a
   * machine it does not belong to reads to the model as machine-specific, so a
   * general rule would get hedged against.
   */
  readonly machine?: string;
}
/** State of one extraction attempt. */
type ExtractionState = 'pending' | 'succeeded' | 'empty' | 'failed';
/** Persisted record for one turn. */
interface ExtractionRecord {
  readonly state: ExtractionState;
  readonly at: string;
  readonly written?: number;
  readonly reason?: string;
}
/** The idempotency key for one turn. */
declare function extractionKey(sessionId: string, turnId: number | string, policyVersion?: number): string;
/**
 * The persisted extraction ledger.
 *
 * Every write re-reads the file first and replaces it atomically enough for the
 * plugin's single-writer usage; a corrupt file resets to empty state so a bad
 * ledger can never block future extractions permanently.
 */
declare class ExtractionLedger {
  #private;
  constructor(path: string);
  /** Absolute path of the ledger file. */
  get path(): string;
  /**
   * Look up one turn.
   * @param key - the idempotency key.
   * @returns the record, or undefined when never attempted.
   */
  get(key: string): Promise<ExtractionRecord | undefined>;
  /**
   * Decide whether this turn still needs work.
   *
   * `pending` is retried; `succeeded` and `empty` are terminal, so a repeated
   * notification cannot extract the same turn twice.
   * @param key - the idempotency key.
   * @returns true when the extractor should run.
   */
  shouldRun(key: string): Promise<boolean>;
  /**
   * Record the outcome of one attempt.
   * @param key - the idempotency key.
   * @param record - the outcome.
   */
  record(key: string, record: ExtractionRecord): Promise<void>;
  /**
   * Drop the in-memory copy so the next read sees external edits.
   */
  invalidate(): void;
}
/** The bounded extractor's model port. */
interface ExtractorModel {
  /**
   * Ask the model for candidates.
   * @param input - bounded turn evidence.
   * @returns the raw JSON reply.
   */
  complete(input: {
    system: string;
    user: string;
    maxTokens: number;
    signal?: AbortSignal;
  }): Promise<string>;
}
/** What the extractor receives about one turn. */
interface TurnEvidence {
  readonly sessionId: string;
  readonly turnId: number | string;
  readonly cwd: string;
  readonly projectRoot: string;
  readonly machine: string;
  /** The user's own words for this turn, bounded by the caller. */
  readonly userText: string;
  /** The assistant's final answer, bounded by the caller. */
  readonly assistantText: string;
  /** Short summaries of tool results that produced work. */
  readonly toolDigest: readonly string[];
  /** Existing user/project memory, so the extractor does not duplicate it. */
  readonly existingMemory: string;
}
/**
 * Parse the extractor's reply into candidates.
 *
 * A model that answers with prose or a broken object yields no candidates
 * rather than an exception: extraction failure must never reach the user.
 * @param reply - raw model output.
 * @returns the candidates it could read.
 */
declare function parseCandidates(reply: string): MemoryCandidate[];
/** Outcome of one extraction run. */
interface ExtractionOutcome {
  readonly state: ExtractionState;
  readonly written: number;
  readonly detail?: string;
}
/** Everything the runner needs. */
interface ExtractionRunnerDeps {
  readonly ledger: ExtractionLedger;
  readonly model: ExtractorModel;
  readonly apply: (candidate: MemoryCandidate, evidence: TurnEvidence) => Promise<void>;
  readonly readExisting: (evidence: Pick<TurnEvidence, 'projectRoot' | 'machine'>) => Promise<string>;
  readonly logger: {
    warn(message: string): void;
  };
  /** Maximum candidates applied per turn, so one reply cannot flood memory. */
  readonly maxCandidates?: number;
}
/**
 * Run one bounded extraction for a turn, at most once per key.
 */
declare class ExtractionRunner {
  #private;
  constructor(deps: ExtractionRunnerDeps);
  /**
   * Extract from one turn.
   * @param evidence - bounded turn evidence.
   * @param signal - cancellation from the owning turn.
   * @returns the outcome; already-processed turns report their earlier state.
   */
  run(evidence: TurnEvidence, signal?: AbortSignal): Promise<ExtractionOutcome>;
}
/**
 * Compose the ledger path inside the user memory root.
 * @param userRoot - the user memory root.
 * @returns the ledger file path.
 */
declare function extractionLedgerPath(userRoot: string): string;
//#endregion
//#region src/memory/llm-extractor.d.ts
/**
 * The model route this adapter calls.
 *
 * Declared locally rather than imported from `@deepseek-ai/dsh-agent`: pulling
 * that package's types into this program also pulls
 * `@deepseek-ai/dsh-session-projection`, whose `declare module` augmentation of
 * Cordis `Context` collides with the ambient declaration the #116 suite makes.
 * Only these three fields are read, so the local shape is the honest one.
 */
interface ExtractionRoute {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string | undefined;
}
/** Purpose stamped on extraction requests so adapters can mark them as auxiliary. */
declare const EXTRACTION_PURPOSE = "dsh-memory-extraction";
/** The slice of the LLM service this adapter uses. */
interface LlmStreamLike {
  stream(options: {
    provider: string;
    model: string;
    messages: readonly {
      role: 'user';
      content: readonly {
        type: 'text';
        text: string;
      }[];
    }[];
    system?: string;
    maxTokens?: number;
    purpose?: string;
    signal?: AbortSignal;
  }): AsyncIterable<{
    type: string;
    text?: string;
  }>;
}
/** Options for {@link LlmExtractor}. */
interface LlmExtractorOptions {
  /** The service, read through the Agent's own scoped context. */
  readonly llm: LlmStreamLike;
  /**
   * The route to call. A cancelled or unselected session yields `undefined`,
   * and the extractor then declines rather than guessing a provider.
   */
  readonly selection: () => Readonly<ExtractionRoute> | undefined;
  /** Hard output cap; a runaway reply must not become a long bill. */
  readonly maxTokens?: number;
}
/**
 * An {@link ExtractorModel} backed by the real LLM runtime.
 */
declare class LlmExtractor implements ExtractorModel {
  #private;
  constructor(options: LlmExtractorOptions);
  /**
   * Ask the model, returning only its text.
   * @param input - system prompt, user prompt, and cancellation.
   * @returns concatenated text deltas.
   * @throws when there is no route to call.
   */
  complete(input: {
    system: string;
    user: string;
    maxTokens: number;
    signal?: AbortSignal;
  }): Promise<string>;
}
//#endregion
//#region src/memory/status-path.d.ts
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
declare const MEMORY_STATUS_PATH = "/plugins/dsh-workbuddy-connect/memory";
/**
 * The header the route authenticates a write with.
 *
 * Named here because both halves need the same literal: the route reads it and
 * the card must send it. A card that saved without it was refused with `403
 * invalid-memory-key`, which reads like the Hindsight endpoint failing while
 * nothing ever left the browser.
 */
declare const MEMORY_KEY_HEADER = "X-WorkBuddy-Probe-Key";
/**
 * Headers for one write to {@link MEMORY_STATUS_PATH}.
 *
 * The key is minted per process and handed out only by the read, so a save
 * that never read the document has nothing to send — that is a refusal from
 * this side, not a remote failure.
 * @param key - the key from the status document, absent before the first read.
 * @returns the headers to send.
 */
declare function memoryWriteHeaders(key: string | undefined): Record<string, string>;
/** The four switches, as the card and the route both name them. */
type MemoryCardField = 'enabled' | 'hotMemoryEnabled' | 'coldMemoryEnabled' | 'autoExtractionEnabled';
/** The configured state the card renders. */
interface MemoryCardConfig {
  enabled: boolean;
  hotMemoryEnabled: boolean;
  coldMemoryEnabled: boolean;
  autoExtractionEnabled: boolean;
  /** Hindsight base URL, absent until the user sets one. */
  hindsightUrl?: string;
  /** Hindsight bank id in effect. */
  hindsightBankId?: string;
  /** This machine's name; not a storage scope, and tagged only on machine-bound facts. */
  machine?: string;
}
/** The files the memory row is actually writing to. */
interface MemoryCardPaths {
  /** `<DSH home>/memory` — the user scope lives here. */
  userMemory: string;
  /** `<project>/.dsh/memory`, absent when the session's directory has no project. */
  projectMemory?: string;
  /**
   * Whether Git would commit the project memory directory. `undefined` means
   * "not a Git work tree here", which is not a warning.
   */
  projectUntracked?: boolean;
}
/** The document the card renders. */
interface MemoryCardStatus {
  config: MemoryCardConfig;
  paths: MemoryCardPaths;
  /** How many turns the extraction ledger has met, for the "is it working" line. */
  extractionCount: number;
  /** Whether this profile lets the plugin persist configuration at all. */
  canSave: boolean;
}
/** One write the card can request. */
type MemoryCardUpdate = Partial<Record<MemoryCardField, boolean>> | {
  hindsightUrl: string;
  hindsightBankId: string;
};
/** Result of one write. */
interface MemoryCardSaveResult {
  saved: boolean;
  /** Why the write was refused, shown to the user verbatim. */
  detail?: string;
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
declare function isMemoryCardUpdate(value: unknown): value is MemoryCardUpdate;
//#endregion
//#region src/memory/plugin.d.ts
/** Stable Cordis plugin name for the memory row. */
declare const name = "memory-orchestrator";
/**
 * Section name carried inside the injected snapshot.
 *
 * No longer a registered prompt section — it names the contribution in the
 * message's `sections`, which is what the GUI renders as the row label.
 */
declare const MEMORY_SECTION_NAME = "memory:hot";
/** A logger shaped like the Cordis one, narrowed to what this plugin uses. */
interface MemoryLogger {
  warn(message: string): void;
  info(message: string): void;
}
/**
 * One memory message this session already committed.
 *
 * `seq` is the message's position in the session log, which is what decides
 * whether it is still visible: compaction shadows a range by appending a
 * replacement, so the log keeps the event while the surface drops it.
 */
interface SeenMemory {
  readonly seq: number;
  readonly text: string;
}
/**
 * Source kind stamped on every injected memory message.
 *
 * Load-bearing: the injection is recognised on later steps by matching this
 * kind against the session log, so a rename orphans every message already
 * written and the memory is injected again on the same turn.
 */
declare const MEMORY_SOURCE_KIND = "dsh-memory";
/** One model-facing message the pre-step hook hands back to the loop. */
interface InjectedMessage {
  readonly role: 'user';
  readonly content: readonly {
    readonly type: 'text';
    readonly text: string;
  }[];
  readonly source: {
    readonly kind: typeof MEMORY_SOURCE_KIND;
    readonly form: 'snapshot';
    readonly sections: readonly {
      readonly name: string;
      readonly text: string;
    }[];
  };
}
/**
 * Build the user-role message that carries hot memory.
 *
 * A section on the system prompt would be the shortest path, but the `pi`
 * preset declares its persona `complete: true`, and DSH restores a complete
 * section as the SOLE prompt section — every registered section is discarded
 * at assembly. A pre-step message survives that, and lands at the tail of the
 * conversation, so a change costs one message instead of the whole prefix.
 *
 * @param text - the rendered memory body, already wrapper-prefixed.
 * @returns the message to append to the step's admitted messages.
 */
declare function memoryMessage(text: string): InjectedMessage;
/** What the plugin exposes to its host. */
interface MemoryPlugin {
  /**
   * Handle `agent/created`: resolve the project and remember it for this Agent.
   *
   * Memory is no longer registered here. It is delivered per step by
   * {@link MemoryPlugin.onPreStep}, because a system-prompt section never
   * reaches the model in a preset that declares a `complete` persona.
   */
  onAgentCreated(sessionId: string, cwd: string): void;
  /**
   * Handle `agent/pre-step`: append hot memory for this step.
   *
   * A snapshot is injected only when the model cannot otherwise see the current
   * memory: nothing was ever injected, the visible snapshot is stale, or
   * compaction removed it from the surface. A merely changed file does NOT
   * justify a new copy — the model already watched that change happen in this
   * conversation, so re-sending the whole document spends tokens to tell it
   * something it knows. The turn where the change becomes invisible is the
   * moment memory earns its cost.
   * @param sessionId - the Agent proposing the step.
   * @param seen - memory messages this session committed, with positions.
   * @param surface - positions still visible to the model; when omitted, every
   *   committed message counts as visible (the conservative reading).
   * @returns the message to admit, or undefined when a usable snapshot is visible.
   */
  onPreStep(sessionId: string, seen: readonly SeenMemory[], surface?: ReadonlySet<number>): InjectedMessage | undefined;
  /** Handle `agent/turn-stopping`: classify the turn and, if warranted, extract. */
  onTurnStopping(sessionId: string, turnId: number, signals: TurnSignals, evidence: TurnSignals extends never ? never : Omit<TurnEvidence, 'sessionId' | 'turnId'>): Promise<void>;
  /** Handle `agent/disposed`: forget the tracked Agent. */
  onAgentDisposed(sessionId: string): void;
  /** Register the three model-facing tools. */
  registerTools(): void;
  /** Whether an Agent is currently tracked. */
  isTracked(sessionId: string): boolean;
}
/**
 * Whether the model can still see a previously injected snapshot.
 *
 * A committed memory message counts as visible when its position is still on
 * the surface. When the caller cannot name the surface, every committed message
 * counts: reporting "visible" costs at most one skipped refresh, while guessing
 * "gone" re-injects the whole document on every step.
 * @param seen - memory messages the session committed.
 * @param surface - positions still on the model-visible surface, when known.
 * @returns true when at least one snapshot remains visible.
 */
declare function hasVisibleSnapshot(seen: readonly SeenMemory[], surface?: ReadonlySet<number>): boolean;
/** Plugin configuration. Brain memory stays off until a user configures it. */
interface Config {
  /** Whether the memory row runs at all. */
  enabled?: boolean;
  /** Whether a new or resumed Agent receives hot memory automatically. */
  hotMemoryEnabled?: boolean;
  /**
   * Whether brain memory is available. Off by default: an upgrade must never
   * start sending conversation content to a remote service implicitly.
   *
   * The name is historical. Renaming the key would silently disable memory for
   * every profile that already sets it, so only the user-facing wording moved
   * to "knowledge base".
   */
  coldMemoryEnabled?: boolean;
  /** Whether a substantive completed turn triggers one bounded extraction. */
  autoExtractionEnabled?: boolean;
  /** Character budget for user hot memory. */
  userCharLimit?: number;
  /** Character budget for project hot memory. */
  projectCharLimit?: number;
  /** Hindsight base URL; required before brain memory works. */
  hindsightUrl?: string;
  /** Hindsight bank id; the shared `coding` bank by long-standing user policy. */
  hindsightBankId?: string;
  /**
   * This machine's name.
   *
   * A fallback for facts that genuinely are machine-bound: the extractor and
   * the model name a machine when it matters, and only then is a `machine:` tag
   * written.
   */
  machine?: string;
}
/**
 * Schema mirroring {@link Config}.
 *
 * The name is load-bearing: the loader validates a row's `config` against the
 * plugin's exported `Config` and nothing else. Under any other name the schema
 * is never applied, `apply()` receives `undefined`, and the row fails at its
 * first field read. `ConfigSchema` stays exported as the same object for
 * existing callers.
 */
declare const Config: z<Config>;
/** Back-compat alias: both names are the same schema object. */
declare const ConfigSchema: z<Config>;
/**
 * The card's configuration document, from the config this row is running under.
 * @param config - resolved plugin configuration.
 * @returns what the card renders.
 */
declare function cardConfig(config: Config): MemoryCardConfig;
/**
 * The files the row writes, for the card's "where is this going" lines.
 * @param env - environment carrying `DSH_HOME`.
 * @param cwd - the directory the memory row's host process is working in.
 * @returns both roots, and whether Git would commit the project one.
 */
declare function cardPaths(env: NodeJS.ProcessEnv, cwd?: string): MemoryCardPaths;
/**
 * Count the turns the extraction ledger has recorded.
 *
 * A missing ledger is zero — the ordinary state before the first extraction —
 * and an unreadable one is also zero: the card's line says "none yet", which is
 * true enough, and a broken state file must not blank the whole card.
 * @param userRoot - the user memory root.
 * @returns how many turns are recorded.
 */
declare function countExtractions(userRoot: string): Promise<number>;
/**
 * Persist one configuration change through DSH's own config editor.
 *
 * The profile patch belongs to the user, so this never edits it directly: the
 * editor keeps the rest of the file, validates the candidate, serializes the
 * write against other profile changes, and applies it through the normal Loader
 * path. A rejection comes back as a reason the card shows, never as a silent
 * success.
 * @param ctx - the memory row's context.
 * @param update - the fields to change.
 * @param running - the configuration this row is running under, used to fill in
 * whichever half of the endpoint the update leaves alone.
 * @returns `undefined` on success, or why the write was refused.
 */
declare function saveCardConfig(ctx: Context, update: MemoryCardUpdate, running: Config): Promise<string | undefined>;
/**
 * Cordis entry point.
 * @param ctx - the plugin context.
 * @param config - resolved plugin configuration.
 */
declare function apply(ctx: Context, config: Config): void;
/** The slice of the `agent/pre-step` payload this row reads. */
interface PreStepPayload {
  readonly agent: {
    readonly id: string;
    readonly session: TurnCollectorSession;
  };
  readonly messages: readonly StagedMessage[];
  readonly turn: number;
  readonly step: number;
  readonly signal: AbortSignal;
}
/** One message the loop already holds for this step. */
interface StagedMessage {
  readonly source?: {
    readonly kind?: string;
  } | undefined;
  readonly content?: unknown;
}
/** Whether the loop wants to enter the step, with the messages it will admit. */
type PreStepDecision = {
  readonly kind: 'reject';
} | {
  readonly kind: 'enter';
  readonly messages: readonly StagedMessage[];
  readonly startsRequestSeries?: true;
};
/**
 * Collect the memory messages this session has already been given.
 *
 * Read from the committed log rather than kept in a per-Agent field: DSH
 * replays history on resume, and a field would be empty after a restart and
 * re-inject memory the conversation already contains.
 *
 * A `user/message` event carries the message itself under `data` (`content`,
 * `source`, `role`, `id`) — NOT nested under `data.message`, which is how the
 * turn collector reads it. Reading the nested shape alone yields no text at
 * all, and the deduplication then never matches, so every step re-injects.
 * The position travels with the text because visibility, not content, decides
 * whether another copy is worth its tokens: compaction shadows a range by
 * appending a replacement, leaving the committed event in the log while
 * dropping it from the surface.
 * @param session - the Agent's session.
 * @returns every message this row produced, with its log position.
 */
declare function seenMemoryMessages(session: TurnCollectorSession): SeenMemory[];
/**
 * Append hot memory to one step, reporting failures without blocking the step.
 * @param agent - the Agent proposing the step.
 * @param plugin - the memory plugin.
 * @param payload - the pre-step payload.
 * @param next - the rest of the waterfall.
 * @param logger - diagnostic sink.
 * @returns the decision the loop should act on.
 */
declare function withHotMemory(agent: {
  readonly id: string;
}, plugin: MemoryPlugin, payload: PreStepPayload, next: () => Promise<PreStepDecision>, logger: MemoryLogger): Promise<PreStepDecision>;
/**
 * The slice of a Session this module reads.
 *
 * DSH's `Session` has no `events` array: the committed log is read through
 * `snapshotEvents()`, and every event keeps its payload under `data`. Both
 * facts matter here — reading a non-existent array silently yields an empty
 * turn, and an empty turn is never substantive, so automatic extraction would
 * never run.
 */
interface TurnCollectorSession {
  readonly header: {
    readonly cwd?: string;
  };
  snapshotEvents: () => readonly unknown[];
  /**
   * The model-visible surface, when the session exposes one.
   *
   * Compaction never deletes a committed event: it appends a replacement that
   * shadows a range, so `snapshotEvents()` keeps every message while this view
   * drops the shadowed ones. Memory reads both — the log for what was said, the
   * surface for what the model can still see.
   */
  readonly surface?: {
    readonly nodes: readonly number[];
  } | undefined;
}
/** The slice of an Agent this module reads while collecting a turn. */
interface TurnCollectorAgent {
  readonly session: TurnCollectorSession;
}
/**
 * Collect what one closing turn actually produced.
 *
 * The signal set is derived from the session log rather than from model
 * self-report: a turn "did work" when its successful tool calls include a
 * writer, or when the user stated a rule that the caller already flagged.
 *
 * A `tool/result` carries no tool name of its own — it names a `callId` that
 * the matching `tool/call` declared — so the call ids are collected in the
 * same pass. A result whose call event predates the snapshot is left unnamed
 * rather than guessed: an unnamed tool would be neither a writer nor
 * evidence of work.
 * @param agent - the closing Agent.
 * @param turn - the turn number about to close.
 * @returns signals plus the bounded evidence the extractor needs.
 */
declare function collectTurn(agent: TurnCollectorAgent, turn: number): Promise<{
  signals: TurnSignals;
  evidence: Omit<TurnEvidence, 'sessionId' | 'turnId'>;
}>;
//#endregion
//#region src/memory/status-route.d.ts
/** Mint the per-process control key. */
declare function createMemoryKey(): string;
/** What the route needs from the memory row. */
interface MemoryStatusRouteOptions {
  /** The configuration this row is running under, read live. */
  config: () => MemoryCardConfig;
  /** The files the row writes to, resolved for the current process. */
  paths: () => MemoryCardPaths;
  /** Turns the extraction ledger has recorded, or `undefined` when unreadable. */
  extractionCount: () => Promise<number>;
  /**
   * Persist a partial configuration. Resolves to `undefined` on success, or a
   * short reason the card shows verbatim. Absent when this profile cannot
   * persist plugin configuration at all.
   */
  save?: ((update: MemoryCardUpdate) => Promise<string | undefined>) | undefined;
}
/**
 * The route's handler, extracted so tests can mount it on a bare server with
 * a known key.
 * @param deps - row state and the save port.
 * @param key - the per-process control key.
 * @param options - `requireKey` is false for the read-only GET.
 * @returns the Node request handler.
 */
declare function memoryStatusHandler(deps: MemoryStatusRouteOptions, key: string): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
/**
 * Mount the memory route on an optional webServer context.
 * @param ctx - the webServer-carrying context.
 * @param deps - row state and the save port.
 * @param key - the per-process control key.
 */
declare function registerMemoryStatusRoute(ctx: Context, deps: MemoryStatusRouteOptions, key: string): void;
//#endregion
//#region src/memory/project-identity.d.ts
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
/** Directory under the project root holding its memory. */
declare const PROJECT_MEMORY_DIR: string;
/**
 * Resolve the root that owns project memory for a working directory.
 *
 * Inside a Git repository this is the main working tree, so a subdirectory and
 * a linked worktree both resolve to one project. Outside Git it is the
 * directory itself.
 * @param cwd - the session's working directory.
 * @returns the canonical project root.
 */
declare function resolveProjectRoot(cwd: string): string;
/**
 * Ask Git whether a path is excluded from version control.
 *
 * Uses the caller's own Git configuration, so `.gitignore`, `.git/info/exclude`,
 * and a global excludes file all count.
 * @param path - the path to test; need not exist.
 * @param cwd - a directory inside the repository.
 * @returns true when Git would ignore the path, false otherwise.
 */
declare function isGitIgnored(path: string, cwd: string): boolean;
/**
 * Whether the directory is inside a Git working tree at all.
 * @param cwd - directory to test.
 * @returns true inside a work tree.
 */
declare function isInsideGitWorkTree(cwd: string): boolean;
/**
 * Compose the actionable hint shown when project memory is untracked.
 * @param memoryDir - absolute memory directory.
 * @returns one line the user can act on.
 */
declare function ignoreHint(memoryDir: string): string;
//#endregion
//#region src/memory/hindsight-adapter.d.ts
/** Budget levels the service accepts. */
type RecallBudget = 'low' | 'mid' | 'high';
/** The bank used when the user names none; a long-standing user policy. */
declare const DEFAULT_HINDSIGHT_BANK = "coding";
/**
 * Reduce whatever the user pasted to the REST root.
 *
 * Two shapes arrive in practice. One is a base URL, possibly with a trailing
 * slash. The other is the MCP endpoint this same server also publishes
 * (`http://host:8888/mcp`): it reaches the same process but 404s every REST
 * path, because `/v1/...` below it is not a route. Both name the same service,
 * so the suffix is dropped instead of asking the user to notice the difference.
 *
 * An API path below the root (`.../v1/default/banks/coding`) is cut for the
 * same reason: the adapter appends its own path, and a kept prefix would double
 * it.
 * @param raw - the value from the configuration.
 * @returns the REST root, without a trailing slash.
 */
declare function normalizeHindsightUrl(raw: string): string;
/** Options for {@link probeHindsight}. */
interface ProbeOptions {
  /** Per-request timeout; short because this runs while the user waits. */
  readonly timeoutMs?: number;
  /** Injected fetch, for tests. */
  readonly fetch?: typeof fetch;
}
/**
 * Ask the service whether it is there and knows the bank.
 *
 * Configuration used to be saved unverified, so an unreachable endpoint or a
 * misspelled bank surfaced much later as a recall that silently returned
 * nothing. The bank's own stats route answers both questions at once: 200 means
 * reachable and the bank exists, 404 means the bank does not, and anything else
 * is the endpoint's own answer.
 *
 * The reason is returned rather than thrown: the caller shows it verbatim and
 * refuses the save, which is the only moment the user is still looking.
 * @param baseUrl - REST root, as {@link normalizeHindsightUrl} returns it.
 * @param bankId - the bank to look up.
 * @param options - timeout and injected fetch.
 * @returns `undefined` when the endpoint is usable, or why it is not.
 */
declare function probeHindsight(baseUrl: string, bankId: string, options?: ProbeOptions): Promise<string | undefined>;
/** Options for {@link HindsightAdapter}. */
interface HindsightAdapterOptions {
  /** Service base URL, without a trailing slash. */
  readonly baseUrl: string;
  /** Knowledge bank id. */
  readonly bankId: string;
  /** Optional bearer token; never logged. */
  readonly token?: string | undefined;
  /** Machine name attached to facts that differ per machine. */
  readonly machine?: string | undefined;
  /**
   * Stable project key attached to every non-user fact.
   *
   * A repository directory name, not a path: see {@link brainTags}.
   */
  readonly projectId?: string | undefined;
  /** Per-request timeout. */
  readonly timeoutMs?: number;
  /** Injected fetch, for tests. */
  readonly fetch?: typeof fetch;
}
/**
 * Build the tag set written with every brain fact.
 *
 * The bank is one shared knowledge base, so a fact has to carry the provenance
 * a later answer needs: which writer, which scope, which project, which
 * machine. A tag is only added when the value genuinely exists — a session
 * outside any project must not claim `project:undefined`.
 *
 * `project:` is the repository's directory name, not its absolute path. The
 * path differs per machine and moves with the repo, so it would split one
 * project's facts into two unrelated groups; the name survives both. Two
 * different repos sharing a directory name is the accepted cost — the machine
 * and the fact text still tell them apart.
 *
 * The project tag is attached regardless of scope. A brain fact is the only
 * kind that reaches the service, and "which project decided this" is exactly
 * what a recall across projects needs to know.
 *
 * The machine tag is the opposite: it is attached only when the fact really is
 * bound to one machine. Stamping every fact with the writer's host name made a
 * general convention read as machine-specific, so the model hedged about a rule
 * that holds everywhere — the tag now answers "is this true only there?", not
 * "where was this typed?".
 * @param input - the fact being written.
 * @param adapter - defaults from configuration.
 * @returns the tags to attach.
 */
declare function brainTags(input: {
  scope: string;
  kind: string;
  machine?: string | undefined;
}, adapter: {
  machine?: string | undefined;
  projectId?: string | undefined;
}): string[];
/**
 * The Hindsight-backed cold-memory port.
 */
declare class HindsightAdapter implements BrainMemoryPort {
  #private;
  constructor(options: HindsightAdapterOptions);
  /**
   * Recall facts from the bank.
   *
   * Unfiltered by design. The bank is one shared knowledge base — this plugin,
   * MCP clients and other harnesses all write into it — so the bank id already
   * is the scope and any tag filter would hide facts whose tags another writer
   * chose. A filter also has to agree with the write side, and the previous
   * pair did not: writes stamped `scope:brain` while the query asked for
   * `scope:user`/`scope:project`, so recall silently returned nothing against a
   * bank holding dozens of facts.
   *
   * Narrowing is the model's job, and the tags on each hit are what it decides
   * with.
   * @param input - query, budget, and token cap.
   * @returns deduplicated hits.
   */
  recall(input: {
    query: string;
    budget: RecallBudget;
    maxTokens: number;
  }): Promise<readonly BrainMemoryHit[]>;
  /**
   * Submit one fact for extraction and storage.
   * @param input - the fact, its scope, and an optional evidence line.
   * @returns whether the service accepted the submission.
   */
  retain(input: {
    text: string;
    scope: string;
    kind: string;
    machine?: string;
    evidence?: string;
  }): Promise<{
    accepted: boolean;
    detail: string;
  }>;
  /**
   * Invalidate one entry in the bank (soft-delete: excluded from recall).
   *
   * Resolution mirrors hot memory's `locateEntry`: an exact text hit wins, a
   * unique prefix is accepted, anything else is reported with candidates
   * instead of guessed. An `id` skips the search entirely — it is the only
   * unambiguous address, which is why an ambiguous result carries ids.
   *
   * Observations are derived and cannot be curated directly, so an observation
   * is resolved through its source facts: exactly one source is invalidated,
   * several are reported as candidates.
   * @param input - `id` wins over `match`; `section` is accepted for symmetry with hot memory and ignored here.
   * @returns the outcome; HTTP failures are reported as `rejected`.
   */
  invalidate(input: {
    match?: string;
    id?: string;
    section?: string;
  }): Promise<BrainInvalidateOutcome>;
  /**
   * Rewrite one entry's text in the bank.
   *
   * Same addressing as {@link invalidate}: an exact text hit wins, a unique
   * prefix is accepted, an `id` skips the search. Observations are derived and
   * cannot be curated directly, so an observation is resolved through its
   * source facts. The PATCH body is `{ text }` — Hindsight's
   * UpdateMemoryRequest re-embeds the memory and drops its derived
   * observations.
   * @param input - `id` wins over `match`; `text` is the replacement.
   * @returns the outcome; HTTP failures are reported as `rejected`.
   */
  patch(input: {
    match?: string;
    id?: string;
    text: string;
  }): Promise<BrainPatchOutcome>;
}
//#endregion
//#region src/memory/session-history.d.ts
/** The slice of `ctx.sessionQuery` this adapter uses. */
interface SessionQueryLike {
  searchSessions(request: {
    query: string;
    limit?: number;
  }): Promise<{
    items: readonly {
      header: {
        id: string;
        createdAt: number;
      };
      bestMatch: {
        snippet: string;
      };
    }[];
  }>;
  readEvent(request: {
    sessionId: string;
    seq: number;
    before?: number;
    after?: number;
  }): Promise<{
    events: readonly unknown[];
    target: unknown;
  }>;
  filterEvents?(sessionId: string, filters: readonly unknown[]): Promise<readonly {
    seq: number;
    type: string;
  }[]>;
  listSessions?(): Promise<readonly {
    header: {
      id: string;
      createdAt: number;
      cwd?: string;
    };
  }[]>;
}
/** Options for {@link SessionHistoryAdapter}. */
interface SessionHistoryOptions {
  /** Maximum excerpt characters relayed per hit. */
  readonly excerptLimit?: number;
  /** Maximum events relayed per window read. */
  readonly windowLimit?: number;
}
/**
 * Read the serialized text of an arbitrary session event.
 *
 * Session events carry message content in several shapes; this walks the value
 * defensively and returns whatever readable text it finds, bounded by `limit`.
 * @param event - one event.
 * @param limit - maximum characters.
 * @returns readable text, or an empty string.
 */
declare function eventText(event: unknown, limit: number): string;
/**
 * The DSH-backed history port.
 */
declare class SessionHistoryAdapter implements HistoryPort {
  #private;
  constructor(query: SessionQueryLike, options?: SessionHistoryOptions);
  /**
   * Find the sessions that mention a query.
   * @param input - query and page size.
   * @returns bounded session hits.
   */
  search(input: {
    query: string;
    limit: number;
  }): Promise<{
    sessionId: string;
    createdAt: string;
    excerpt: string;
  }[]>;
  /**
   * Read a bounded window of one session around an event.
   * @param input - session, target seq, and window size.
   * @returns the events found, with readable text.
   */
  read(input: {
    sessionId: string;
    before: number;
    after: number;
  }): Promise<{
    seq: number;
    type: string;
    text: string;
  }[]>;
}
//#endregion
export { AGENT_SECTION, Config, ConfigSchema, DEFAULT_HINDSIGHT_BANK, DEFAULT_JOURNAL_CHAR_BUDGET, DEFAULT_JOURNAL_RETENTION_DAYS, DEFAULT_PROJECT_CHAR_LIMIT, DEFAULT_USER_CHAR_LIMIT, EMPTY_MEMORY_DOCUMENT, EXTRACTION_POLICY_VERSION, EXTRACTION_PURPOSE, ExtractionLedger, type ExtractionRecord, ExtractionRunner, type ExtractionState, HindsightAdapter, HotStore, type HotStoreOptions, type InjectedMessage, JOURNAL_DIR_NAME, JOURNAL_ENTRY_CHAR_LIMIT, type JournalDay, type JournalEntry, type JournalIndex, type JournalQuery, type JournalReadResult, LlmExtractor, MEMORY_KEY_HEADER, MEMORY_SECTION_NAME, MEMORY_SOURCE_KIND, MEMORY_STATUS_PATH, type MemoryCandidate, type MemoryCardConfig, type MemoryCardField, type MemoryCardPaths, type MemoryCardSaveResult, type MemoryCardStatus, type MemoryCardUpdate, type MemoryDocument, type MemoryEntry, type MemoryOperation, type MemoryScope, type MemorySection, type MemorySnapshot, type MemoryStatusRouteOptions, type MemoryWriteResult, PROJECT_MEMORY_DIR, type PreStepDecision, type PreStepPayload, type SeenMemory, SessionHistoryAdapter, type StagedMessage, type TurnCollectorAgent, type TurnCollectorSession, type TurnEvidence, type TurnSignals, appendEntry, appendJournal, apply, brainTags, cardConfig, cardPaths, classifySection, collectTurn, countExtractions, createMemoryKey, entryText, eventText, extractionKey, extractionLedgerPath, hasVisibleSnapshot, ignoreHint, isGitIgnored, isInsideGitWorkTree, isJournalFile, isMemoryCardUpdate, isSubstantive, journalDate, journalDirFor, journalFilePath, journalIndexSync, listJournalDates, memoryFilePathFor, memoryJournalTool, memoryMessage, memoryRecallTool, memoryStatusHandler, memoryUpdateTool, memoryWriteHeaders, name, normalizeHindsightUrl, parseCandidates, parseMemoryDocument, patchEntry, probeHindsight, protectedSections, readJournal, readMachineName, registerMemoryStatusRoute, registerMemoryTools, removeEntry, renderHotMemory, renderJournalEntry, renderMemoryDocument, resolveProjectRoot, retireJournalDays, saveCardConfig, seenMemoryMessages, sessionSearchTool, splitJournalEntries, supersedeEntry, visibleText, withHotMemory };