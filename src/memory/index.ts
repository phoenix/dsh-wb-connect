/**
 * Public entry for the memory orchestrator subpath plugin.
 *
 * Kept as its own export so the profile can mount it as an independent Cordis
 * row: `llm-workbuddy` and `memory-orchestrator` start and fail separately.
 *
 * @module dsh-workbuddy-connect/memory
 */

export { apply, name, Config, ConfigSchema, cardConfig, cardPaths, collectTurn, countExtractions, saveCardConfig } from './plugin.ts'
export { MEMORY_SECTION_NAME, MEMORY_SOURCE_KIND, hasVisibleSnapshot, memoryMessage, seenMemoryMessages, withHotMemory } from './plugin.ts'
export type {
  InjectedMessage,
  PreStepDecision,
  PreStepPayload,
  SeenMemory,
  StagedMessage,
  TurnCollectorAgent,
  TurnCollectorSession,
} from './plugin.ts'
export { MEMORY_KEY_HEADER, MEMORY_STATUS_PATH, isMemoryCardUpdate, memoryWriteHeaders } from './status-path.ts'
export type {
  MemoryCardConfig,
  MemoryCardField,
  MemoryCardPaths,
  MemoryCardSaveResult,
  MemoryCardStatus,
  MemoryCardUpdate,
} from './status-path.ts'
export {
  createMemoryKey,
  memoryStatusHandler,
  registerMemoryStatusRoute,
  type MemoryStatusRouteOptions,
} from './status-route.ts'
export {
  HotStore,
  DEFAULT_PROJECT_CHAR_LIMIT,
  DEFAULT_USER_CHAR_LIMIT,
  memoryFilePathFor,
  readMachineName,
  renderHotMemory,
  type HotStoreOptions,
  type MemoryOperation,
  type MemoryScope,
  type MemorySnapshot,
  type MemoryWriteResult,
} from './hot-store.ts'
export {
  AGENT_SECTION,
  appendEntry,
  classifySection,
  entryText,
  parseMemoryDocument,
  patchEntry,
  protectedSections,
  removeEntry,
  renderMemoryDocument,
  supersedeEntry,
  visibleText,
  EMPTY_MEMORY_DOCUMENT,
  type MemoryDocument,
  type MemoryEntry,
  type MemorySection,
} from './document.ts'
export {
  PROJECT_MEMORY_DIR,
  ignoreHint,
  isGitIgnored,
  isInsideGitWorkTree,
  resolveProjectRoot,
} from './project-identity.ts'
export {
  EXTRACTION_POLICY_VERSION,
  ExtractionLedger,
  ExtractionRunner,
  extractionKey,
  extractionLedgerPath,
  isSubstantive,
  parseCandidates,
  type ExtractionRecord,
  type ExtractionState,
  type MemoryCandidate,
  type TurnEvidence,
  type TurnSignals,
} from './extraction.ts'
export {
  DEFAULT_HINDSIGHT_BANK,
  HindsightAdapter,
  brainTags,
  normalizeHindsightUrl,
  probeHindsight,
} from './hindsight-adapter.ts'
export { SessionHistoryAdapter, eventText } from './session-history.ts'
export { EXTRACTION_PURPOSE, LlmExtractor } from './llm-extractor.ts'
export {
  DEFAULT_JOURNAL_CHAR_BUDGET,
  DEFAULT_JOURNAL_RETENTION_DAYS,
  JOURNAL_ENTRY_CHAR_LIMIT,
  JOURNAL_DIR_NAME,
  appendJournal,
  isJournalFile,
  journalDate,
  journalDirFor,
  journalFilePath,
  journalIndexSync,
  listJournalDates,
  readJournal,
  renderJournalEntry,
  retireJournalDays,
  splitJournalEntries,
  type JournalDay,
  type JournalEntry,
  type JournalIndex,
  type JournalQuery,
  type JournalReadResult,
} from './journal.ts'
export { memoryJournalTool, memoryRecallTool, memoryUpdateTool, registerMemoryTools, sessionSearchTool } from './tools.ts'
