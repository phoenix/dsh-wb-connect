/**
 * The `workbuddy` pi-ai provider: one loopback-backed adapter registered
 * into the Harness LLM seam, assembled from public `dsh-llm-pi-ai`
 * extension points the way `dsh-codex-connect` assembles its Codex route.
 *
 * @module dsh-workbuddy-connect/adapter
 */

import { createProvider } from '@earendil-works/pi-ai'
import type { Api, AuthContext, CredentialStore, Model, ModelThinkingLevel, Provider, ThinkingLevelMap } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { ReasoningEffortId, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { LlmModelBadge, LlmModelInfo, LlmResolvedModelInfo, PreparedAdapterCall, ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { PiAiAdapterOptions, ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { WorkBuddyCredentialStore } from './auth.ts'
import type { WorkBuddyCatalog, WorkBuddyModelInfo } from './catalog.ts'
import type { WorkBuddyProbeRecord } from './probe-store.ts'
import type { WorkBuddyShim } from './shim.ts'
import { normalizeCredits, promotionBadgeTone, promotionDetailOf, type WorkBuddyRegion } from './upstream.ts'

/** Provider route this bundle owns. */
export const WORKBUDDY_PROVIDER = 'workbuddy'

/** Provider idle ceiling while one stream read is outstanding. */
export const WORKBUDDY_STREAM_IDLE_TIMEOUT_MS = 300_000

/**
 * Image-request budgets at the dsh-llm-pi-ai defaults; the profile type made
 * them required in 0.1.1-rc.2, and the retained-image count pair joined them
 * in 0.2.2. They bound requests to models whose catalog entry declares
 * `supportsImages`; text-only models never receive images.
 *
 * `requestImageBudgetCount` joined the type in 0.3.0: the aggregate budget is
 * split into a fixed number of equal shares (host default 20), so each image
 * gets `maxRequestImageBytes / requestImageBudgetCount` base64 bytes. The
 * hand-built profile carries the host default explicitly.
 */
const REQUEST_IMAGE_BUDGETS = {
  maxRequestImageBytes: 20_971_520,
  maxRequestImages: 50,
  requestImageBudgetCount: 20,
  imageOffloadCountQuantum: 10,
  requestImagePixelBudget: 4_194_304,
  requestImageMaxBytes: 1_048_576,
} as const

/**
 * Inert pi-ai auth plane. The workbuddy route authenticates only through the
 * shim shared secret resolved per request by `resolveApiKey`, so pi-ai's own
 * credential lifecycle and ambient discovery must never manufacture a
 * credential for it. `PiAiAdapterOptions.auth` is required since 0.1.1-rc.2;
 * every ambient question here answers "nothing stored, nothing set".
 */
const INERT_AUTH: { credentials: CredentialStore; authContext: AuthContext } = {
  credentials: {
    async read() { return undefined },
    async list() { return [] },
    async modify() {
      throw new Error('dsh-workbuddy-connect: the workbuddy route has no pi-ai credential lifecycle')
    },
    async delete() {},
  },
  authContext: {
    async env() { return undefined },
    async fileExists() { return false },
  },
}

/** No per-token pricing is knowable for a subscription quota; report zero. */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const

/**
 * Translate the request-image contract across the two attachment-service
 * generations a link-installed plugin can straddle.
 *
 * A `link:` install resolves its platform imports from the *repository's*
 * node_modules (Node follows the symlink's real path), so this adapter always
 * runs against the pi-ai it was built with — while the attachment service
 * comes from the host. Those two generations disagree on what
 * `readImageRequest(ref, policyOrTarget)` receives:
 *
 * - dsh-attachment-local ≤0.1.5: a route policy `{ maxPixels, maxBytes }`,
 *   and `validatePolicy` throws `Image request maxPixels must be a positive
 *   integer.` when `maxPixels` is missing.
 * - 0.1.6+: a per-image target `{ width, height, maxBytes }` with no
 *   `maxPixels` at all, validated by `validateTarget`.
 *
 * A 0.1.6-built pi-ai on a 0.1.5 host therefore hands the old store a target
 * the old store rejects, and every image-bearing request fails before it is
 * sent. The wrapper below fills the route's own pixel budget into a target
 * that lacks it: the 0.1.5 store then computes the same dimensions pi-ai's
 * budget already chose, and a 0.1.6 store ignores the extra key.
 */
function withLegacyImageBudget(store: AttachmentStore): AttachmentStore {
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property === 'imageHostPath') {
        // The access resolver calls through this proxy; keep the concrete
        // store as `this` for implementations that use private fields.
        return target.imageHostPath.bind(target)
      }
      if (property !== 'readImageRequest') return Reflect.get(target, property, receiver)
      return (...args: Parameters<AttachmentStore['readImageRequest']>) => {
        const [ref, policy, signal] = args
        // The ≤0.1.5 store's own validity rule is "safe integer AND positive";
        // a present-but-non-positive maxPixels would pass an isSafeInteger-only
        // check and still be rejected there, so it is replaced too.
        const present = (policy as { maxPixels?: number } | undefined)?.maxPixels
        const withPixels = Number.isSafeInteger(present) && (present as number) > 0
          ? policy
          : { ...policy, maxPixels: REQUEST_IMAGE_BUDGETS.requestImagePixelBudget } as typeof policy
        return target.readImageRequest(ref, withPixels, signal)
      }
    },
  })
}

/**
 * The suffix appended to a model's display name so its billing rate is visible
 * wherever the name is shown.
 *
 * The separator is a middle dot rather than a hyphen or colon: model names
 * already contain hyphens (`GLM-5.3-Flash`, `Deepseek-V4-Flash`), so a hyphen
 * separator would be ambiguous about where the name ends and the rate begins.
 */
const RATE_SEPARATOR = ' · '

/**
 * The billing rate as it rides a model's display name.
 *
 * Only the RATE goes into the name now. The promo badges (`限时免费`,
 * `夜间折扣`) used to be concatenated here too, which is why the composer
 * seat showed them as plain text while the settings card showed them as tinted
 * chips. The host has carried a first-class badge field all along
 * (`LlmModelInfo.badge` → `ModelCatalogModel.badge`, rendered by `ModelSelect`
 * as a `Tag`), so the badges moved there and this suffix is back to the one
 * fact that has no field of its own.
 *
 * This is display-only and cannot affect routing: the wire request is built
 * from `model.id` (pi-ai's completions API sets `model: model.id`), the
 * selection a picker submits is `{provider, model: id, reasoningEffort}`, and
 * `dsh-llm` validates `name` as a non-empty string without comparing its
 * contents. Nothing in the host resolves a model *by* name.
 */

/**
 * The catalog display suffix: the billing rate, or undefined when the row
 * carries none. Promo badges are NOT part of it — see {@link badgeFor}.
 */
function displaySuffix(info: WorkBuddyModelInfo): string | undefined {
  const rate = normalizeCredits(info.billing?.credits)
  return rate === undefined || rate === '' ? undefined : rate
}

/**
 * The `badge` slot for one model, spreadable into the info object.
 *
 * Kept as a spread-helper rather than inlined because `badge` is optional: the
 * host omits the field for a model whose promotion has ended, and writing
 * `badge: undefined` would still be a present key to any consumer that tests
 * `'badge' in info` instead of reading the value.
 */
function badgeField(info: WorkBuddyModelInfo): { badge?: LlmModelBadge } {
  const badge = badgeFor(info)
  return badge === undefined ? {} : { badge }
}

/** Append the billing rate to one model's display name. */
function withCatalogDisplay(name: string, info: WorkBuddyModelInfo): string {
  const suffix = displaySuffix(info)
  return suffix === undefined ? name : `${name}${RATE_SEPARATOR}${suffix}`
}

/**
 * The hover caption for one model: what its promotion actually means.
 *
 * This rides `description` because that is the only free-form string the LLM
 * seam carries that the picker does NOT print as body text (`ModelSelect`
 * renders `name` and `badge`; `description` reaches the browser unused). That
 * makes it the one channel a non-interactive label can put a tooltip on without
 * a second network read.
 *
 * The text is built here rather than in the browser half because the promotion
 * facts live on the catalog row, which the browser never sees: it only receives
 * `name`, `description` and `badge` through this seam.
 *
 * Wording is deliberately language-neutral where it must be — the seam has no
 * locale service, so a translated sentence here would freeze the UI language at
 * Host startup. The hours, the zone and the multiplier read the same in every
 * language; only the joining punctuation is fixed.
 */
function promotionCaption(info: WorkBuddyModelInfo): string | undefined {
  // Re-derived at read time, never cached: `ModelSelect`'s label re-renders on
  // its own schedule, and a caption frozen at fetch time would describe a
  // window that has since opened or closed.
  const detail = promotionDetailOf(info)
  if (detail === undefined) return undefined
  // THE UPSTREAM'S OWN SENTENCE WINS. It is the only source that can state a
  // rule the schedule cannot express: `ds-discount-daytime-badge-202608`
  // declares `daily: 0:00–23:59` (which reads as "discounted all day") while its
  // copy says weekdays 09:00–12:00 and 14:00–18:00 are full price. A caption
  // composed from the window alone therefore stated the wrong hours, and stated
  // them confidently. Its absence is not fatal — the derived line below still
  // carries the hours for entries that publish no copy.
  const upstream = detail.hover?.textZh ?? detail.hover?.textEn
  if (upstream !== undefined && upstream !== '') return upstream
  const parts: string[] = []
  if (detail.window !== undefined && detail.window !== '') {
    parts.push(detail.timezone === undefined || detail.timezone === ''
      ? detail.window
      : `${detail.window} ${detail.timezone}`)
  }
  if (detail.factor === 0) parts.push('free')
  else if (detail.factor !== undefined) parts.push(`${Math.round((1 - detail.factor) * 100)}% off`)
  if (detail.notRunningNow === true) parts.push('badge stands all day; the price drops only during these hours')
  return parts.length === 0 ? undefined : parts.join(' · ')
}

/**
 * The `description` slot for one model, spreadable into the info object.
 *
 * Omitted rather than written as `undefined` for the same reason as
 * {@link badgeField}: a present-but-undefined key is not the same thing as an
 * absent one to consumers that test for membership.
 */
function captionField(info: WorkBuddyModelInfo): { description?: string } {
  const caption = promotionCaption(info)
  return caption === undefined ? {} : { description: caption }
}

/**
 * The promo badges as the host's own badge field, or undefined when the row
 * carries none.
 *
 * `LlmModelBadge` holds ONE label, while a row can be tagged with several
 * (`订阅优先` on the CN catalog sits beside the night-discount entries). The
 * first one is used and the rest are left off rather than concatenated: the
 * host renders the badge as a single pill, and joining two labels into one pill
 * would read as a single promotion that does not exist. The text is the
 * upstream's own spelling, verbatim, because the seam carries no locale service.
 *
 * THE TONE IS THE DISCOUNT STATE, and that is the whole point of reading it at
 * selection time rather than once per fetch:
 *
 * - `success` (the host's green) — a discount is actually charging right now.
 * - `neutral` (grey) — the badge stands but the price is the full one, either
 *   because the offer's hours are closed or because it never stated a discount.
 *
 * Without this, a green `夜间折扣` pill sat beside a full price all day, which is
 * exactly the pairing users read as a bug. The colour now answers "am I being
 * charged the discounted rate at this moment" without a tooltip, which matters
 * because the picker's pill is drawn by whichever plugin owns that single slot
 * and this plugin cannot attach a tooltip to it.
 *
 * Re-derived per call, never cached: the window opens and closes on the clock,
 * and `listModels` is re-read on selection anyway.
 */
function badgeFor(info: WorkBuddyModelInfo): LlmModelBadge | undefined {
  const label = info.billing?.badges?.[0]
  if (label === undefined || label === '') return undefined
  return { text: label, tone: promotionBadgeTone(info) }
}

/** Constructor dependencies. */
export interface WorkBuddyAdapterOptions {
  providerId?: string
  displayName?: string
  /**
   * Which endpoint this adapter serves, from the variant descriptor. Decides
   * only whether the CN `onlyReasoning` veto hides `off` (#87); defaults to
   * `'cn'`, the same legacy default `providerId` carries.
   */
  region?: WorkBuddyRegion
  /**
   * Retry policy this route serves, resolved by the caller from its plugin
   * config. An adapter cannot read plugin config, and the value it would
   * otherwise capture — normal mode, 5 retries, 500 ms → 10 s backoff — is too
   * short to outlast WorkBuddy's multi-minute upstream outages, which surface
   * as `TypeError: fetch failed` once the budget runs out. Omission keeps
   * those defaults, so an unconfigured user is unaffected.
   */
  retryPolicy?: ResolvedRetryPolicy
  shim: WorkBuddyShim
  store: WorkBuddyCredentialStore
  catalog: WorkBuddyCatalog
  /** Resolve the durable attachment service at request time, when present. */
  resolveAttachments?: () => AttachmentStore | undefined
  /** Resolve one image's path in the current model-tool execution world. */
  resolveImageAccess?: NonNullable<PiAiAdapterOptions['resolveImageAccess']>
  /**
   * Look up a local probe observation for a model. Consulted only for rows the
   * upstream left undeclared; absent means declared-set-only behavior.
   */
  observe?: (modelId: string) => WorkBuddyProbeRecord | undefined
  /**
   * Model ids the current account has hidden from the picker, resolved per
   * read so an account switch is honored without rebuilding the adapter.
   *
   * Hiding is a *listing* concern only: `buildModels()` keeps serving the full
   * catalog because pi-ai's `resolveModel`/`prepareCall` resolve from the same
   * snapshot `listModels` reads — filtering the descriptors there would make a
   * hidden model unresolvable and break sessions already using it. The filter
   * therefore lives in this adapter's `listModels` override alone.
   */
  hidden?: () => readonly string[]
}

/** What {@link createWorkBuddyAdapter} hands back. */
export interface WorkBuddyAdapter {
  adapter: PiAiAdapter
  /** Rebuild the adapter's provider snapshot; call after a catalog update. */
  invalidate: () => void
}

/**
 * Resolve a WorkBuddy model's reasoning capability into pi-ai's
 * `thinkingLevelMap` (every level pinned to its wire spelling or `null` for
 * unsupported), mirroring `dsh-llm-pi-ai`'s own `resolveModelReasoning`.
 *
 * Two sources, strictly ordered (`docs/reasoning-effort-probe-plan.md` §5):
 *
 * 1. **The declared set.** When the upstream declares a non-empty
 *    `supportedEfforts`, exactly those values are offered and nothing else.
 *    This always wins: an observation never widens or narrows a declared set.
 * 2. **A local observation.** Rows without a declared set (the older
 *    `{effort, summary}` shape) normally get no control at all — their
 *    selectable set is client-side knowledge the catalog does not carry, and
 *    the desktop app differs per model there. If the user authorized a probe
 *    and it established that the upstream *validates* the parameter, the
 *    verified spellings are offered.
 *
 * A `non-validating` observation deliberately yields no control: the upstream
 * accepts values that cannot exist (measured on `glm-5.2`), so every per-level
 * acceptance it produced would be a false positive.
 *
 * `off` is offered only when the upstream declares `canDisableThinking: true`.
 * It is never probed — disabling thinking is a separate capability, and the
 * per-model acceptance of `off` cannot be inferred from the row's shape.
 *
 * The CN endpoint vetoes `off` further, on models declaring `onlyReasoning`
 * (#87) — see {@link region} below. That rule is deliberately region-scoped:
 * the contradiction it resolves was measured on the CN catalog, and applying
 * it everywhere would have changed which levels the international picker
 * offers, which is outside this issue.
 *
 * The offered set is described internally as "verified accepted", never as
 * "verified effective": acceptance proves the upstream did not reject the
 * spelling, not that it changes what the model does.
 *
 * @param region - the endpoint this descriptor is for. Decides only whether
 * the `onlyReasoning` veto applies; every other rule is shared. Passed from
 * the variant descriptor, never inferred from a model id or a name.
 */
export function reasoningFields(
  info: WorkBuddyModelInfo,
  observed?: WorkBuddyProbeRecord,
  region: WorkBuddyRegion = 'cn',
): { reasoning: boolean; thinkingLevelMap?: ThinkingLevelMap } {
  const reasoning = info.reasoning
  if (reasoning === undefined || reasoning.supports !== true) {
    // Not a reasoning model: pi-ai reads a falsy `reasoning` as "off only".
    return { reasoning: false }
  }
  const declared = reasoning.supportedEfforts
  const efforts = declared !== undefined && declared.length > 0
    ? declared
    // Only a validating observation may supply a set, and only for rows the
    // upstream left undeclared.
    : observed?.validation === 'validating' && observed.efforts.length > 0
      ? observed.efforts
      : undefined
  if (efforts === undefined) {
    // Undeclared and unobserved (or observed as non-validating): no thinking
    // control, and no `reasoning_effort` on the wire.
    return { reasoning: false }
  }
  const map: Record<ModelThinkingLevel, string | null> = {
    // Probing never grants `off`; only an explicit declaration does.
    //
    // On CN, `onlyReasoning` vetoes it even when declared (#87). That catalog
    // ships both flags true on `deepseek-v4.1-flash` and `kimi-k2.8-preview`,
    // which cannot both hold — a model that only ever reasons has no
    // non-thinking mode to select — and the endpoint sides with
    // `onlyReasoning`, answering HTTP 400 (「模型不支持该思考强度」) for every
    // `off` request. Offering a level that is certain to fail is worse than not
    // offering it, so the contradiction is resolved toward the flag the wire
    // agrees with.
    //
    // Scoped to CN on purpose: the international catalog does not carry this
    // contradiction, and hiding Off there would remove a level those models
    // can still use. The request layer strips the spelling in both regions
    // (`dropUnsupportedEffort`), so a model whose flags flip between catalog
    // reads cannot put `off` on the wire either way.
    off: reasoning.canDisableThinking === true
      && (region !== 'cn' || reasoning.onlyReasoning !== true)
      && declared !== undefined && declared.length > 0 ? 'off' : null,
    // `minimal` is not in the upstream effort vocabulary (EFFORT_VALUES), so
    // no declared set — and no probe candidate — can ever contain it.
    minimal: null,
    low: efforts.includes('low') ? 'low' : null,
    medium: efforts.includes('medium') ? 'medium' : null,
    high: efforts.includes('high') ? 'high' : null,
    xhigh: efforts.includes('xhigh') ? 'xhigh' : null,
    max: efforts.includes('max') ? 'max' : null,
  }
  return { reasoning: true, thinkingLevelMap: map as ThinkingLevelMap }
}

/** Build one pi-ai model descriptor pointing at the loopback shim. */
function toPiModel(info: WorkBuddyModelInfo, baseUrl: string, observed: WorkBuddyProbeRecord | undefined, providerId: string, region: WorkBuddyRegion): Model<Api> {
  return {
    id: info.id,
    name: info.name,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    input: info.supportsImages === true ? ['text', 'image'] : ['text'],
    ...reasoningFields(info, observed, region),
    cost: NO_COST,
    contextWindow: info.contextWindow,
    maxTokens: info.maxTokens,
    // pi-ai cannot infer WorkBuddy's field spelling from the shim's random
    // loopback URL, so name the upstream-required field explicitly.
    compat: { maxTokensField: 'max_tokens' },
  } as unknown as Model<Api>
}

/**
 * Assemble the adapter. The provider's `getModels` reads the live catalog,
 * and every model's `baseUrl` is re-resolved per read so the shim's
 * ephemeral port applies from the first snapshot after startup.
 *
 * The profile is constructed by hand rather than through dsh-llm-pi-ai's
 * internal `resolveProfiles()`: that helper is not part of the package's
 * public export surface (root entry, `lib/` deep imports blocked by the
 * exports map, `src/` not shipped), so hand-assembly is the only supported
 * path and every newly required field must be adopted here explicitly —
 * `modelErrors` since 0.1.5-alpha.2 (#12).
 */
export function createWorkBuddyAdapter(options: WorkBuddyAdapterOptions): WorkBuddyAdapter {
  const { shim, store, catalog, resolveAttachments, resolveImageAccess, observe, hidden } = options
  const providerId = options.providerId ?? WORKBUDDY_PROVIDER
  const displayName = options.displayName ?? 'WorkBuddy'
  const region = options.region ?? 'cn'

  const buildModels = (): Model<Api>[] => {
    // The OpenAI SDK pi-ai drives appends `/chat/completions` to baseURL,
    // so the shim's routes line up with the `/v1` prefix in place.
    const baseUrl = `${shim.baseUrl()}/v1`
    return catalog.current().map(info => toPiModel(info, baseUrl, observe?.(info.id), providerId, region))
  }

  const base = createProvider({
    id: providerId,
    name: displayName,
    auth: {
      apiKey: {
        name: 'WorkBuddy OAuth bearer token',
        async resolve({ credential }) {
          const apiKey = credential?.key
          return apiKey === undefined || apiKey.length === 0
            ? undefined
            : { auth: { apiKey }, source: 'WorkBuddy' }
        },
      },
    },
    models: buildModels(),
    api: openAICompletionsApi(),
  })

  // `getModels` is delegated to a live read (the reuse-catalog pattern from
  // dsh-llm-pi-ai): stream dispatch still runs through the constructed
  // provider, while the catalog answer tracks the upstream refresh.
  const provider: Provider = { ...base, getModels: () => buildModels() }

  const profile: ResolvedPiAiProviderProfile = {
    provider: providerId,
    displayName,
    streamIdleTimeoutMs: WORKBUDDY_STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: options.retryPolicy ?? resolveRetryPolicy(undefined, 'dsh-workbuddy-connect retryPolicy'),
    configuredMaxTokens: new Map(),
    // Required since 0.1.5-alpha.2; the live catalog only exposes models that
    // probed successfully, so there is never a per-model failure to report.
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: provider,
  }

  let profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])

  const adapter = new WorkBuddyPiAiAdapter(catalog, hidden ?? (() => []), {
    profiles: () => profiles,
    auth: INERT_AUTH,
    // Resolve the shim's per-process shared secret as the OpenAI apiKey so
    // pi-ai sends it as `Authorization: Bearer <shared-secret>`. The shim
    // validates this before forwarding and resolves the real WorkBuddy token
    // itself via the store, so the secret never reaches upstream.
    resolveApiKey: async () => shim.token(),
    // Every store the adapter hands to pi-ai passes the legacy-budget wrapper:
    // see withLegacyImageBudget — the mismatch it heals depends on which host
    // generation owns the attachment service, not on anything observable here.
    ...resolveAttachments === undefined
      ? {}
      : {
        resolveAttachments: () => {
          const store = resolveAttachments()
          return store === undefined ? undefined : withLegacyImageBudget(store)
        },
      },
    ...(resolveImageAccess === undefined ? {} : { resolveImageAccess }),
  })

  return {
    adapter,
    invalidate: () => {
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[providerId, profile]])
    },
  }
}

/**
 * The WorkBuddy route's adapter: `PiAiAdapter` with the billing rate folded
 * into the catalog answers it returns to the DSH model pickers.
 *
 * `PiAiAdapter.listModels()` and `.resolveModel()` build their answers straight
 * from the pi-ai descriptors, which carry no billing fact, so the rate is
 * layered on here by looking the model up in the live catalog. Both overrides
 * delegate to `super` and then rewrite only the display fields, so streaming,
 * capability resolution, and effort mapping stay exactly as `dsh-llm-pi-ai`
 * implements them.
 *
 * A model missing from the catalog (an id the shim would serve but the last
 * upstream refresh did not list) falls through with its name untouched rather
 * than being dropped: catalog membership is advisory, and the seam tolerates
 * serving an unlisted id.
 */
class WorkBuddyPiAiAdapter extends PiAiAdapter {
  constructor(
    private readonly catalog: WorkBuddyCatalog,
    private readonly hidden: () => readonly string[],
    options: ConstructorParameters<typeof PiAiAdapter>[0],
  ) {
    super(options)
  }

  /** Catalog entry for one model id, or undefined when the catalog omits it. */
  private infoFor(model: string): WorkBuddyModelInfo | undefined {
    return this.catalog.current().find(entry => entry.id === model)
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await super.listModels(provider)
    // Resolved fresh per call: the picker reads this after every
    // `llm/adapters-updated`, so an account switch or a toggle takes effect on
    // the next read without rebuilding anything.
    const hidden = new Set(this.hidden())
    return models.flatMap(model => {
      // Selectability only — `resolveModel` below deliberately does not apply
      // this filter, so a session already using a hidden model keeps working.
      if (hidden.has(model.id)) return []
      const info = this.infoFor(model.id)
      if (info === undefined) return [model]
      return [{ ...model, name: withCatalogDisplay(model.name, info), ...badgeField(info), ...captionField(info) }]
    })
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const resolved = await super.resolveModel(provider, model, signal)
    const info = this.infoFor(model)
    if (info === undefined) return resolved
    return this.withDefaultEffort({ ...resolved, name: withCatalogDisplay(resolved.name, info) })
  }

  override async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<PreparedAdapterCall> {
    const call = await super.prepareCall(provider, model, signal)
    return { ...call, model: this.withDefaultEffort(call.model) }
  }

  /**
   * Write the catalog's declared default level into the model metadata.
   *
   * WHY THIS EXISTS AT ALL: `dsh-llm-pi-ai` derives `reasoning.defaultEffort`
   * from the **profile's** configured effort only — `reasoningInfo()` never
   * consults the descriptor's `thinkingLevelMap`. One profile serves this whole
   * route, so every model came back with a tier list and no default, the picker
   * fell back to its literal "Default" caption, and a session that never chose
   * a level sent no `reasoning_effort` even when the upstream row declares one.
   * The catalog already holds that declaration, which is exactly what
   * `toPiModel` sized the tier list from.
   *
   * WHY BOTH `resolveModel` AND `prepareCall`: the picker reads the first, but a
   * step dispatches the second, and the kernel materializes the default from
   * whichever model metadata the call carried. Advertising only one would leave
   * the two disagreeing.
   *
   * WHY THE TIER GUARD: a level outside `efforts` makes the kernel reject the
   * request outright with `INVALID_MODEL_REASONING` — far worse than the picker
   * saying "Default". An upstream row declaring a default it does not offer
   * must therefore degrade to silence, never to a contradiction.
   */
  private withDefaultEffort(info: LlmResolvedModelInfo): LlmResolvedModelInfo {
    const reasoning = info.reasoning
    if (reasoning === undefined) return info
    const declared = this.infoFor(info.id)?.reasoning?.defaultEffort
    if (declared === undefined) return info
    if (!reasoning.efforts.some(level => level.id === declared)) return info
    if (reasoning.defaultEffort === declared) return info
    return { ...info, reasoning: { ...reasoning, defaultEffort: ReasoningEffortId(declared) } }
  }
}
