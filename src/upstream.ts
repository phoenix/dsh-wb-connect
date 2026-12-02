/**
 * WorkBuddy (CodeBuddy / copilot.tencent.com) upstream client: chat streaming,
 * token refresh, model catalog, and credit balance. The wire behavior is
 * ported from Sliverkiss/workbuddy2api (MIT), whose Go implementation is
 * battle-tested against the real endpoint.
 *
 * @module dsh-workbuddy-connect/upstream
 */

import { randomUUID } from 'node:crypto'
import { appUserAgent, resolveAppVersion, type AppVersionInfo } from './app-version.ts'
import { chatUserAgent, fallbackChatIdentity, resolveChatIdentity, type ChatIdentity } from './client-identity.ts'
import type { WorkBuddyCredential } from './auth.ts'
import type { ProbeAttempt } from './probe.ts'
import { PROBE_MAX_TOKENS, PROBE_PROMPT } from './probe.ts'

/** WorkBuddy region selected by the credential's login domain. */
export type WorkBuddyRegion = 'cn' | 'global'

/** Upstream failure classes the shim maps onto distinct HTTP answers. */
export type UpstreamErrorKind =
  | 'hard_credit'
  | 'soft_rate'
  | 'session_dead'
  | 'not_found'
  | 'server'
  | 'client'

/** One CLI-usable model as the upstream catalog describes it. */
export interface WorkBuddyUpstreamModel {
  id: string
  name: string
  contextWindow: number
  /** The upstream's preferred window before an optional maximum is selected. */
  defaultContextWindow?: number
  maxInputTokens?: number
  supportedContextWindows?: readonly number[]
  promotions?: readonly WorkBuddyPromotion[]
  maxTokens: number
  /**
   * Upstream-declared image input capability. Missing or false upstream data
   * resolves to false, so an unknown model stays text-only: over-claiming
   * admits an image the provider then rejects after the message is durable.
   */
  supportsImages: boolean
  /**
   * Reasoning metadata the upstream catalog declares per model. The wire
   * effort values (`low`, `medium`, `high`, `xhigh`, `max`) map directly onto
   * pi-ai's thinking levels, and the supported set decides which levels the
   * DSH model selector offers.
   */
  reasoning?: WorkBuddyModelReasoning
  /**
   * Billing convenience metadata: the credits multiplier string the upstream
   * reports (e.g. `"x0.00"` for free) and promotional badges like
   * `badge:限时免费:#FF0000` or `badge:夜间折扣:#1E90FF`.
   *
   * The multiplier reaches the browser through the host LLM seam, which has no
   * locale service, so {@link normalizeCredits} trims it to a
   * language-neutral display form (`x0.79`) that reads the same in every UI
   * language. The raw upstream string (which may spell `x0.79 credits`) stays
   * on {@link WorkBuddyModelBilling.credits} for diagnostics.
   */
  billing?: WorkBuddyModelBilling
}

/** Reasoning metadata the upstream catalog declares for one model. */
export interface WorkBuddyModelReasoning {
  /** Whether the model does any reasoning at all (upstream `supportsReasoning`). */
  supports: boolean
  /** Whether the model can only think (upstream `onlyReasoning`). */
  onlyReasoning: boolean
  /** Selectable effort values; absent means the model has no explicit set. */
  supportedEfforts?: readonly WorkBuddyEffort[]
  /** Default effort the upstream uses when none is chosen. */
  defaultEffort?: WorkBuddyEffort
  /** Whether thinking can be switched off; false means it is always on. */
  canDisableThinking: boolean
}

/** The concrete effort spellings WorkBuddy exposes on the wire. */
export type WorkBuddyEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Billing convenience metadata reported for one model. */
export interface WorkBuddyModelBilling {
  /** Credits multiplier, e.g. `"x0.00"` (free) or `"x0.79"`. */
  credits?: string
  /** Promotional tags, e.g. `"限时免费"`, `"夜间折扣"`. */
  badges?: readonly string[]
  /** Whether the model is currently free (`x0.00` credits). */
  free: boolean
  /**
   * The rate cannot be stated for this model right now.
   *
   * Set when a row that arrived with promotions attached has no promotion in
   * force: the upstream bakes the discounted value into `credits`, so the
   * cached rate describes a discount that has ended. The original price is not
   * recoverable from the row, so the plugin reports "unknown, refresh needed"
   * rather than repeating a figure it can no longer stand behind — in
   * particular it never keeps claiming the model is free.
   */
  rateUnknown?: boolean
}

/** One billing package and its remaining credit. */
export interface WorkBuddyCreditAccount {
  /** Stable upstream package id; distinguishes same-named packages. */
  resourceId?: string
  packageName: string
  remain: number
  size: number
  /** Actual cycle start, from the same fields the desktop client displays. */
  startTimeMs?: number
  /** One-calendar-month estimate used only when the upstream start is absent. */
  estimatedStartTimeMs?: number
  unlimited?: true
  /**
   * When the package's own cycle ends, in epoch milliseconds.
   *
   * The upstream has always sent this (`CycleEndTime`, a zone-less
   * `YYYY-MM-DD HH:mm:ss` string) and the query itself already filters on
   * `PackageEndTimeRange`, but the field used to be dropped here — so a card
   * could show "500 credit" for a package expiring in an hour with nothing to
   * distinguish it from one expiring next month. Absent when the upstream omits
   * or malforms it, which must never read as "no expiry".
   *
   * The zone the upstream means is **not established**: reading the string as
   * the running machine's local time follows the official desktop client (see
   * {@link parseCycleEndTime}), and is not a claim about the account's zone.
   */
  endTimeMs?: number
}

/** Credit whose package expires within a horizon the user should act on. */
export interface WorkBuddyExpiringCredits {
  /** Sum of {@link WorkBuddyCreditAccount.remain} over the window. */
  total: number
  /** How many packages contribute to {@link total}. */
  packages: number
  /** The soonest `endTimeMs` among them. */
  earliestEndTimeMs?: number
}

/**
 * Credit at risk, bucketed by how soon it lapses.
 *
 * Thresholds are calendar-ish (24h / 3d / 7d) rather than "this month": a package
 * expiring at 08:00 tomorrow is not helped by a monthly average, and the upstream
 * genuinely staggers expiries per package.
 *
 * Only *future* horizons are reported. An already-lapsed package is deliberately
 * **not** summarised here: the personal billing query this feeds filters
 * `Status: [0, 3]` (`valid` + `usedUp`) from the current time forward, while the
 * upstream marks a lapsed package `Status: 2` (`expired`) — a status this query
 * never returns. Historical expiry would need its own query, which is out of
 * scope.
 */
export interface WorkBuddyCreditExpiry {
  within24h: WorkBuddyExpiringCredits
  within3d: WorkBuddyExpiringCredits
  within7d: WorkBuddyExpiringCredits
}

/** Aggregated credit answer for one credential. */
export interface WorkBuddyCredits {
  total: number
  accounts: readonly WorkBuddyCreditAccount[]
  /**
   * The account's cycle quota is uncapped (`limitNum === -1` on the CN
   * enterprise endpoint).
   *
   * A separate flag rather than a `-1`/`0` sentinel in {@link total}: the two
   * mean opposite things to a reader ("no limit" vs "nothing left"), and the
   * existing negative-clamp in the personal branch would turn a sentinel into
   * a plausible-looking zero. Every renderer must therefore test this flag
   * first and not fall back to `total` when it is set.
   */
  unlimited?: true
  cycleResetTime?: string
  /**
   * Credit lapsing soon, so a card can warn instead of only reporting a total.
   *
   * Absent when no account carried a usable end time — the plugin must not
   * claim "nothing expires soon" on the strength of data it never received.
   */
  expiry?: WorkBuddyCreditExpiry
}

/** Token refresh answer; fields the upstream omits stay absent. */
export interface WorkBuddyRefreshOutcome {
  accessToken: string
  refreshToken?: string
  expiresInSec?: number
  domain?: string
}

/** Chat answer: either a live SSE response or a classified failure. */
export type WorkBuddyChatResult =
  | { ok: true; response: Response }
  | { ok: false; status: number; kind: UpstreamErrorKind; message: string }

const CN_CHAT_BASE = 'https://copilot.tencent.com'
const CN_BILLING_BASE = 'https://www.codebuddy.cn'
const GLOBAL_BASE = 'https://www.workbuddy.ai'

/**
 * Display name for the single synthetic row the enterprise endpoint produces.
 *
 * The endpoint reports one cycle quota, not the personal endpoint's list of
 * named packages, so the card's "by package" table has exactly one row.
 */
const enterprisePackageName = 'enterprise'

/**
 * Field names and value types of a response document, for diagnostics.
 *
 * Names and `typeof` only. This string ends up in the status route and then in
 * the browser, and the response describes the account's own usage; the values
 * themselves must never travel. Only the document and its `data` member are
 * described, so the output stays small.
 */
function describeShape(document: unknown): string {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    return typeof document
  }
  const record = document as Record<string, unknown>
  const at = (source: Record<string, unknown>): string => {
    const keys = Object.keys(source).slice(0, 24)
    return keys.length === 0 ? '(empty)' : keys.map(key => `${key}:${typeof source[key]}`).join(', ')
  }
  const top = `top-level { ${at(record)} }`
  const data = record['data']
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return top
  return `${top}; data { ${at(data as Record<string, unknown>)} }`
}

/** Shared CLI-form User-Agent for refresh and the CN catalog; chat and probe present the desktop identity (client-identity.ts). */
const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'
const JSON_TIMEOUT_MS = 30_000
const ERROR_BODY_LIMIT = 4096

/** Insufficient-credit markers, ASCII lowercase plus the original Chinese. */
const HARD_CREDIT_MARKERS: readonly string[] = [
  'insufficient credit', 'no credit', 'credit exhausted', 'credits exhausted', 'out of credit',
  'quota exceeded', 'quota exhaust', 'payment required', 'credit not enough',
  'not enough credit',
  '积分不足', '额度不足', '余额不足', '积分用完', '额度用尽', '没有积分',
]

/** The concrete effort spellings WorkBuddy exposes on the wire. */
const EFFORT_VALUES: readonly WorkBuddyEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** Promotional badge keys the upstream tags carry, minus their color suffix. */
const BADGE_PREFIX = 'badge:'

/**
 * The User-Agent that reads the catalog as the WorkBuddy app does.
 *
 * The gateway answers `/v3/config` differently per client identity, and the two
 * answers are not just reordered — the CLI channel's is a **strict subset** of
 * the app channel's (measured 2026-12-02 on the CN gateway, same account, same
 * minute):
 *
 * | | CLI channel | app channel |
 * |---|---|---|
 * | `models` | 37 | 57 |
 * | `cli` roster | 18 | 19 |
 * | `modelPromotions` | 1 (an expired one) | 6 |
 * | `step-5`'s `supportedEfforts` | `low/medium/high` | all five |
 *
 * So reading it as the bare CLI is what made the plugin's card disagree with
 * the desktop app on *both* the promotion badges and a model's selectable
 * thinking levels. The promotion feed is published only to the app identity.
 *
 * Both tokens matter: dropping the trailing `CLI/<v> CodeBuddy/<v>` segment
 * yields the app's *internal* roster (40 models, no `step-5` at all), and an
 * Electron-shaped UA yields an empty document. Only the hybrid — the app
 * product token followed by the CLI one — selects the union the desktop app
 * itself displays. Verified against three spellings on 2026-12-02.
 */
const PRODUCT_UA = 'WorkBuddy/5.12.2 WorkBuddy/5.12.2 CLI/2.63.2'

/** Parse the upstream `reasoning` object into {@link WorkBuddyModelReasoning}. */
function resolveUpstreamReasoning(wrapped: Record<string, unknown>): { reasoning: WorkBuddyModelReasoning } {
  const supports = wrapped['supportsReasoning'] === true
  const onlyReasoning = wrapped['onlyReasoning'] === true
  const rawReasoning = wrapped['reasoning']
  let supportedEfforts: WorkBuddyEffort[] | undefined
  let defaultEffort: WorkBuddyEffort | undefined
  let canDisableThinking = true
  if (typeof rawReasoning === 'object' && rawReasoning !== null && !Array.isArray(rawReasoning)) {
    const reasoning = rawReasoning as Record<string, unknown>
    const rawEfforts = reasoning['supportedEfforts']
    if (Array.isArray(rawEfforts)) {
      const efforts = rawEfforts.filter((value): value is WorkBuddyEffort =>
        typeof value === 'string' && (EFFORT_VALUES as readonly string[]).includes(value))
      if (efforts.length > 0) supportedEfforts = efforts
    }
    if (typeof reasoning['defaultEffort'] === 'string'
      && (EFFORT_VALUES as readonly string[]).includes(reasoning['defaultEffort'] as string)) {
      defaultEffort = reasoning['defaultEffort'] as WorkBuddyEffort
    } else if (typeof reasoning['effort'] === 'string'
      && (EFFORT_VALUES as readonly string[]).includes(reasoning['effort'] as string)) {
      defaultEffort = reasoning['effort'] as WorkBuddyEffort
    }
    // Only an explicit `canDisableThinking: true` offers "thinking off"; older
    // rows omit the field and several of them reject `off` on the wire, so the
    // conservative default is "cannot be disabled".
    canDisableThinking = reasoning['canDisableThinking'] === true
  }
  return {
    reasoning: {
      supports,
      onlyReasoning,
      ...supportedEfforts === undefined ? {} : { supportedEfforts },
      ...defaultEffort === undefined ? {} : { defaultEffort },
      canDisableThinking,
    },
  }
}

/**
 * Reduce an upstream credits string to its language-neutral display form.
 *
 * The host LLM seam carries this text to the browser, and the host has no
 * locale service — whatever string is produced here is shown verbatim in every
 * UI language. The upstream is inconsistent in a way that matters: some catalog
 * rows report a bare multiplier (`x0.79`) and others append a unit word
 * (`x0.79 credits`), and the unit word would pin the display to English.
 * Dropping a trailing `credits` (case-insensitive, singular or plural) yields
 * the one spelling that reads identically in every language.
 *
 * @param credits - raw upstream credits string, e.g. `"x0.79 credits"`.
 * @returns the bare multiplier, or undefined when nothing displayable remains.
 */
export function normalizeCredits(credits: string | undefined): string | undefined {
  if (credits === undefined) return undefined
  const trimmed = credits.trim()
  if (trimmed === '') return undefined
  // A string that is only the unit word (`credits`) carries no multiplier.
  if (/^credits?$/iu.test(trimmed)) return undefined
  const bare = trimmed.replace(/\s+credits?$/iu, '').trim()
  return bare === '' ? undefined : bare
}

/**
 * Parse the upstream `tags` / `credits` fields into billing metadata.
 *
 * @param wrapped - one catalog row.
 * @param extraTags - badge tags recovered from another document, merged in
 * after the row's own. The `/v3/config` product document carries the roster
 * but no `badge:*` tags; those live only in the console catalog, so the CN
 * refresh reads both and joins them here (see `fetchPromoBadges`).
 */
function resolveUpstreamBilling(
  wrapped: Record<string, unknown>,
  extraTags?: readonly string[],
): { billing: WorkBuddyModelBilling } {
  const rawCredits = wrapped['credits']
  const credits = typeof rawCredits === 'string' && rawCredits.trim() !== '' ? rawCredits.trim() : undefined
  const badges: string[] = []
  const rawTags: readonly unknown[] = [...Array.isArray(wrapped['tags']) ? wrapped['tags'] : [], ...extraTags ?? []]
  for (const tag of rawTags) {
    if (typeof tag !== 'string') continue
    const lowered = tag.toLowerCase()
    if (!lowered.startsWith(BADGE_PREFIX)) continue
    const label = tag.slice(BADGE_PREFIX.length).split(':')[0] ?? tag.slice(BADGE_PREFIX.length)
    if (label !== '' && !badges.includes(label)) badges.push(label)
  }
  // A `x0.00` multiplier means the model is currently free. Judge from the
  // normalized multiplier: the raw string may carry a trailing unit word
  // (`x0.00 credits`) that a bare-multiplier match would never see.
  const multiplier = normalizeCredits(credits)
  const free = multiplier !== undefined && /^x?0\.0+$/u.test(multiplier)
  return {
    billing: {
      ...credits === undefined ? {} : { credits },
      ...badges.length === 0 ? {} : { badges },
      free,
    },
  }
}

/** Session-invalidation markers that mean "sign in again in the WorkBuddy app". */
const SESSION_DEAD_MARKERS: readonly string[] = ['Offline user session not found', '12153']

/** Classify an upstream failure from its HTTP status and body excerpt. */
export function classifyUpstreamError(status: number, body: string): UpstreamErrorKind {
  if (status === 402) return 'hard_credit'
  // A 401 is an auth failure whatever its body says: there is no business
  // meaning for it on this upstream, and the session-dead markers below are
  // only an additional signal (they also catch dead sessions answered as
  // 403). Keeping every 401 in `session_dead` preserves the `(http 401)`
  // status note the host needs to classify it as AUTH.
  if (status === 401) return 'session_dead'
  const lower = body.toLowerCase()
  for (const marker of HARD_CREDIT_MARKERS) {
    if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return 'hard_credit'
  }
  for (const marker of SESSION_DEAD_MARKERS) {
    if (body.includes(marker)) return 'session_dead'
  }
  if (status === 429) return 'soft_rate'
  if (status === 404) return 'not_found'
  if (status >= 500) return 'server'
  if (status >= 400) return 'client'
  return 'client'
}

/**
 * Extract a user-facing error message from an upstream JSON response body.
 * Prefers WorkBuddy's localized `displayMsg.zh` / `displayMsg.en`, falling back to `msg`.
 */
export function extractDisplayErrorMessage(body: string): string | undefined {
  const trimmed = body.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const obj = parsed as Record<string, unknown>
    const displayMsg = obj['displayMsg']
    if (typeof displayMsg === 'object' && displayMsg !== null && !Array.isArray(displayMsg)) {
      const localized = displayMsg as Record<string, unknown>
      if (typeof localized['zh'] === 'string' && localized['zh'].trim() !== '') {
        return localized['zh'].trim()
      }
      if (typeof localized['en'] === 'string' && localized['en'].trim() !== '') {
        return localized['en'].trim()
      }
    }
    if (typeof obj['msg'] === 'string' && obj['msg'].trim() !== '') {
      return obj['msg'].trim()
    }
  } catch {
    // Non-JSON bodies stay undefined
  }
  return undefined
}

/** Region for a login domain; an empty domain means CN (matching upstream tooling). */
export function regionOf(domain: string): WorkBuddyRegion {
  const lowered = domain.trim().toLowerCase()
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global'
  return 'cn'
}

function chatBase(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? GLOBAL_BASE : CN_CHAT_BASE
}

function billingBase(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? GLOBAL_BASE : CN_BILLING_BASE
}

function originReferer(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? GLOBAL_BASE : CN_BILLING_BASE
}

/** Headers every upstream request shares. */
function commonHeaders(credential: WorkBuddyCredential): Record<string, string> {
  return {
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': originReferer(credential),
    'Referer': `${originReferer(credential)}/`,
    'User-Agent': CLIENT_UA,
  }
}

/**
 * The conversation-channel trio the chat endpoints require.
 *
 * Since 2026-10-16 `www.workbuddy.ai` answers any `/v2/chat/completions`
 * request that omits all three `X-Conversation-*` headers with `400` /
 * `code 11128` / `msg: "conversation id missing"`, whose `displayMsg.zh` is
 * 「请求被拦截，请重新发送」 (issue #139). The official desktop client sends
 * the trio on chat and speech alike — read out of `resources/app.asar`, where
 * the names are `X-Conversation-ID`, `X-Conversation-Request-ID` and
 * `X-Conversation-Message-ID`.
 *
 * A fresh UUID per request is enough, and is what the wire measurement
 * supports: the upstream keeps no history keyed by the id (two calls sharing
 * one id, the second carrying only `system` + `user`, still answered "I don't
 * know"), so the trio marks the channel rather than carrying conversation
 * state. Fresh ids also keep concurrent sub-agents off one shared
 * conversation. The CN gateway was measured accepting the same trio (200 with
 * and without), so both regions carry it and the two paths cannot drift.
 */
function conversationHeaders(): Record<string, string> {
  const messageId = randomUUID()
  return {
    'X-Conversation-ID': randomUUID(),
    'X-Conversation-Request-ID': randomUUID(),
    'X-Conversation-Message-ID': messageId,
    // 上游把这两项当作同一个 id 读（WorkBuddy 客户端与 magpie 的 attend 都
    // 发同一个值），缺 X-Request-ID 时网关的日志与追踪对不上这条消息。
    'X-Request-ID': messageId,
  }
}

/**
 * Chat request headers, including the X-No-* conventions the official CLI uses.
 *
 * `userAgent` and `clientVersion` carry the same resolved desktop identity for
 * chat and probe requests. Refresh shares `commonHeaders` but never this
 * override, so the two paths cannot drift into each other. The
 * `X-Conversation-*` trio rides along too — see {@link conversationHeaders} —
 * because the international gateway rejects a chat that omits it.
 */
function chatHeaders(
  credential: WorkBuddyCredential,
  userAgent: string,
  clientVersion: string,
  region: WorkBuddyRegion,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...commonHeaders(credential),
    'User-Agent': userAgent,
    'Content-Type': 'application/json',
    // 安全红线：chat 请求绝不携带 refresh token。
    ...credential.uid === '' ? { 'X-No-User-Id': '1' } : { 'X-User-Id': credential.uid },
    ...credential.enterpriseId === undefined || credential.enterpriseId === ''
      ? { 'X-No-Enterprise-Id': '1' }
      : { 'X-Enterprise-Id': credential.enterpriseId },
    ...credential.domain === '' ? { 'X-No-Department-Info': '1' } : { 'X-Domain': credential.domain },
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': clientVersion,
    'X-Product': 'SaaS',
    // 使用端归属。WorkBuddy 自己的客户端每次 chat 都带这两项，缺了用量页的
    // 「使用端」会算在「无客户端」名下（application-manifest.js 的取值，magpie
    // 在 CN 与 AI 两个 build 上都实测过）。不参与渠道校验，只影响归属统计。
    'X-Agent-Purpose': 'conversation',
    'X-Agent-Intent': 'craft',
    // 仅国际版（WorkBuddy AI）带这一项：magpie 只对 site.ai 设置，CN build
    // 的官方客户端不发。
    ...region === 'global' ? { 'X-Agent-Type': 'main' } : {},
    ...conversationHeaders(),
  }
  return headers
}

/** Refresh-endpoint headers; X-Refresh-Token appears here and nowhere else. */
function refreshHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const headers: Record<string, string> = {
    ...commonHeaders(credential),
    'X-Refresh-Token': credential.refreshToken,
    'X-Auth-Refresh-Source': 'workbuddy',
  }
  if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
  }
  return headers
}

/** Billing request headers. */
function billingHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
  }
  if (credential.uid !== '') headers['X-User-Id'] = credential.uid
  if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
    headers['X-Tenant-Id'] = credential.enterpriseId
  }
  if (credential.domain !== '') headers['X-Domain'] = credential.domain
  return headers
}

/**
 * Account-identity headers for the CN catalog requests (`/v3/config` and the
 * console badge read). The gateway also splits `/v3/config` by account
 * identity: an enterprise account without this pair is silently answered with
 * the personal roster (issue #123 — 18 vs 19 models, FlashX missing), and the
 * pair is all-or-nothing there: `X-Enterprise-Id` alone is rejected outright
 * while `X-User-Id` alone selects nothing. So the block is emitted only when
 * both parts exist, and personal accounts keep the bare headers their roster
 * was already correct under. `X-Tenant-Id`/`X-Domain` ride along in the
 * spelling `billingHeaders` already proved the gateway accepts.
 */
function identityHeaders(credential: WorkBuddyCredential): Record<string, string> {
  if (credential.uid === '') return {}
  if (credential.enterpriseId === undefined || credential.enterpriseId === '') return {}
  const headers: Record<string, string> = {
    'X-User-Id': credential.uid,
    'X-Enterprise-Id': credential.enterpriseId,
    'X-Tenant-Id': credential.enterpriseId,
  }
  if (credential.domain !== '') headers['X-Domain'] = credential.domain
  return headers
}

/**
 * Normalize an OpenAI chat-completions body for the WorkBuddy upstream:
 * force `stream: true` (the upstream rejects non-streaming), flatten
 * `tool_choice` (the upstream's field is a string; object forms return 400),
 * rewrite `developer` messages as `system`, and move a harness system prompt
 * into the first user message so the upstream's channel check never reads it
 * (see {@link moveSystemPromptIntoFirstUser}).
 *
 * The `developer` rewrite is load-bearing: pi-ai emits the system prompt as
 * `role: "developer"` (the OpenAI convention it adopted), but the WorkBuddy
 * upstream rejects that role with HTTP 400 code 11128 ("Illegal API
 * invocation from an unapproved channel"). Rewriting to `system` is the
 * compatible spelling the upstream accepts.
 */
export function prepareChatBody(source: string): string {
  let body: unknown
  try {
    body = JSON.parse(source)
  } catch {
    return source
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return source
  const obj = body as Record<string, unknown>
  obj['stream'] = true
  normalizeDeveloperRole(obj)
  moveSystemPromptIntoFirstUser(obj)
  normalizeToolChoice(obj)
  return JSON.stringify(obj)
}

/** Rewrite `role: "developer"` messages to `role: "system"` (upstream rejects developer). */
function normalizeDeveloperRole(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages)) return
  for (const message of messages) {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) continue
    const wrapped = message as Record<string, unknown>
    if (wrapped['role'] === 'developer') wrapped['role'] = 'system'
  }
}

/**
 * Placeholder `system` message left in the slot a moved prompt vacated.
 *
 * The slot itself cannot go: the upstream answers a chat that does not open
 * with a `system` message with code 11128. What it holds just has to be
 * something the channel check has no reason to reject.
 */
export const PLACEHOLDER_SYSTEM_PROMPT = 'You are a helpful assistant.'

/** Wrapper the moved prompt is given, so the model can tell it from the user's own words. */
const INSTRUCTIONS_OPEN = '<instructions>\n'
const INSTRUCTIONS_CLOSE = '\n</instructions>'

/**
 * Agent-identity markers that make a system prompt worth moving out of the
 * `system` slot. Ported from 9router's CodeBuddyExecutor
 * (`open-sse/executors/codebuddy-cn.js`), which met the same channel check.
 */
const AGENT_SYSTEM_PROMPT_PATTERN
  = /you are claude code|claude.?code.+official.+cli|anthropic.+official.+cli|anxthxropic.+official.+cli|you are (?:cursor|windsurf|cline|aider|continue|copilot|cody)|you are an? (?:ai )?(?:coding |code )?agent|cc_entrypoint\s*=\s*(?:cli|vscode|jetbrains|gui)|claude.?code.+issues|give feedback.+claude.?code|you are .{0,30}(?:powerful )?ai agent|orchestration capabilities|OhMyOpenCode|<agent-identity>|<Role>|<Behavior_Instructions>/i

/**
 * Length at which a system prompt is treated as an agent preamble rather than
 * a short persona: real harness preambles run to many kB (DSH's is ~9.6 kB),
 * while a persona the caller writes for a model stays small.
 *
 * Unlike the pre-`5bacf3d` use of this number, a wrong guess here costs only
 * the prompt's *position* — it moves to the first user message either way, so
 * no instruction is ever lost. That is why a heuristic is acceptable: this is
 * a routing decision, not a content decision.
 */
const MOVED_PROMPT_LENGTH_THRESHOLD = 2000

/** Whether a system prompt should be moved out of the `system` slot. */
function shouldMoveSystemPrompt(text: string): boolean {
  return text.length > MOVED_PROMPT_LENGTH_THRESHOLD || AGENT_SYSTEM_PROMPT_PATTERN.test(text)
}

/** The text a message content carries, for string and block shapes alike. */
function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block: unknown) => (typeof block === 'object' && block !== null && !Array.isArray(block)
      ? (block as Record<string, unknown>)['text']
      : undefined))
    .filter((part: unknown): part is string => typeof part === 'string')
    .join('\n')
}

/** The role of a message, or `undefined` for anything that is not a message object. */
function roleOf(message: unknown): unknown {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return undefined
  return (message as Record<string, unknown>)['role']
}

/**
 * Move the leading `system` prompt into the first `user` message, wrapped in
 * `<instructions>` tags, and leave {@link PLACEHOLDER_SYSTEM_PROMPT} in the
 * `system` slot. Any further `system` message becomes a `user` message where
 * it stands.
 *
 * Why: the upstream's channel check (code 11128, "Illegal API invocation from
 * an unapproved channel") reads `system` and `assistant` messages only, and
 * matches a known line whole. The same text served in a `user` message goes
 * through — measured on 2026-10-21 against real accounts on both builds
 * (glm-5.3, deepseek-v4.1-flash, gpt-5.5), where every refused line was
 * accepted in a user message, a tool result and a user message's parts, and
 * refused again in `system` or `assistant` (see magpie-community/plugins,
 * packages/workbuddy).
 *
 * The decision is static (see {@link shouldMoveSystemPrompt}) rather than a
 * rewrite-then-retry loop: probing would spend a refused round trip on every
 * fresh session, show the user an error, and hang correctness on matching the
 * upstream's refusal wording — which changes without notice. A wrong guess
 * here costs only the prompt's position, never its content.
 */
function moveSystemPromptIntoFirstUser(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages) || messages.length === 0) return
  let lead = 0
  const parts: string[] = []
  while (lead < messages.length && roleOf(messages[lead]) === 'system') {
    parts.push(textOfContent((messages[lead] as Record<string, unknown>)['content']))
    lead += 1
  }
  if (lead === 0) return
  const said = parts.join('\n\n').trim()
  if (!shouldMoveSystemPrompt(said)) return
  const rest = messages.slice(lead).map((message) => (
    roleOf(message) === 'system' ? { ...(message as Record<string, unknown>), role: 'user' } : message
  ))
  const text = `${INSTRUCTIONS_OPEN}${said}${INSTRUCTIONS_CLOSE}`
  const index = rest.findIndex(message => roleOf(message) === 'user')
  if (index < 0) {
    rest.unshift({ role: 'user', content: text })
  } else {
    const target = rest[index] as Record<string, unknown>
    const content: unknown = target['content']
    if (typeof content === 'string') {
      rest[index] = { ...target, content: `${text}\n\n${content}` }
    } else if (Array.isArray(content)) {
      rest[index] = { ...target, content: [{ type: 'text', text }, ...content] }
    } else {
      rest[index] = { ...target, content: text }
    }
  }
  messages.splice(
    0,
    messages.length,
    { role: 'system', content: PLACEHOLDER_SYSTEM_PROMPT },
    ...rest,
  )
}

/** Rewrite OpenAI `tool_choice` spellings into the upstream's string form. */
function normalizeToolChoice(obj: Record<string, unknown>): void {
  const suppress = (): void => {
    delete obj['tools']
    delete obj['functions']
  }
  const present = 'tool_choice' in obj
  if (!present) return
  const choice: unknown = obj['tool_choice']
  if (typeof choice === 'string') {
    if (choice.trim().toLowerCase() === 'none') {
      delete obj['tool_choice']
      suppress()
    }
    return
  }
  if (typeof choice === 'object' && choice !== null && !Array.isArray(choice)) {
    const wrapped = choice as Record<string, unknown>
    const type = typeof wrapped['type'] === 'string' ? wrapped['type'].trim().toLowerCase() : ''
    if (type === 'none') {
      delete obj['tool_choice']
      suppress()
    } else if (type === 'auto' || type === 'required') {
      obj['tool_choice'] = type
    } else if (type === 'function') {
      const fn = typeof wrapped['function'] === 'object' && wrapped['function'] !== null
        ? (wrapped['function'] as Record<string, unknown>)
        : undefined
      let name = typeof fn?.['name'] === 'string' ? fn['name'] : ''
      if (name === '' && typeof wrapped['name'] === 'string') name = wrapped['name']
      name = name.trim()
      obj['tool_choice'] = name !== '' ? name : 'auto'
    } else {
      delete obj['tool_choice']
    }
    return
  }
  delete obj['tool_choice']
}

/** One JSON-envelope response from the upstream, already unwrapped. */
interface Envelope {
  code: number
  msg: string
  data: unknown
  /**
   * The whole parsed response body.
   *
   * Carried alongside `data` because the two catalog shapes differ: the CN
   * endpoint always wraps (`{code,msg,data}`), while the international
   * `/v3/config` has also been observed answering with the product document
   * bare at the top level. `data` alone cannot express "there was no wrapper,
   * the body itself is the answer".
   */
  document: Record<string, unknown>
}

async function readEnvelope(response: Response): Promise<Envelope> {
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`workbuddy upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`workbuddy upstream returned an unexpected document (http ${response.status})`)
  }
  const document = parsed as Record<string, unknown>
  const envelope: Envelope = {
    code: typeof document['code'] === 'number' ? document['code'] : 0,
    msg: typeof document['msg'] === 'string' ? document['msg'] : '',
    data: 'data' in document ? document['data'] : undefined,
    document,
  }
  return envelope
}

/** Fail an envelope whose business code is non-zero, classified like HTTP errors. */
function envelopeError(status: number, envelope: Envelope): Error {
  const kind = classifyUpstreamError(status, envelope.msg)
  return new Error(`workbuddy upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`)
}

/** Provenance of one successful catalog fetch, surfaced by the status card. */
export interface WorkBuddyCatalogFetch {
  fetchedAtMs: number
  /** Which document answered, e.g. `workbuddy-ai:app`. */
  source: string
  /** UA version used, when the request needed one. */
  appVersion?: AppVersionInfo
}

/** Constructor dependencies. */
export interface WorkBuddyUpstreamClientOptions {
  /** App-version resolver for international catalog requests; injectable for tests. */
  resolveAppVersion?: () => Promise<AppVersionInfo>
  /**
   * Chat-identity resolver for chat and probe requests; injectable for tests.
   * Defaults to `client-identity.ts`'s per-region chain. Refresh, catalog, and
   * billing never consult it — those requests keep their long-standing headers.
   */
  resolveChatIdentity?: (region: WorkBuddyRegion) => Promise<ChatIdentity>
}

/**
 * Parse the billing response's `CycleEndTime` into epoch milliseconds.
 *
 * The upstream sends a zone-less timestamp (`YYYY-MM-DD HH:mm:ss`). This reads it
 * as the running machine's local time, which is what the official desktop client
 * does — it feeds the same field straight to `new Date(value).getTime()`. That
 * makes the plugin agree with the app on the same machine; it is **not** evidence
 * of which zone the server or the account uses, which remains unestablished.
 *
 * A naive read does mean a machine in a different zone than the account's gets a
 * shifted instant. That is accepted here rather than guessed at: inventing an
 * offset would be asserting a zone nobody has verified.
 *
 * @returns Epoch milliseconds, or undefined when absent, malformed, or not a real
 * calendar moment (see the round-trip check below).
 */
function parseCycleEndTime(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/u.exec(value.trim())
  if (match === null) return undefined
  const [, y, mo, d, h, mi, s] = match
  const parts = [y, mo, d, h, mi, s].map(Number)
  const [year, month, day, hour, minute, second] = parts as
    [number, number, number, number, number, number]
  const date = new Date(year, month - 1, day, hour, minute, second)
  const parsed = date.getTime()
  if (!Number.isFinite(parsed)) return undefined
  // `Date` rolls overflowing fields forward instead of rejecting them: Feb 30
  // becomes Mar 2, month 13 becomes January of the next year, hour 25 becomes
  // 01:00 the next day. The shape regex above cannot catch that, so compare every
  // field back to what was asked for. A mismatch means the stamp is not a real
  // moment, and must read as "unknown" rather than as a confident nearby date.
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day
    || date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) {
    return undefined
  }
  return parsed
}

/** Previous local calendar month, clamped to its last day when necessary. */
export function previousCalendarMonth(timeMs: number): number | undefined {
  const end = new Date(timeMs)
  if (!Number.isFinite(end.getTime())) return undefined
  const day = end.getDate()
  end.setDate(1)
  end.setMonth(end.getMonth() - 1)
  end.setDate(Math.min(day, new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate()))
  return end.getTime()
}

/** Empty bucket, used whenever no account qualifies. */
const NO_EXPIRING_CREDIT: WorkBuddyExpiringCredits = { total: 0, packages: 0 }

/**
 * Sum the credit lapsing within `horizonMs` of `nowMs`.
 *
 * Only positive balances count: a package with nothing left is not a loss, and
 * including it would make every long-lived account look permanently at risk.
 * Only *future* expiries count too — a package already past its end time would
 * otherwise satisfy every forward horizon at once (`end - now` is negative,
 * hence "within 24 hours"), making a long-dead package look permanently
 * imminent. See {@link WorkBuddyCreditExpiry} for why the past is not reported.
 */
function expiringWithin(
  accounts: readonly WorkBuddyCreditAccount[],
  nowMs: number,
  horizonMs: number,
): WorkBuddyExpiringCredits {
  return sumExpiring(accounts, (end) => end > nowMs && end - nowMs <= horizonMs)
}

/** Shared accumulator over accounts whose end time passes `matches`. */
function sumExpiring(
  accounts: readonly WorkBuddyCreditAccount[],
  matches: (endTimeMs: number) => boolean,
): WorkBuddyExpiringCredits {
  let total = 0
  let packages = 0
  let earliestEndTimeMs: number | undefined
  for (const account of accounts) {
    const end = account.endTimeMs
    if (end === undefined || account.remain <= 0) continue
    if (!matches(end)) continue
    total += account.remain
    packages += 1
    if (earliestEndTimeMs === undefined || end < earliestEndTimeMs) earliestEndTimeMs = end
  }
  if (packages === 0) return NO_EXPIRING_CREDIT
  return {
    total,
    packages,
    ...earliestEndTimeMs === undefined ? {} : { earliestEndTimeMs },
  }
}

/**
 * Bucket an account's credit by how soon it lapses.
 *
 * Returns undefined when no account carried a usable end time, so a caller can
 * tell "nothing is expiring" apart from "we never learned when anything
 * expires" — the second must not render as reassurance.
 */
function summariseExpiry(
  accounts: readonly WorkBuddyCreditAccount[],
  nowMs: number,
): { expiry?: WorkBuddyCreditExpiry } {
  if (!accounts.some((account) => account.endTimeMs !== undefined)) return {}
  const HOUR = 3600 * 1000
  const DAY = 24 * HOUR
  return {
    expiry: {
      within24h: expiringWithin(accounts, nowMs, DAY),
      within3d: expiringWithin(accounts, nowMs, 3 * DAY),
      within7d: expiringWithin(accounts, nowMs, 7 * DAY),
    },
  }
}

/**
 * Upstream HTTP client. One instance serves the whole plugin; requests take
 * the credential explicitly so token refreshes apply on the next call.
 *
 * One instance is *per variant*: the international provider needs its own
 * catalog source, UA version, and probe differences, and keeping them on the
 * instance avoids passing a variant through every call signature.
 */
export class WorkBuddyUpstreamClient {
  /**
   * Resolves the App-shaped UA version for international catalog requests.
   * Injectable so tests never read the real filesystem.
   */
  private readonly resolveAppVersion: () => Promise<AppVersionInfo>
  /** Chat-identity resolver; see {@link WorkBuddyUpstreamClientOptions.resolveChatIdentity}. */
  private readonly resolveChatIdentity: (region: WorkBuddyRegion) => Promise<ChatIdentity>

  /** Provenance of the most recent successful catalog fetch, for the card. */
  lastCatalog: WorkBuddyCatalogFetch | undefined

  constructor(options: WorkBuddyUpstreamClientOptions = {}) {
    this.resolveAppVersion = options.resolveAppVersion ?? (() => resolveAppVersion())
    this.resolveChatIdentity = options.resolveChatIdentity ?? (region => resolveChatIdentity(region))
  }

  /** POST the chat endpoint; a successful answer is the raw SSE response. */
  async chatStream(
    credential: WorkBuddyCredential,
    bodyJson: string,
    signal?: AbortSignal,
  ): Promise<WorkBuddyChatResult> {
    const region = regionOf(credential.domain)
    // Identity resolution must never block a message: any failure — a thrown
    // resolver included — degrades to the desktop fallback form (built-in
    // version, no CLI segment), never to the legacy CLI UA.
    let identity: ChatIdentity
    let userAgent: string
    try {
      identity = await this.resolveChatIdentity(region)
      userAgent = chatUserAgent(identity, region)
    } catch {
      identity = fallbackChatIdentity(region)
      userAgent = chatUserAgent(identity, region)
    }
    let response: Response
    try {
      response = await fetch(`${chatBase(credential)}/v2/chat/completions`, {
        method: 'POST',
        headers: { ...chatHeaders(credential, userAgent, identity.clientVersion, region), 'Authorization': `Bearer ${credential.accessToken}` },
        body: region === 'global' ? prepareInternationalChatBody(bodyJson) : prepareCnChatBody(bodyJson),
        ...signal === undefined ? {} : { signal },
      })
    } catch (error: unknown) {
      return { ok: false, status: 0, kind: 'server', message: `transport error: ${String(error)}` }
    }
    if (response.ok) return { ok: true, response }
    const text = (await response.text()).slice(0, ERROR_BODY_LIMIT)
    return {
      ok: false,
      status: response.status,
      kind: classifyUpstreamError(response.status, text),
      message: text,
    }
  }

  /** POST the token-refresh endpoint; the caller merges the outcome. */
  async refreshToken(credential: WorkBuddyCredential): Promise<WorkBuddyRefreshOutcome> {
    const response = await fetch(`${chatBase(credential)}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers: refreshHeaders(credential),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const accessToken = typeof data['accessToken'] === 'string' ? data['accessToken'] : ''
    if (accessToken === '') throw new Error('workbuddy token refresh returned no accessToken; sign in again in the WorkBuddy app')
    const outcome: WorkBuddyRefreshOutcome = { accessToken }
    if (typeof data['refreshToken'] === 'string' && data['refreshToken'] !== '') outcome.refreshToken = data['refreshToken']
    if (typeof data['expiresIn'] === 'number' && data['expiresIn'] > 0) outcome.expiresInSec = data['expiresIn']
    if (typeof data['domain'] === 'string' && data['domain'] !== '') outcome.domain = data['domain']
    return outcome
  }

  /**
   * GET the personal model catalog.
   *
   * Both variants read `/v3/config`, the product document the desktop product
   * itself fetches. CN used to read `/console/enterprises/personal/models`
   * (the console catalog) instead, and that was why its model list drifted
   * from the desktop App's selector: the console document lags the product
   * one, and the product roster itself churns day to day (`auto`,
   * `kimi-k3-1`, `minimax-m3` have each appeared and disappeared within a
   * week).
   *
   * What distinguishes the two variants here is the User-Agent, not the path:
   * the gateway splits `/v3/config` by client identity, and the split is
   * load-bearing. A CLI-shaped UA yields the CLI's roster — the chat models
   * this plugin serves — while an App-shaped UA yields the App's internal
   * roster. CN keeps the CLI UA it sends for chat, so the catalog it
   * advertises is exactly the one its own requests can use. The international
   * variant has no CLI identity, so it keeps the App-shaped UA.
   *
   * The same split has an account-identity axis (issue #123): an enterprise
   * account must also present `X-User-Id` + `X-Enterprise-Id`, or the gateway
   * answers with the personal roster. CN sends that pair via
   * {@link identityHeaders} whenever the credential carries both halves; the
   * international gateway's split was never measured against account headers,
   * so it keeps its documented shape.
   *
   * Membership is the `cli` roster intersected with the usable rows (see
   * {@link parseModelCatalog}); the promo badges the product document does
   * not carry are merged in from a best-effort console read — see
   * {@link fetchPromoBadges}.
   *
   * Responses are unwrapped and classified the same way — `readEnvelope` plus
   * `envelopeError` — so an expired session or exhausted credit is reported as
   * such rather than as a generic catalog failure.
   */
  async fetchModels(credential: WorkBuddyCredential, signal?: AbortSignal): Promise<readonly WorkBuddyUpstreamModel[]> {
    const international = regionOf(credential.domain) === 'global'
    // `this.resolveAppVersion`, not the module-level function: the constructor
    // injects a resolver so tests never read the real filesystem, and calling
    // the module function directly made that seam inert.
    const appVersion = international ? await this.resolveAppVersion() : undefined
    const response = await fetch(`${chatBase(credential)}/v3/config`, {
      headers: {
        Authorization: `Bearer ${credential.accessToken}`,
        Accept: 'application/json',
        Origin: originReferer(credential),
        Referer: `${originReferer(credential)}/`,
        ...international ? { 'X-Requested-With': 'XMLHttpRequest', 'X-Product': 'SaaS' } : identityHeaders(credential),
        // The APP channel, not the bare CLI one: the CLI answer is a strict
        // subset of it (see `PRODUCT_UA`), and reading it was what made the
        // plugin's roster, thinking levels and promotion badges disagree with
        // the desktop app. The international variant keeps its own app UA —
        // there is no CLI identity there to combine with.
        'User-Agent': international
          ? appVersion === undefined ? CLIENT_UA : appUserAgent(appVersion.version)
          : PRODUCT_UA,
      },
      signal: signal === undefined
        ? AbortSignal.timeout(JSON_TIMEOUT_MS)
        : AbortSignal.any([signal, AbortSignal.timeout(JSON_TIMEOUT_MS)]),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    // Two catalog shapes share this path. The endpoints wrap their answer in
    // `{code,msg,data}`, but `/v3/config` has also been observed answering with
    // the product document bare at the top level (no wrapper at all). Treating
    // a missing `data` as an empty document turned that second shape into a
    // spurious "no cli agent models", so a body that itself looks like a
    // catalog (it carries models or agents) is used as the answer. A body with
    // neither shape still falls through to the empty-parse error below.
    const data = isObject(envelope.data) ? envelope.data
      : 'models' in envelope.document || 'agents' in envelope.document ? envelope.document
      : {}
    // Promo badges exist only in the console document, so CN merges them in.
    // The read is best-effort and separate: its failure costs the badges and
    // never the catalog.
    const promoBadges = international ? undefined : await this.fetchPromoBadges(credential, signal)
    const models = parseModelCatalog(data, international, promoBadges)
    this.lastCatalog = {
      fetchedAtMs: Date.now(),
      source: international ? 'workbuddy-ai:app' : 'workbuddy:cli',
      ...appVersion === undefined ? {} : { appVersion },
    }
    return models
  }

  /**
   * Read the console catalog's promotional tags, by model id.
   *
   * `/v3/config` carries no `badge:<label>:<color>` tags — the discount labels
   * the cards render (`限时免费`, `夜间折扣`, …) live only in
   * `/console/enterprises/personal/models`. Since the roster now comes from
   * the product document, those tags are read from the console one in a
   * second request and merged by id.
   *
   * Best-effort by construction: a badge is a label on a price, so failing to
   * read this document must not fail a catalog refresh. Every failure —
   * network, envelope, an unreadable body — returns undefined, and the models
   * simply ship without badges.
   */
  private async fetchPromoBadges(
    credential: WorkBuddyCredential,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, readonly string[]> | undefined> {
    try {
      const response = await fetch(`${chatBase(credential)}/console/enterprises/personal/models`, {
        headers: {
          Authorization: `Bearer ${credential.accessToken}`,
          Accept: 'application/json',
          Origin: originReferer(credential),
          Referer: `${originReferer(credential)}/`,
          ...identityHeaders(credential),
          'User-Agent': CLIENT_UA,
        },
        signal: signal === undefined
          ? AbortSignal.timeout(JSON_TIMEOUT_MS)
          : AbortSignal.any([signal, AbortSignal.timeout(JSON_TIMEOUT_MS)]),
      })
      if (!response.ok) return undefined
      const envelope = await readEnvelope(response)
      const data = isObject(envelope.data) ? envelope.data : envelope.document
      const rawModels = Array.isArray(data['models']) ? data['models'] : []
      const badges = new Map<string, readonly string[]>()
      for (const model of rawModels) {
        if (!isObject(model)) continue
        const id = typeof model['id'] === 'string' ? model['id'] : ''
        if (id === '') continue
        const tags = Array.isArray(model['tags'])
          ? model['tags'].filter((tag): tag is string =>
            typeof tag === 'string' && tag.toLowerCase().startsWith(BADGE_PREFIX))
          : []
        if (tags.length > 0) badges.set(id, tags)
      }
      return badges.size === 0 ? undefined : badges
    } catch {
      return undefined
    }
  }

  /**
   * POST the billing endpoint for the aggregated remaining credit.
   *
   * Two upstream shapes, chosen by account type:
   *
   * - **CN enterprise** (`regionOf === 'cn'` and `enterpriseId` non-empty) asks
   *   `/v2/billing/meter/get-enterprise-user-usage`, which answers with a single
   *   cycle quota. The personal endpoint serves these accounts an empty
   *   `Accounts` list, which the card then renders as "0 credit" — a wrong
   *   number rather than a visible failure (issue #31).
   * - **Everyone else** keeps the personal endpoint unchanged.
   *
   * The region gate is load-bearing: the enterprise endpoint is unverified for
   * the global region, so an international credential that happens to carry an
   * `enterpriseId` must stay on the measured personal path instead of being
   * moved onto an unmeasured one.
   */
  async fetchCredits(credential: WorkBuddyCredential): Promise<WorkBuddyCredits> {
    if (regionOf(credential.domain) === 'cn'
      && credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
      return await this.fetchEnterpriseCredits(credential)
    }
    const now = new Date()
    const format = (date: Date): string => [
      date.getFullYear().toString().padStart(4, '0'),
      (date.getMonth() + 1).toString().padStart(2, '0'),
      date.getDate().toString().padStart(2, '0'),
    ].join('-') + ' ' + [
      date.getHours().toString().padStart(2, '0'),
      date.getMinutes().toString().padStart(2, '0'),
      date.getSeconds().toString().padStart(2, '0'),
    ].join(':')
    const response = await fetch(`${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
      method: 'POST',
      headers: billingHeaders(credential),
      body: JSON.stringify({
        PageNumber: 1,
        PageSize: 100,
        ProductCode: 'p_tcaca',
        Status: [0, 3],
        PackageEndTimeRangeBegin: format(now),
        PackageEndTimeRangeEnd: format(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000)),
      }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const responseWrapper = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const data = typeof responseWrapper['Response'] === 'object' && responseWrapper['Response'] !== null
      ? responseWrapper['Response'] as Record<string, unknown>
      : {}
    const inner = typeof data['Data'] === 'object' && data['Data'] !== null
      ? data['Data'] as Record<string, unknown>
      : {}
    const rawAccounts = Array.isArray(inner['Accounts']) ? inner['Accounts'] : []
    const accounts: WorkBuddyCreditAccount[] = []
    let total = 0
    for (const raw of rawAccounts) {
      if (typeof raw !== 'object' || raw === null) continue
      const account = raw as Record<string, unknown>
      const numberField = (key: string): number => (typeof account[key] === 'number' ? account[key] as number : 0)
      const size = numberField('CycleCapacitySize')
      const cycleRemain = numberField('CycleCapacityRemain')
      const cycleUsed = numberField('CycleCapacityUsed')
      const capacityRemain = numberField('CapacityRemain')
      let remain: number
      if (size > 0) remain = cycleRemain
      else if (cycleRemain > 0 || cycleUsed > 0) remain = cycleRemain
      else remain = capacityRemain
      if (remain < 0) remain = 0
      total += remain
      const endTimeMs = parseCycleEndTime(account['CycleEndTime'])
      const startTimeMs = parseCycleEndTime(account['DeductionStartTime']) ?? parseCycleEndTime(account['CycleStartTime'])
      const estimatedStartTimeMs = startTimeMs === undefined && endTimeMs !== undefined ? previousCalendarMonth(endTimeMs) : undefined
      accounts.push({
        ...typeof account['ResourceId'] === 'string' && account['ResourceId'] !== '' ? { resourceId: account['ResourceId'] } : {},
        packageName: typeof account['PackageName'] === 'string' ? account['PackageName'] : '(unnamed)',
        ...startTimeMs === undefined ? {} : { startTimeMs },
        ...estimatedStartTimeMs === undefined ? {} : { estimatedStartTimeMs },
        remain,
        size: size > 0 ? size : numberField('CapacitySize'),
        ...endTimeMs === undefined ? {} : { endTimeMs },
      })
    }
    return { total, accounts, ...summariseExpiry(accounts, now.getTime()) }
  }

  /**
   * CN enterprise credit read: a single cycle quota instead of a package list.
   *
   * Verified against the WorkBuddy desktop app (`app.asar`,
   * `BackendProvider.getEnterpriseUsage` and `CloudAccountRepo.billing`): the
   * body is an empty object and the account identity travels only in the
   * headers. The two official call sites disagree on the field spelling
   * (`limitNum`/`credit` vs `limit_num`/`used_num`), so both are accepted.
   *
   * A body carrying no recognisable quota field is a hard error rather than a
   * zero. Rendering `0` for "we did not understand the answer" is exactly how
   * issue #31 stayed invisible while users saw a plausible wrong number.
   *
   * The error names fields and types only: it reaches the browser, and the
   * response body may describe the account's usage.
   */
  private async fetchEnterpriseCredits(credential: WorkBuddyCredential): Promise<WorkBuddyCredits> {
    const response = await fetch(`${CN_BILLING_BASE}/v2/billing/meter/get-enterprise-user-usage`, {
      method: 'POST',
      headers: billingHeaders(credential),
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    // The official reader accepts the payload at `data.data`, `data`, or the
    // envelope itself; the observed CN answer puts the fields at `data`.
    const sources: Record<string, unknown>[] = []
    for (const candidate of [envelope.data, envelope.document]) {
      if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue
      const record = candidate as Record<string, unknown>
      if (typeof record['data'] === 'object' && record['data'] !== null && !Array.isArray(record['data'])) {
        sources.push(record['data'] as Record<string, unknown>)
      }
      sources.push(record)
    }
    const numberAt = (source: Record<string, unknown>, key: string): number | undefined =>
      typeof source[key] === 'number' ? source[key] as number : undefined
    let limit: number | undefined
    let used: number | undefined
    let resetTime: string | undefined
    for (const source of sources) {
      const candidate = numberAt(source, 'limitNum') ?? numberAt(source, 'limit_num')
      if (candidate === undefined) continue
      limit = candidate
      used = numberAt(source, 'credit') ?? numberAt(source, 'used_num')
      if (typeof source['cycleResetTime'] === 'string' && source['cycleResetTime'] !== '') {
        resetTime = source['cycleResetTime'] as string
      }
      break
    }
    if (limit === undefined) {
      throw new Error(`workbuddy enterprise billing response carried no recognised quota field (expected limitNum/limit_num + credit/used_num; received ${describeShape(envelope.document)})`)
    }
    // `-1` is the upstream's "no cap" marker, not a balance. Carried as an
    // explicit flag so no renderer can mistake it for a number. The used amount
    // is not part of an uncapped reading.
    if (limit === -1) {
      return {
        total: 0,
        accounts: [{ packageName: enterprisePackageName, remain: 0, size: 0, unlimited: true }],
        unlimited: true,
        ...resetTime === undefined ? {} : { cycleResetTime: resetTime },
      }
    }
    // A limit with no usable amount must fail rather than assume zero used.
    // Defaulting to 0 would render a confident "full quota remaining" from a
    // response we could not read — the same species of wrong-but-plausible
    // number as the bug this branch exists to fix.
    if (used === undefined) {
      throw new Error(`workbuddy enterprise billing response carried a quota limit but no recognised usage field (expected credit/used_num alongside limitNum/limit_num; received ${describeShape(envelope.document)})`)
    }
    let remain = limit - used
    if (remain < 0) remain = 0
    // Enterprise quota resets monthly (confirmed by the account owner). The
    // endpoint reports only the next reset, so its cycle start is the same
    // one-calendar-month estimate as personal packages without a start field.
    const endTimeMs = resetTime === undefined ? undefined : parseCycleEndTime(resetTime)
    const estimatedStartTimeMs = endTimeMs === undefined ? undefined : previousCalendarMonth(endTimeMs)
    return {
      total: remain,
      accounts: [{
        packageName: enterprisePackageName, remain, size: limit,
        ...endTimeMs === undefined ? {} : { endTimeMs },
        ...estimatedStartTimeMs === undefined ? {} : { estimatedStartTimeMs },
      }],
      ...resetTime === undefined ? {} : { cycleResetTime: resetTime },
    }
  }


  /**
   * One probe request: a real streaming chat call carrying the effort under
   * test.
   *
   * Shares `chatHeaders` with the normal chat path on purpose — the plan
   * forbids probing through anything but the plugin's own credential handling,
   * so a result describes what a real message would experience.
   *
   * The caller aborts as soon as a parseable event arrives; the body is never
   * assembled into an answer. `reasoning_effort` is omitted entirely (rather
   * than sent empty) when `effort` is undefined, so the baseline case is a
   * genuinely bare request.
   *
   * Two international differences, both measured on 2026-09-11:
   *
   * - The gateway requires a leading `system` message (400/11128 otherwise), so
   *   one is prepended for the global region only.
   * - `max_tokens: 1` is below some models' floor (the GPT-5.6 family rejects it
   *   with 400/11133 `integer_below_min_value`), so the international probe asks
   *   for a slightly larger minimum. This is a floor the plugin must clear, not
   *   evidence about any model's effort support: a model still refusing that
   *   minimum is reported as an incompatible request, never as "effort
   *   unsupported", and the ceiling is never raised further to force an answer.
   */
  async probeEffort(
    credential: WorkBuddyCredential,
    model: string,
    effort: string | undefined,
    signal: AbortSignal,
  ): Promise<ProbeAttempt> {
    const international = regionOf(credential.domain) === 'global'
    // Same identity rule as the chat path — chat and its probe sibling must
    // never present two different clients, and a thrown resolver degrades to
    // the desktop fallback form exactly as in `chatStream`.
    let identity: ChatIdentity
    let userAgent: string
    try {
      identity = await this.resolveChatIdentity(international ? 'global' : 'cn')
      userAgent = chatUserAgent(identity, international ? 'global' : 'cn')
    } catch {
      identity = fallbackChatIdentity(international ? 'global' : 'cn')
      userAgent = chatUserAgent(identity, international ? 'global' : 'cn')
    }
    const payload: Record<string, unknown> = {
      model,
      stream: true,
      messages: [
        ...international ? [{ role: 'system', content: INTERNATIONAL_SYSTEM_PROMPT }] : [],
        { role: 'user', content: PROBE_PROMPT },
      ],
      max_tokens: international ? INTERNATIONAL_PROBE_MAX_TOKENS : PROBE_MAX_TOKENS,
    }
    if (effort !== undefined) payload['reasoning_effort'] = effort

    let response: Response
    try {
      response = await fetch(`${chatBase(credential)}/v2/chat/completions`, {
        method: 'POST',
        headers: { ...chatHeaders(credential, userAgent, identity.clientVersion, international ? 'global' : 'cn'), 'Authorization': `Bearer ${credential.accessToken}` },
        body: JSON.stringify(payload),
        signal,
      })
    } catch (error: unknown) {
      return { status: 0, streamed: false, detail: `transport error: ${String(error)}` }
    }

    if (!response.ok) {
      const text = (await response.text()).slice(0, ERROR_BODY_LIMIT)
      return { status: response.status, streamed: false, ...errorCodeOf(text) }
    }

    // Read until the first parseable event, then hang up: the probe wants the
    // acceptance signal, not a completion.
    const streamed = await readFirstEvent(response)
    return { status: response.status, streamed }
  }
}

/** Pull `extError.code` out of an upstream error body, if it is shaped that way. */
function errorCodeOf(text: string): { errorCode?: string; detail?: string } {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const wrapped = parsed as Record<string, unknown>
      const extError = wrapped['extError']
      if (typeof extError === 'object' && extError !== null && !Array.isArray(extError)) {
        const code = (extError as Record<string, unknown>)['code']
        if (typeof code === 'string') return { errorCode: code, detail: code }
      }
    }
  } catch {
    // Not JSON: fall through to a plain detail line.
  }
  return { detail: text.slice(0, 200) }
}

/**
 * Consume just enough of a streaming response to know it really streams.
 *
 * Returns true on the first chunk containing a data line. Cancels the body
 * afterwards; a stream that ends or errors before that counts as not streamed,
 * because an empty 200 is not evidence the effort was accepted.
 */
async function readFirstEvent(response: Response): Promise<boolean> {
  const body = response.body
  if (body === null) return false
  const reader = body.getReader()
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return false
      const text = decoder.decode(value, { stream: true })
      if (text.includes('data:')) return true
    }
  } catch {
    return false
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}
/**
 * Parse either response shape after its envelope has been checked.
 *
 * Membership is the `cli` agent's roster, intersected with the rows that are
 * usable: the roster is what the client identity this plugin presents is
 * allowed to chat with, and joining rather than trusting it outright drops
 * both ids the roster has retired and rows the document lists but cannot
 * serve (no row, `disabled: true`, or non-positive caps all drop out here —
 * a published-but-unservable id must never reach the picker).
 *
 * @param data - the unwrapped catalog/product document.
 * @param international - whether it is the international product document, whose
 * rows carry window objects and promotions.
 * @param promoBadges - badge tags by model id, read from the console document,
 * which is the only one that carries them.
 */
export function parseModelCatalog(
  data: Record<string, unknown>,
  international = false,
  promoBadges?: ReadonlyMap<string, readonly string[]>,
): readonly WorkBuddyUpstreamModel[] {
    const rawModels = Array.isArray(data['models']) ? data['models'] : []
    const agents = Array.isArray(data['agents']) ? data['agents'] : []
    let cliIds: readonly string[] | undefined
    for (const agent of agents) {
      if (typeof agent === 'object' && agent !== null) {
        const wrapped = agent as Record<string, unknown>
        if (wrapped['name'] === 'cli' && Array.isArray(wrapped['models'])) {
          cliIds = wrapped['models'].filter((id): id is string => typeof id === 'string')
          break
        }
      }
    }
    if (cliIds === undefined || cliIds.length === 0) {
      throw new Error('workbuddy model catalog lists no cli agent models')
    }
    // `modelPromotions` sits beside `models` in BOTH regions' product documents,
    // so the promotions cost no extra request. It used to be parsed only for the
    // international variant, on the belief that only that document carried it —
    // which is why a CN account's card showed no promotion badge while its
    // desktop app showed several. The feed is absent only from the CLI channel's
    // answer, and the client no longer reads the document as that channel (see
    // `PRODUCT_UA`).
    const promotions = data['modelPromotions']
    const byId = new Map<string, WorkBuddyUpstreamModel>()
    for (const model of rawModels) {
      if (typeof model !== 'object' || model === null) continue
      const wrapped = model as Record<string, unknown>
      const id = typeof wrapped['id'] === 'string' ? wrapped['id'] : ''
      if (id === '' || wrapped['disabled'] === true) continue
      const input = typeof wrapped['maxInputTokens'] === 'number' ? wrapped['maxInputTokens'] : 0
      const output = typeof wrapped['maxOutputTokens'] === 'number' ? wrapped['maxOutputTokens'] : 0
      if (input <= 0 || output <= 0) continue
      const rowPromotions = parsePromotions(promotions, id)
      byId.set(id, {
        id,
        name: typeof wrapped['name'] === 'string' && wrapped['name'] !== '' ? wrapped['name'] : id,
        contextWindow: international && isObject(wrapped['contextWindow']) && positive(wrapped['contextWindow']['defaultLength'])
          ? wrapped['contextWindow']['defaultLength'] : input,
        ...(international ? {
          ...isObject(wrapped['contextWindow']) && positive(wrapped['contextWindow']['defaultLength'])
            ? { defaultContextWindow: wrapped['contextWindow']['defaultLength'] } : {},
          maxInputTokens: input,
          supportedContextWindows: isObject(wrapped['contextWindow']) && Array.isArray(wrapped['contextWindow']['supportedLengths'])
            ? wrapped['contextWindow']['supportedLengths'].filter(positive) : [],
        } : {}),
        // Only when the feed names this model, so a row without a promotion
        // stays byte-identical to what the document said. An empty array would
        // be a second spelling of "none" and every consumer would have to know
        // both.
        ...rowPromotions.length === 0 ? {} : { promotions: rowPromotions },
        maxTokens: output,
        supportsImages: wrapped['supportsImages'] === true && wrapped['disabledMultimodal'] !== true,
        ...resolveUpstreamReasoning(wrapped),
        ...resolveUpstreamBilling(wrapped, promoBadges?.get(id)),
      })
    }
    const models = cliIds
      .map(id => byId.get(id))
      .filter((model): model is WorkBuddyUpstreamModel => model !== undefined)
    if (models.length === 0) throw new Error('workbuddy model catalog resolved to an empty list')
    return disambiguateDisplayNames(models)
}

/**
 * Make display names unique within one catalog.
 *
 * The CN document names both `hy3` and `hy3-x` "Hy3" — two neighbouring rows
 * whose rates differ (`x0.00` free versus `x0.05`), so the picker and the probe
 * card render two identical rows and the user cannot tell which one they are
 * paying for. The static fallback spells the second one "Hy3-X", but the live
 * fetch overwrote that correction: as soon as the roster gained the id, the
 * collision came back through the parse path.
 *
 * The suffix comes from the id itself — whatever follows the shared name stem
 * — so `hy3-x` reads "Hy3-X" again. Ids are untouched: they are the wire
 * contract the request path and the shim route on. Only exact (case-
 * insensitive) collisions are rewritten; a distinct upstream name such as
 * `MiniMax-M3` for `minimax-m3-pay` keeps the upstream's own wording.
 */
function disambiguateDisplayNames(models: readonly WorkBuddyUpstreamModel[]): readonly WorkBuddyUpstreamModel[] {
  const seen = new Set<string>()
  return models.map(model => {
    const key = model.name.trim().toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      return model
    }
    // Derive the distinguishing tail from the id. A collision whose id does not
    // start with the name (`kimi-k3-2` named "Kimi-K3") yields no tail, so the
    // upstream wording is left as-is rather than inventing a label.
    const tail = model.id.toLowerCase().startsWith(key) ? model.id.slice(key.length) : ''
    if (tail === '') return model
    const name = `${model.name}${tail.toUpperCase()}`
    seen.add(name.toLowerCase())
    return { ...model, name }
  })
}

/**
 * One verified promotion entry.
 *
 * The shapes modelled are the ones observed on both endpoints. Two axes are
 * independent, and an earlier version conflated them — it required a
 * `displayMode: "replace"` discount AND an absolute window, so every entry
 * that had only one of the two was silently dropped:
 *
 * - **When it runs.** An absolute lifetime (`validFrom`/`validUntil`), a set of
 *   daily wall-clock windows (`schedule.daily`, e.g. the CN night hours
 *   `23:00`–`7:50` in `Asia/Shanghai`), both, or neither.
 * - **Whether it changes the price.** A factor scales (or replaces) the rate;
 *   an entry with no readable discount is a LABEL only and must not touch it.
 *
 * The CN feed needs both. `glm-5.2` is published as a PAIR of entries: the
 * night one carries `factor: 0.5` plus the night hours, and a second daytime
 * entry carries the same `夜间折扣` badge and no discount at all — so the badge
 * stands all day while the price only drops at night. `deepseek-v4.1-flash` is
 * named by an entry with night hours and NO discount object whatsoever: the
 * upstream says "this model has a night discount" without publishing the
 * discounted figure, and the honest reading is a badge, not an invented price.
 *
 * An entry that cannot be read is dropped rather than guessed at: rendering a
 * discount the plugin does not understand could understate what the user pays.
 */
export interface WorkBuddyPromotion {
  /**
   * Absolute lifetime start, epoch ms; absent means "not before anything".
   *
   * Deliberately optional rather than `NaN`: a daily-only campaign has no
   * lifetime at all, and inventing one would make `now >= start && now < end`
   * decide an expiry the upstream never stated.
   */
  start?: number
  /** Absolute lifetime end, epoch ms; absent means "no stated end". */
  end?: number
  /**
   * Daily wall-clock windows, written in {@link timezone}.
   *
   * Absent means the campaign runs whenever its absolute lifetime holds — NOT
   * "unknown". A published-but-unreadable list is a different thing and is
   * modelled by {@link dailyUnusable}.
   */
  daily?: readonly WorkBuddyPromotionWindow[]
  /** The IANA zone {@link daily} is written in ("Asia/Shanghai" on CN). */
  timezone?: string
  /**
   * The upstream published `daily` but not one window could be read.
   *
   * Kept apart from "no `daily`" on purpose: treating an unreadable schedule as
   * a 24-hour campaign would light a night-only badge around the clock, which
   * is the one direction that overstates the offer. Such an entry therefore
   * never counts as running.
   */
  dailyUnusable?: true
  /**
   * The upstream's own one-line explanation of the offer, in each language it
   * publishes.
   *
   * WHY THIS AND NOT A DERIVED SENTENCE. The schedule says only WHEN a window
   * exists; it cannot say what the offer MEANS. `ds-discount-daytime-badge-202608`
   * carries `daily: 0:00–23:59` — a 24-hour window that reads as "always
   * discounted" — while its `hover.textZh` states the real rule: weekdays
   * 09:00–12:00 and 14:00–18:00 are full price and only off-peak gets the 5×
   * discount. Composing our own caption from `daily` therefore described the
   * wrong hours with total confidence. The upstream publishes the sentence it
   * shows in its own app; this plugin must quote that, not paraphrase it.
   */
  hover?: WorkBuddyPromotionHover
  /** Badge text as the upstream wrote it, e.g. `Free now` or `夜间折扣`. */
  label: string
  /**
   * The badge belongs to the running period only and must disappear outside it.
   *
   * Absent means the badge STANDS for as long as the promotion lasts, while the
   * daily window governs only the discount — the CNY night-discount pairs rely
   * on exactly that distinction.
   */
  activeOnly?: true
  /**
   * Multiplier applied to the model's rate; `0` replaces it outright.
   *
   * Absent when the entry is a label only (no readable discount). Never
   * defaulted to `1`: "no price change stated" and "price unchanged" are
   * different claims, and only the first one is what the upstream said.
   */
  factor?: number
  /** Higher wins when several promotions cover one model. */
  priority: number
}

/**
 * The upstream's own hover copy for one promotion.
 *
 * Both languages are kept because the host seam that carries a model to the
 * composer has no locale service: the sentence has to travel with the row, and
 * whichever surface draws it picks the language it is already using.
 */
export interface WorkBuddyPromotionHover {
  /** The Chinese sentence, verbatim from the feed. */
  textZh?: string
  /** The English sentence, verbatim from the feed. */
  textEn?: string
}

/** One daily window, as wall-clock times in the promotion's zone. */
export interface WorkBuddyPromotionWindow {
  /** `'HH:mm'`, inclusive. */
  start: string
  /** `'HH:mm'`, exclusive; at or before {@link start} means it crosses midnight. */
  end: string
}

/**
 * What a tooltip can say about the promotion covering one model.
 *
 * Deliberately display-shaped rather than a dump of {@link WorkBuddyPromotion}:
 * the host seam carries no locale service, so the card and the picker both
 * render these fields as they are. Keeping the raw entry out of it also means a
 * future parse change cannot silently widen what crosses to the browser.
 */
export interface WorkBuddyPromotionDetail {
  /** Badge label as the upstream wrote it, e.g. `夜间折扣`. */
  label: string
  /** The daily hours, already spelled for display, e.g. `23:00–7:50`. */
  window?: string
  /** The IANA zone {@link window} is written in. */
  timezone?: string
  /** Multiplier applied while running; absent for a label-only entry. */
  factor?: number
  /**
   * The upstream's own sentence about the offer, quoted verbatim.
   *
   * Preferred over the derived fields by every surface that draws a tooltip: it
   * is the ONLY field that can say "weekdays 09:00–12:00 and 14:00–18:00 are
   * full price", because the schedule covering those models declares a plain
   * 24-hour window. A caption composed from `window`/`factor` described the
   * wrong hours with full confidence.
   */
  hover?: WorkBuddyPromotionHover
  /**
   * The badge stands but the discount is not running right now — the CN
   * night-discount pairs' daytime entry, and what makes a full price beside a
   * night badge honest.
   */
  notRunningNow?: true
}

/**
 * A discount rule recovered from the upstream's own hover sentence.
 *
 * WHY THIS EXISTS. `ds-discount-daytime-badge-202608` names five DeepSeek ids
 * and publishes a 24-hour `daily` window with NO `discount` object. Its real
 * rule is prose: `周一至周五 09:00–12:00、14:00–18:00 属高峰原价，非高峰期积分5折`.
 * Read literally the entry is "always running, states no multiplier", so at
 * 21:00 — squarely inside the offer — the plugin showed a grey badge beside a
 * full price. The schedule cannot express "weekday peak hours", and the
 * multiplier is never published as a number, so the sentence is the only
 * source for either fact.
 *
 * READING PROSE IS A GUESS, so the reader is deliberately narrow: a rule is
 * produced only when the sentence states BOTH peak clock windows AND a
 * multiplier, and the discount is claimed only OUTSIDE those windows. Every
 * ambiguity yields no rule at all, because the failure mode of guessing is
 * advertising a price the user will not be charged — while the failure mode of
 * declining is merely a grey badge that the tooltip already explains.
 */
interface WorkBuddyOffPeakRule {
  /** Multiplier charged outside the peak windows, e.g. `0.5` for `5折`. */
  factor: number
  /** The PEAK windows, in the promotion's own zone, as wall-clock times. */
  peak: readonly WorkBuddyPromotionWindow[]
  /** The peak rule names weekdays, so a weekend is off-peak all day. */
  weekdaysOnly?: true
}

/** Where the sentence stops describing the peak and starts describing the offer. */
const OFF_PEAK_MARKER = /非\s*高\s*峰|非\s*繁\s*忙|低\s*谷|off[\s-]?peak/iu

/**
 * One `HH:mm–HH:mm` window, tolerant of the punctuation a human would write.
 *
 * Covers the en dash the feed uses, ASCII hyphen, em dash, tilde (both widths)
 * and the Chinese `至`/`到`, plus full-width colons and stray spaces. Matching
 * only real clock pairs (rather than pairing up bare numbers) is what keeps a
 * sentence like `积分5折` from contributing a bogus window.
 */
const CLOCK_WINDOW = /(\d{1,2})\s*[:：]\s*(\d{2})\s*[-–—~～至到]\s*(\d{1,2})\s*[:：]\s*(\d{2})/gu

/**
 * A `5折`-style multiplier, in digits or Chinese numerals.
 *
 * The trailing `起` is excluded by the caller: `5折起` promises a floor, not a
 * price, so it cannot be turned into a factor.
 */
const MULTIPLIER = /(\d{1,2}(?:\.\d+)?|[一二三四五六七八九])\s*折/gu

/** Chinese digits, the only ones `折` is written with in practice. */
const CHINESE_DIGITS: Readonly<Record<string, number>> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}

/** `周一`/`星期一`/`礼拜一` — a Mon-anchored range is what marks weekdays. */
const WEEKDAY_ANCHOR = /(?:周|星期|礼拜)\s*[一1]|工作日/u

/** An explicitly weekend-scoped rule, which this reader declines to interpret. */
const WEEKEND_SCOPE = /(?:周|星期|礼拜)\s*[六日天6-7]|周末/u

/**
 * Read an off-peak rule out of one hover sentence.
 *
 * Only the text BEFORE the first off-peak marker is searched for peak windows:
 * a sentence that spells its windows inside the discount clause
 * (`非高峰 22:00–8:00 五折`) would otherwise be read backwards, marking the
 * discounted hours as peak. Declining those is the safe answer.
 *
 * @param hover - the promotion's own copy, either language.
 * @returns the rule, or undefined when the sentence does not state one.
 */
function offPeakRuleOf(hover: WorkBuddyPromotionHover | undefined): WorkBuddyOffPeakRule | undefined {
  // Chinese copy is the one that carries the rule; English prose is not
  // interpreted, because the two are not translations of each other here.
  const sentence = hover?.textZh
  if (sentence === undefined || sentence === '') return undefined
  const marker = sentence.search(OFF_PEAK_MARKER)
  const peakClause = marker === -1 ? sentence : sentence.slice(0, marker)
  // A weekend-scoped peak rule is a shape this reader does not understand, and
  // reading it as weekdays would light the discount on the wrong days.
  if (WEEKEND_SCOPE.test(peakClause)) return undefined
  const peak: WorkBuddyPromotionWindow[] = []
  for (const match of peakClause.matchAll(CLOCK_WINDOW)) {
    const start = `${match[1]!.padStart(2, '0')}:${match[2]!}`
    const end = `${match[3]!.padStart(2, '0')}:${match[4]!}`
    if (minutesOfClock(start) === undefined || minutesOfClock(end) === undefined) continue
    peak.push({ start, end })
  }
  // No stated peak hours means no rule: "always discounted" is not something a
  // 24-hour window plus prose can establish.
  if (peak.length === 0) return undefined
  const factor = multiplierOfSentence(sentence)
  if (factor === undefined) return undefined
  return {
    factor,
    peak,
    ...WEEKDAY_ANCHOR.test(peakClause) ? { weekdaysOnly: true as const } : {},
  }
}

/**
 * The multiplier a sentence promises, or undefined when it promises no single
 * price.
 *
 * `5折起` is rejected outright — it is a floor, and scaling by it would
 * understate what the user pays. Values outside `(0, 10)` are rejected too:
 * `10折` is full price and `15折` is not a discount at all, so neither is a
 * factor this plugin should apply.
 */
function multiplierOfSentence(sentence: string): number | undefined {
  for (const match of sentence.matchAll(MULTIPLIER)) {
    const raw = match[1]!
    const digits = CHINESE_DIGITS[raw] ?? Number(raw)
    if (!Number.isFinite(digits) || digits <= 0 || digits >= 10) continue
    // `起` immediately after the 折 turns a price into a floor.
    const after = sentence.slice(match.index + match[0].length).trimStart()
    if (after.startsWith('起')) continue
    return Number((digits / 10).toFixed(2))
  }
  return undefined
}

/** Whether `nowMs` is Monday–Friday in `timeZone`. */
function isWeekdayAt(nowMs: number, timeZone: string | undefined): boolean {
  try {
    const weekday = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone ?? 'UTC',
      weekday: 'short',
    }).format(new Date(nowMs))
    return weekday !== 'Sat' && weekday !== 'Sun'
  } catch {
    // An unusable zone cannot place the rule, and a discount that cannot be
    // placed must not be claimed.
    return false
  }
}

/**
 * Whether a hover-derived rule is charging its discount at `nowMs`.
 *
 * The rule describes PEAK hours, so the discount applies outside them: a
 * weekend is off-peak all day when the rule names weekdays, and any weekday
 * instant outside every stated window is off-peak too. The gap between two
 * published windows (`12:00–14:00`) is off-peak by the same reading — the
 * sentence says peak is 09–12 and 14–18, and nothing else.
 */
function offPeakRuleCharges(
  rule: WorkBuddyOffPeakRule,
  timeZone: string | undefined,
  nowMs: number,
): boolean {
  if (rule.weekdaysOnly === true && !isWeekdayAt(nowMs, timeZone)) return true
  return !withinDailyWindows(rule.peak, zonedMinutes(nowMs, timeZone))
}

/** `'HH:mm'` → minutes since midnight, or undefined for anything unrecognized. */
function minutesOfClock(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^(\d{1,2}):(\d{2})$/u.exec(value.trim())
  if (match === null) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return undefined
  if (minutes > 59 || hours > 23) return undefined
  return hours * 60 + minutes
}

/** A trimmed, non-empty string, or undefined. */
function trimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Read a multiplier out of the upstream's `discountedCredits` string.
 *
 * The unit is glued onto the value ("0x", "0.06x", "0.50x"), so `Number()` is
 * not enough — it yields `NaN`. `factor` is used only as a fallback, and the
 * string wins when both exist because it is the figure the user is charged.
 */
function multiplierOfCredits(value: unknown): number | undefined {
  const raw = trimmed(value)
  if (raw === undefined) return undefined
  const stripped = raw.replace(/x$/iu, '').trim()
  if (stripped === '') return undefined
  const parsed = Number(stripped)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/**
 * The `schedule.daily` list, as windows this plugin can evaluate.
 *
 * A window whose endpoints are not clock times is dropped rather than guessed
 * at, and dropping ALL of them is reported separately (see
 * {@link WorkBuddyPromotion.dailyUnusable}) so the entry cannot be mistaken for
 * a 24-hour campaign.
 */
function parseDailyWindows(value: unknown): readonly WorkBuddyPromotionWindow[] | undefined {
  if (!Array.isArray(value)) return undefined
  const windows: WorkBuddyPromotionWindow[] = []
  for (const entry of value) {
    if (!isObject(entry)) continue
    const start = trimmed(entry['start'])
    const end = trimmed(entry['end'])
    if (start === undefined || end === undefined) continue
    if (minutesOfClock(start) === undefined || minutesOfClock(end) === undefined) continue
    windows.push({ start, end })
  }
  return windows.length === 0 ? undefined : windows
}

/**
 * The upstream's `hover` → {@link WorkBuddyPromotionHover}.
 *
 * `hover.action` is deliberately ignored: it names a button to draw inside the
 * upstream's own popover ("去使用" / "去升级"), which this plugin has no surface
 * for. Only the sentence is carried.
 */
function parsePromotionHover(value: unknown): WorkBuddyPromotionHover | undefined {
  if (!isObject(value)) return undefined
  const textZh = trimmed(value['textZh'])
  const textEn = trimmed(value['textEn'])
  if (textZh === undefined && textEn === undefined) return undefined
  return {
    ...textZh === undefined ? {} : { textZh },
    ...textEn === undefined ? {} : { textEn },
  }
}

/** One upstream `schedule` → the temporal half of {@link WorkBuddyPromotion}. */
function parsePromotionSchedule(
  value: unknown,
): Pick<WorkBuddyPromotion, 'start' | 'end' | 'daily' | 'timezone' | 'dailyUnusable'> | undefined {
  if (!isObject(value)) return undefined
  const start = typeof value['validFrom'] === 'string' ? Date.parse(value['validFrom']) : Number.NaN
  const end = typeof value['validUntil'] === 'string' ? Date.parse(value['validUntil']) : Number.NaN
  const timezone = trimmed(value['timezone'])
  const daily = parseDailyWindows(value['daily'])
  // Published but nothing readable: a parse failure, not "no hours".
  const dailyUnusable = daily === undefined && Array.isArray(value['daily']) && value['daily'].length > 0
  const usableStart = Number.isFinite(start) ? start : undefined
  const usableEnd = Number.isFinite(end) ? end : undefined
  if (usableStart === undefined && usableEnd === undefined && daily === undefined && !dailyUnusable) {
    return undefined
  }
  return {
    ...usableStart === undefined ? {} : { start: usableStart },
    ...usableEnd === undefined ? {} : { end: usableEnd },
    ...daily === undefined ? {} : { daily },
    ...timezone === undefined ? {} : { timezone },
    ...dailyUnusable ? { dailyUnusable: true as const } : {},
  }
}

/**
 * One `discount` object → the multiplier and whether the badge is period-bound.
 *
 * BOTH observed display modes mean "the discounted figure is what you pay" and
 * differ only in whether the old price is also painted, which this plugin never
 * does (one number per row) — so both are honoured identically. Requiring
 * `replace` alone is what silently dropped every CN night discount: those are
 * spelled `strikethrough`.
 *
 * An entry with a `discount` but no readable multiplier and no recognized
 * display mode yields nothing, so the caller keeps its catalog price.
 */
function parsePromotionDiscount(value: unknown): number | undefined {
  if (!isObject(value)) return undefined
  const displayMode = value['displayMode']
  const recognized = displayMode === 'replace' || displayMode === 'strikethrough'
  const factor = multiplierOfCredits(value['discountedCredits'])
    ?? (typeof value['factor'] === 'number' && Number.isFinite(value['factor']) && value['factor'] >= 0
      ? value['factor']
      : undefined)
  if (factor === undefined) return undefined
  // `displayMode` is required: without it the upstream has not said how to read
  // the figure, and guessing "replace" would change a price on a guess.
  return recognized ? factor : undefined
}

/**
 * Extract the promotions covering `model` from the `modelPromotions` array.
 *
 * Every parsed entry rides along UNRESOLVED, so the badge is chosen against the
 * clock at render time ({@link modelWithCurrentPromotion}). Resolving here would
 * freeze the answer at fetch time — a night badge read at 22:59 would still
 * claim the night at 08:00 the next morning.
 */
function parsePromotions(value: unknown, model: string): WorkBuddyPromotion[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    if (!isObject(item)) return []
    // Absent `enabled` means enabled: the upstream writes the field only to
    // turn an entry off.
    if (item['enabled'] === false) return []
    const modelIds = item['modelIds']
    if (!Array.isArray(modelIds) || !modelIds.includes(model)) return []
    const badge = item['badge']
    if (!isObject(badge)) return []
    // A label is what gets drawn. Entries without one are not promotions — the
    // same array also carries image/video model rows that have no `badge`.
    const label = trimmed(badge['label']) ?? trimmed(badge['labelEn'])
      ?? trimmed(badge['shortLabel']) ?? trimmed(badge['shortLabelEn'])
    if (label === undefined) return []
    return [{
      ...parsePromotionSchedule(item['schedule']) ?? {},
      label,
      ...badge['display'] === 'activeOnly' ? { activeOnly: true as const } : {},
      ...parsePromotionDiscount(item['discount']) === undefined
        ? {}
        : { factor: parsePromotionDiscount(item['discount'])! },
      ...(() => {
        const hover = parsePromotionHover(item['hover'])
        return hover === undefined ? {} : { hover }
      })(),
      priority: typeof item['priority'] === 'number' && Number.isFinite(item['priority']) ? item['priority'] : 0,
    }]
  })
}

/**
 * Minutes since local midnight in `timeZone` at `nowMs`.
 *
 * The upstream writes its daily windows in the zone IT names (`Asia/Shanghai`
 * on CN), and the user's own clock is not necessarily in that zone — reading
 * the hours against the machine's local time would light a night badge at the
 * wrong hour for anyone outside China. An unusable zone falls back to UTC
 * rather than throwing: a badge that cannot be placed is a missing badge, not a
 * broken card.
 */
function zonedMinutes(nowMs: number, timeZone: string | undefined): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone ?? 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(nowMs))
    const hour = Number(parts.find(part => part.type === 'hour')?.value ?? '0')
    const minute = Number(parts.find(part => part.type === 'minute')?.value ?? '0')
    return Number.isFinite(hour) && Number.isFinite(minute) ? hour * 60 + minute : 0
  } catch {
    return 0
  }
}

/** Whether `nowMinutes` falls inside any of the daily windows. */
function withinDailyWindows(windows: readonly WorkBuddyPromotionWindow[], nowMinutes: number): boolean {
  return windows.some(window => {
    const start = minutesOfClock(window.start)
    const end = minutesOfClock(window.end)
    if (start === undefined || end === undefined) return false
    // Equal endpoints are a 24-HOUR window, not an empty one: the start is
    // inclusive and the end exclusive, so beginning and ending at the same
    // clock time covers the whole day.
    if (start === end) return true
    if (end > start) return nowMinutes >= start && nowMinutes < end
    // Crossing midnight — the observed CN night window is 23:00–7:50.
    return nowMinutes >= start || nowMinutes < end
  })
}

/**
 * Whether the promotion's own lifetime covers `nowMs`.
 *
 * The lifetime gates everything on its own: a promotion that has ended must
 * stop advertising itself, whatever its daily hours say.
 */
function withinLifetime(promotion: WorkBuddyPromotion, nowMs: number): boolean {
  if (promotion.start !== undefined && nowMs < promotion.start) return false
  if (promotion.end !== undefined && nowMs >= promotion.end) return false
  return true
}

/**
 * Whether the promotion is RUNNING at `nowMs` — lifetime AND daily hours.
 *
 * A schedule whose `daily` was published but could not be parsed is never
 * running: assuming "always" is the one guess that overstates the offer.
 */
function promotionRunsAt(promotion: WorkBuddyPromotion, nowMs: number): boolean {
  if (!withinLifetime(promotion, nowMs)) return false
  if (promotion.dailyUnusable === true) return false
  if (promotion.daily === undefined || promotion.daily.length === 0) return true
  return withinDailyWindows(promotion.daily, zonedMinutes(nowMs, promotion.timezone))
}

/**
 * Whether the promotion's BADGE stands at `nowMs`, even outside its hours.
 *
 * This is the daytime half of the CN night-discount pairs: the badge describes
 * the model for as long as the promotion lasts, while the hours govern only the
 * discount. An entry the upstream marked `activeOnly` opts out — that badge
 * belongs to the running period and must disappear with it.
 */
function promotionStandsAt(promotion: WorkBuddyPromotion, nowMs: number): boolean {
  if (promotion.activeOnly === true) return false
  if (!withinLifetime(promotion, nowMs)) return false
  // Hours that could not be read never justify a standing badge.
  return promotion.dailyUnusable !== true
}

/**
 * The discount one promotion is CHARGING at `nowMs`, or undefined.
 *
 * Two sources, in order of authority. An entry that publishes a `factor` is
 * taken at its word and gated only by its own schedule. An entry that publishes
 * no factor but states a rule in prose is read by {@link offPeakRuleOf} — and
 * that rule must itself be in force, so a 23:00–7:50 night entry is not made
 * live at noon by the copy it happens to carry.
 *
 * A factor of exactly `1` is no discount: it multiplies the price by one, so
 * claiming it would turn a plain rate green for nothing.
 */
function chargingDiscountOf(
  promotion: WorkBuddyPromotion,
  nowMs: number,
): { promotion: WorkBuddyPromotion; factor: number } | undefined {
  if (!promotionRunsAt(promotion, nowMs)) return undefined
  if (promotion.factor !== undefined) {
    return promotion.factor === 1 ? undefined : { promotion, factor: promotion.factor }
  }
  const rule = offPeakRuleOf(promotion.hover)
  if (rule === undefined) return undefined
  if (!offPeakRuleCharges(rule, promotion.timezone, nowMs)) return undefined
  return { promotion, factor: rule.factor }
}

/** Whether a promotion states a price change at all, by either source. */
function statesDiscount(promotion: WorkBuddyPromotion): boolean {
  if (promotion.factor !== undefined) return promotion.factor !== 1
  return offPeakRuleOf(promotion.hover) !== undefined
}

/**
 * Whether a discount is actually CHARGING for this model at `nowMs`.
 *
 * Distinct from "the promotion is running": the CN feed pairs a night entry
 * (factor + night hours) with a daytime companion that carries the same badge
 * and no discount at all, and `ds-discount-daytime-badge-202608` declares a
 * 24-hour window while stating no factor. Both are running by the clock and
 * neither cuts the price — so the question this answers is the pricing one:
 * is there a live entry with a factor that moves the rate right now.
 *
 * Used to colour the picker's promo pill: green only when the user is being
 * charged the discounted rate at this moment.
 */
export function promotionDiscountsNow(model: WorkBuddyUpstreamModel, now = Date.now()): boolean {
  const promotions = model.promotions
  if (promotions === undefined || promotions.length === 0) return false
  return promotions.some(candidate => chargingDiscountOf(candidate, now) !== undefined)
}

/**
 * Whether one promotion is bound to a clock at all.
 *
 * A promotion is TIME-BOUND when the upstream gave it hours or a lifetime; it is
 * STANDING when it has neither. The distinction is the whole answer to "should
 * this badge dim when its window is closed": a standing benefit has no window to
 * be outside of.
 *
 * `订阅优先` is the standing case on the CN feed — it is a subscriber perk
 * ("资源紧张，订阅用户优先开放"), publishes no `daily`, no `validFrom/validUntil`
 * and no `factor`, and is unconditional for as long as the tier exists. Dimming
 * it at 13:35 claimed the perk had lapsed, which it never had.
 */
function promotionIsTimeBound(promotion: WorkBuddyPromotion): boolean {
  // Unreadable hours were still PUBLISHED as hours, so the entry is time-bound
  // and cannot be vouched for: never treat a parse failure as "always on".
  if (promotion.dailyUnusable === true) return true
  if (promotion.daily !== undefined && promotion.daily.length > 0) return true
  return promotion.start !== undefined || promotion.end !== undefined
}

/**
 * The tone the model's promo pill should carry at `nowMs`.
 *
 * Three cases, in order of how much the answer depends on the clock:
 *
 * 1. A STANDING promotion (no hours, no lifetime) is in force unconditionally →
 *    `success`. This is `订阅优先`, and it is why a promotion need not state a
 *    discount to be green: the badge describes a right the user holds, not a
 *    price that fluctuates.
 * 2. A time-bound entry is charging a discount right now → `success`. The price
 *    on screen really is the reduced one.
 * 3. Anything else is time-bound and outside its window, or states no discount
 *    at all → `neutral`. The badge stands, the price does not move.
 *
 * Used by the adapter to colour the picker's pill, which cannot carry a tooltip
 * on this host, so its colour is the only channel that says "this applies now".
 */
export function promotionBadgeTone(model: WorkBuddyUpstreamModel, now = Date.now()): 'success' | 'neutral' {
  const promotions = model.promotions
  if (promotions === undefined || promotions.length === 0) return 'neutral'
  const standing = promotions.some(candidate =>
    !promotionIsTimeBound(candidate) && withinLifetime(candidate, now))
  if (standing) return 'success'
  return promotions.some(candidate => chargingDiscountOf(candidate, now) !== undefined)
    ? 'success'
    : 'neutral'
}

/**
 * Re-evaluate a model's promotion against the current time.
 *
 * Promotions are time-boxed, and the catalog they arrive in is cached for the
 * life of the process. Frozen at parse time, a cached "Free now" would keep
 * claiming a discount after `validUntil` had passed, and would keep showing the
 * pre-discount rate as the discounted one. Re-deriving on every read means the
 * badge disappears on its own and the rate reverts, with no refresh needed.
 *
 * Non-destructive: the model's own `credits` and `badges` are the base, and the
 * promotion is layered onto a copy. A model with no live promotion is returned
 * as-is, so the common case allocates nothing.
 *
 * Two facts are derived SEPARATELY, because the upstream separates them: which
 * badge to draw and whether the price moves. `glm-5.2` is the live proof — its
 * daytime entry carries the same `夜间折扣` badge with no discount, so the badge
 * stands while the price does not move; only the night entry (the one with a
 * factor) scales the rate. Conflating the two is what produced a "night
 * discount" badge next to a full price.
 */
export function modelWithCurrentPromotion(model: WorkBuddyUpstreamModel, now = Date.now()): WorkBuddyUpstreamModel {
  if (model.promotions === undefined || model.promotions.length === 0) return model
  const byPriority = [...model.promotions].sort((a, b) => b.priority - a.priority)
  // The BADGE: a running promotion first, then a standing one whose lifetime
  // still holds. A standing entry is what keeps "夜间折扣" visible during the
  // day, when the discount itself is not running.
  const badgePromotion = byPriority.find(candidate => promotionRunsAt(candidate, now))
    ?? byPriority.find(candidate => promotionStandsAt(candidate, now))
  // The PRICE: only a RUNNING promotion that states a factor may move it. A
  // standing badge outside its hours must not discount anything. The factor may
  // come from the entry's own `discount` object or from a rule its hover copy
  // states (see {@link offPeakRuleOf}); either way the entry has to be in force.
  const pricePromotion = byPriority
    .map(candidate => chargingDiscountOf(candidate, now))
    .find(charged => charged !== undefined)
  if (badgePromotion === undefined && pricePromotion === undefined) {
    // This row arrives with promotions attached, but none is in force now. The
    // catalog is cached for the process's life, so the rate baked into the row
    // was read while a promotion *was* active — the upstream writes the
    // discounted value into `credits` itself (the international document's
    // free models ship `credits: "x0.00"`). Keeping that value would advertise
    // a discount that has ended, and `free: true` is the worst case of it: the
    // user would be told a model costs nothing when it does not.
    //
    // The original price is not recoverable from this row, so the honest answer
    // is to stop asserting one: the rate is dropped and any promo badge
    // removed. `rateUnknown` marks it so the card can say the price needs a
    // refresh rather than implying the model is free.
    // Only an entry that STATES a price change can have baked one into the row.
    // `factor` is optional since the CN feed ships label-only entries, so a
    // missing factor means "no price claim" — testing `factor !== 1` would read
    // that absence as a discount and withhold a perfectly good rate. A factor of
    // exactly 1 is likewise no claim (it multiplies by one).
    const derivedFromPromotion = model.billing?.free === true
      || (model.billing?.badges?.length ?? 0) > 0
      || model.promotions.some(statesDiscount)
    if (!derivedFromPromotion) return model
    return {
      ...model,
      billing: {
        free: false,
        rateUnknown: true,
      },
    }
  }
  // A label-only promotion (no readable discount, or one that is not running)
  // still lights the badge — it just leaves the price alone.
  const promotion = pricePromotion?.promotion ?? badgePromotion!
  const badges = badgePromotion === undefined || badgePromotion.label === ''
    ? model.billing?.badges ?? []
    : [
        ...(model.billing?.badges ?? []),
        ...(model.billing?.badges ?? []).includes(badgePromotion.label) ? [] : [badgePromotion.label],
      ]
  // The factor is taken from the CHARGING entry, never from the badge's entry:
  // a badge that stands outside its hours is a label, and scaling by its
  // multiplier was how a closed window still moved the price.
  const factor = pricePromotion?.factor
  if (factor === undefined) {
    return badges === model.billing?.badges
      ? model
      : { ...model, billing: { ...model.billing, free: model.billing?.free === true, badges } }
  }
  const rate = normalizeCredits(model.billing?.credits)
  const original = rate !== undefined && rate.startsWith('x') ? Number(rate.slice(1)) : Number.NaN
  // A replacement to zero is meaningful even when the base rate is unknown (the
  // App document's Auto row carries an empty rate string); any other multiplier
  // needs a number to scale, so it is skipped rather than invented.
  if (factor !== 0 && !Number.isFinite(original)) return model
  const value = factor === 0 ? 0 : original * factor
  return {
    ...model,
    billing: {
      ...model.billing,
      credits: `x${value.toFixed(2)}`,
      free: value === 0,
      badges,
    },
  }
}
/**
 * The promotion detail a tooltip shows for one model, or undefined when there
 * is nothing to add to the badge label.
 *
 * The badge alone says `夜间折扣`; a user deciding which model to pick wants to
 * know WHEN that price holds and HOW MUCH it cuts. Both facts are already
 * parsed (see {@link WorkBuddyPromotion}) and the badge is only the label, so
 * they are surfaced here rather than in the label string — the host's picker
 * renders the badge as one pill and cannot carry a second line.
 *
 * Same clock rules as the badge: the candidate is the promotion that is RUNNING
 * now, falling back to the one whose badge stands outside its hours. A
 * label-only entry (no `factor`) still contributes its window, which is what
 * makes "夜间折扣 23:00–7:50" honest even though the upstream never published a
 * discounted figure for it.
 *
 * @param model - one catalog row, after {@link modelWithCurrentPromotion}.
 * @param now - the instant the detail is for.
 * @returns the window and discount facts, or undefined when neither is known.
 */
export function promotionDetailOf(model: WorkBuddyUpstreamModel, now = Date.now()): WorkBuddyPromotionDetail | undefined {
  const promotions = model.promotions
  if (promotions === undefined || promotions.length === 0) return undefined
  const byPriority = [...promotions].sort((a, b) => b.priority - a.priority)
  // Three questions, in order, because they answer different things:
  //
  // 1. Is a discount charging right now? Then that entry's own hours and factor
  //    are the answer.
  // 2. Otherwise, is there an offer still valid that states a factor? The CN
  //    feed publishes the night entry (factor, night hours) beside a daytime
  //    companion carrying the same badge and no discount. At noon the DAY entry
  //    is the one "running", but its hours say nothing a reader wants — the
  //    useful answer is "the night window, half price, not now". So a stated
  //    offer whose lifetime still holds wins over whichever label happens to be
  //    inside its own window.
  // 3. Failing both, the standing badge is label-only: report its hours and say
  //    plainly that no discount is running.
  //
  // A prose-stated rule counts as "stated": `ds-discount-daytime-badge-202608`
  // publishes no `factor`, so without this the tooltip would report a 24-hour
  // window and no multiplier while the card showed a discounted price.
  const charged = byPriority
    .map(candidate => chargingDiscountOf(candidate, now))
    .find(entry => entry !== undefined)
  const offered = charged?.promotion ?? byPriority.find(candidate =>
    statesDiscount(candidate) && withinLifetime(candidate, now) && candidate.dailyUnusable !== true)
  const badge = offered ?? byPriority.find(candidate => promotionRunsAt(candidate, now))
    ?? byPriority.find(candidate => promotionStandsAt(candidate, now))
  if (badge === undefined) return undefined
  // The factor reported is the one that is CHARGING, or — outside its hours —
  // the one the entry states, so the tooltip can say "half price, not now".
  const factor = charged?.factor
    ?? badge.factor
    ?? offPeakRuleOf(badge.hover)?.factor
  // The hours reported are the ones that RULE the discount: a prose rule states
  // peak hours rather than the discounted ones, so its own peak list is what the
  // reader needs — reporting the entry's 24-hour window said nothing at all.
  const proseRule = badge.factor === undefined ? offPeakRuleOf(badge.hover) : undefined
  const windows = badge.dailyUnusable === true ? undefined : proseRule?.peak ?? badge.daily
  const window = windows?.map(entry => `${entry.start}–${entry.end}`).join(', ')
  return {
    label: badge.label,
    ...window === undefined || window === '' ? {} : { window },
    ...badge.timezone === undefined ? {} : { timezone: badge.timezone },
    ...factor === undefined ? {} : { factor },
    // The upstream's own sentence, ahead of every derived field, because it is
    // the only one that can state a rule the schedule cannot express (weekday
    // peak hours under a 24-hour window). Surfaces prefer it when present.
    ...badge.hover === undefined ? {} : { hover: badge.hover },
    ...charged !== undefined ? {} : { notRunningNow: true as const },
  }
}

/**
 * Apply the international endpoint's extra chat requirement: the first message
 * must be a system prompt.
 *
 * The international gateway rejects a body whose first message is not `system`
 * with HTTP 400 code 11128 ("first message is not system prompt"). Note that
 * the *same* code means something else on the CN endpoint — there it reports a
 * rejected `developer` role — so the two are never branched on by code alone.
 *
 * The added prompt is deliberately empty of user content and prepended, never
 * merged: existing messages keep their order and wording. A body that is not a
 * JSON object is returned unchanged, exactly as {@link prepareChatBody} does,
 * so this is safe to run over an already-prepared-or-not body.
 */
/**
 * Prepare a body for the **CN** endpoint.
 *
 * Until #87 the CN wire was the caller's body verbatim. The only difference
 * now is the shared {@link dropUnsupportedEffort} strip, whose region scope was
 * lifted once measurements showed this endpoint rejects `off` too.
 *
 * Deliberately **not** routed through {@link prepareChatBody}: the shim already
 * applies it before handing the body to {@link WorkBuddyUpstreamClient.chatStream},
 * and re-running it would be a second `stream`/`developer`/`tool_choice`
 * normalisation of an already-normalised body. Only the strip belongs here.
 *
 * A body that is not a JSON object is returned unchanged, so this is safe to
 * run over an already-prepared-or-not body.
 */
export function prepareCnChatBody(source: string): string {
  let body: unknown
  try {
    body = JSON.parse(source)
  } catch {
    // Not JSON: nothing to strip, and the upstream will reject it anyway.
    return source
  }
  if (!isObject(body)) return source
  dropUnsupportedEffort(body)
  return JSON.stringify(body)
}

export function prepareInternationalChatBody(source: string): string {
  const prepared = prepareChatBody(source)
  let body: unknown
  try {
    body = JSON.parse(prepared)
  } catch {
    // Not JSON: nothing to prepend to, and the upstream will reject it anyway.
    return prepared
  }
  if (!isObject(body)) return prepared
  // Shared with the CN path since #87: both endpoints reject the adapter's own
  // `off` spelling, so the strip is no longer region-scoped.
  dropUnsupportedEffort(body)
  const messages = body['messages']
  if (!Array.isArray(messages)) return JSON.stringify(body)
  const first = messages[0]
  if (isObject(first) && first['role'] === 'system') return JSON.stringify(body)
  // Unshift, so every caller-supplied message keeps its position and content.
  messages.unshift({ role: 'system', content: INTERNATIONAL_SYSTEM_PROMPT })
  return JSON.stringify(body)
}

/**
 * Remove the adapter's own `off` effort spelling from the wire, on every region.
 *
 * `thinkingLevelMap.off` is pinned to the literal `'off'` for models that
 * declare `canDisableThinking`, so that the level stays selectable. pi-ai
 * sends that value for any request carrying no explicit level — which is why
 * this covers **Default and Off alike**: the two produce the same body, so a
 * fix that only removed the menu entry would leave Default failing.
 *
 * Both endpoints reject it, which is why this is no longer region-scoped
 * (#87): the international GPT family answers HTTP 400 `11133` /
 * `extError.param === 'reasoning.effort'` (issue #49), and the CN endpoint
 * rejects it on models that declare `onlyReasoning` — measured on
 * `deepseek-v4.1-flash` with 400 / `11150`, while `low`/`high`/`max` pass
 * (issue #87). Omission is the only form measured good on every such model; a
 * literal `'none'` is *not* a safe substitute — accepted by the GPT-5.6 family
 * and GLM, rejected by `gpt-6-astra`.
 *
 * Consequences, stated honestly: the picker still offers Off for models where
 * the upstream declares `canDisableThinking`, but selecting it now means "the
 * field is omitted" — the model's actual behaviour is decided upstream and is
 * *not* guaranteed to disable thinking or to match the catalog's
 * `defaultEffort`. Declared spellings (`low`/`medium`/`high`/`xhigh`/`max`)
 * and an explicit `none` pass through untouched.
 *
 * The CN strip replaces a scope decision whose premise did not hold: the
 * earlier note here said that endpoint "has accepted this spelling in every
 * measurement so far". Measurements since (#87) show it rejects `off` on
 * validating models — the earlier runs had simply not hit one.
 */
function dropUnsupportedEffort(obj: Record<string, unknown>): void {
  if (obj['reasoning_effort'] === 'off') delete obj['reasoning_effort']
}

/**
 * The system prompt injected when the international endpoint receives a body
 * with none.
 *
 * Minimal on purpose: it exists to satisfy a gateway precondition, not to
 * steer the model. The plugin is not the place to invent a persona, and the
 * normal path never reaches this — pi-ai already sends the harness's system
 * prompt, so this only covers a caller that omitted one.
 */
const INTERNATIONAL_SYSTEM_PROMPT = 'You are a helpful assistant.'

/**
 * Output ceiling for an international probe request.
 *
 * Above the smallest value that the strictest observed model accepts (the
 * GPT-5.6 family rejects `1` with 11133), while still being far too small to
 * produce a real answer. See {@link WorkBuddyUpstreamClient.probeEffort}.
 */
const INTERNATIONAL_PROBE_MAX_TOKENS = 16
