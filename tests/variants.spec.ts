import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkBuddyCredentialStore, desktopAuthCandidatesFor, parseWorkBuddyAuth } from '../src/auth.ts'
import { FALLBACK_WORKBUDDY_AI_MODELS, FALLBACK_WORKBUDDY_MODELS, WorkBuddyCatalog } from '../src/catalog.ts'
import { AI_VARIANT, CN_VARIANT, variantFor, WORKBUDDY_VARIANTS } from '../src/variants.ts'
import { modelWithCurrentPromotion, parseModelCatalog, prepareInternationalChatBody, promotionBadgeTone, promotionDetailOf, WorkBuddyUpstreamClient } from '../src/upstream.ts'

/**
 * The two-variant contract. Both products share one auth directory and repeat
 * several model ids, so these tests cover the three ways that can go wrong:
 * a credential crossing products, one variant's models answering for the other,
 * and a promotion outliving its window.
 */

const CLEANUP: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of CLEANUP.splice(0)) await dispose()
  vi.unstubAllEnvs()
})

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'wb-variants-'))
  CLEANUP.push(() => rm(root, { recursive: true, force: true }))
  return root
}

/** A desktop-shaped credential document for one region. */
function credentialDocument(domain: string, accessToken = 'at'): string {
  return JSON.stringify({
    auth: { accessToken, refreshToken: 'rt', expiresAt: Date.now() + 3_600_000, domain },
    account: { uid: 'uid-1', nickname: 'nick', enterpriseId: 'ent-1' },
  })
}

function storeFor(variant: typeof CN_VARIANT, desktopPath: string, ownPath: string): WorkBuddyCredentialStore {
  return new WorkBuddyCredentialStore({
    variant,
    desktopPath,
    ownPath,
    refresh: async credential => ({ accessToken: credential.accessToken }),
  })
}

describe('variant descriptors', () => {
  it('keeps the CN provider byte-identical to its historical identity', () => {
    // Existing installs, settings files, and status paths must not move.
    expect(CN_VARIANT.id).toBe('workbuddy')
    expect(CN_VARIANT.displayName).toBe('WorkBuddy')
    expect(CN_VARIANT.env).toBe('WORKBUDDY_AUTH_FILE')
    expect(CN_VARIANT.desktopFilename).toBe('workbuddy-desktop.info')
    expect(CN_VARIANT.ownFilename).toBe('.workbuddy-auth.json')
    expect(CN_VARIANT.probeFilename).toBe('.workbuddy-probe.json')
    expect(CN_VARIANT.statusPath).toBe('/plugins/dsh-workbuddy-connect/status')
    expect(CN_VARIANT.probePath).toBe('/plugins/dsh-workbuddy-connect/probe')
  })

  it('gives the AI variant its own files, routes, and env var', () => {
    expect(AI_VARIANT.id).toBe('workbuddy-ai')
    expect(AI_VARIANT.displayName).toBe('WorkBuddy AI')
    expect(AI_VARIANT.region).toBe('global')
    expect(AI_VARIANT.env).toBe('WORKBUDDY_AI_AUTH_FILE')
    expect(AI_VARIANT.desktopFilename).toBe('workbuddy-desktop-ai.info')
    expect(AI_VARIANT.ownFilename).toBe('.workbuddy-ai-auth.json')
    expect(AI_VARIANT.probeFilename).toBe('.workbuddy-ai-probe.json')
    expect(AI_VARIANT.statusPath).toBe('/plugins/dsh-workbuddy-connect/ai/status')
    expect(AI_VARIANT.probePath).toBe('/plugins/dsh-workbuddy-connect/ai/probe')
  })

  it('shares no file, route, or env var between the two', () => {
    // A shared probe file would let one endpoint's observation answer for the
    // same-named model on the other; a shared route would cross the cards.
    for (const field of ['desktopFilename', 'ownFilename', 'probeFilename', 'statusPath', 'probePath', 'env', 'id'] as const) {
      const values = WORKBUDDY_VARIANTS.map(variant => variant[field])
      expect(new Set(values).size, `${field} must differ between variants`).toBe(values.length)
    }
  })

  it('reuses the platform probe order when swapping the basename', () => {
    // Both apps write into the same shared CodeBuddyExtension directory, so only
    // the filename may differ — the per-platform ordering must survive intact.
    const cn = desktopAuthCandidatesFor(CN_VARIANT)
    const ai = desktopAuthCandidatesFor(AI_VARIANT)
    expect(ai).toHaveLength(cn.length)
    for (const [index, path] of ai.entries()) {
      expect(path.endsWith('workbuddy-desktop-ai.info')).toBe(true)
      expect(cn[index]!.replace(/workbuddy-desktop\.info$/, 'workbuddy-desktop-ai.info')).toBe(path)
    }
  })

  it('resolves a variant by provider id and nothing else', () => {
    expect(variantFor('workbuddy')).toBe(CN_VARIANT)
    expect(variantFor('workbuddy-ai')).toBe(AI_VARIANT)
    expect(variantFor('workbuddy-ai-2')).toBeUndefined()
    expect(variantFor('')).toBeUndefined()
  })
})

describe('credential region separation', () => {
  it('refuses a CN credential offered to the international provider', async () => {
    const root = await tempDir()
    const desktop = join(root, 'workbuddy-desktop-ai.info')
    await writeFile(desktop, credentialDocument('copilot.tencent.com'))
    const store = storeFor(AI_VARIANT, desktop, join(root, 'own.json'))

    // Sending a CN token to the international endpoint would leak it across
    // products, so this is a refusal, not a fallback.
    await expect(store.current()).rejects.toThrow(/WorkBuddy \(CN\)/)
    await expect(store.current()).rejects.toThrow(/WORKBUDDY_AI_AUTH_FILE/)
  })

  it('refuses an international credential offered to the CN provider', async () => {
    const root = await tempDir()
    const desktop = join(root, 'workbuddy-desktop.info')
    await writeFile(desktop, credentialDocument('www.workbuddy.ai'))
    const store = storeFor(CN_VARIANT, desktop, join(root, 'own.json'))
    await expect(store.current()).rejects.toThrow(/WorkBuddy AI/)
  })

  it('accepts the credential belonging to its own variant', async () => {
    const root = await tempDir()
    const aiDesktop = join(root, 'ai.info')
    await writeFile(aiDesktop, credentialDocument('www.workbuddy.ai'))
    await expect(storeFor(AI_VARIANT, aiDesktop, join(root, 'ai-own.json')).current())
      .resolves.toMatchObject({ domain: 'www.workbuddy.ai', uid: 'uid-1' })

    const cnDesktop = join(root, 'cn.info')
    await writeFile(cnDesktop, credentialDocument('copilot.tencent.com'))
    await expect(storeFor(CN_VARIANT, cnDesktop, join(root, 'cn-own.json')).current())
      .resolves.toMatchObject({ domain: 'copilot.tencent.com' })
  })

  it('reports a mismatch as a diagnosable reason rather than a silent sign-out', async () => {
    const root = await tempDir()
    const desktop = join(root, 'workbuddy-desktop-ai.info')
    await writeFile(desktop, credentialDocument('copilot.tencent.com'))
    const status = await storeFor(AI_VARIANT, desktop, join(root, 'own.json')).status()
    expect(status.state).toBe('signed-out')
    // The card renders this string, so it must name the fix.
    expect(status.reason).toMatch(/WORKBUDDY_AI_AUTH_FILE/)
  })

  it('prefers the desktop identity over an older copy for the same account', async () => {
    const root = await tempDir()
    const ownPath = join(root, 'own.json')
    const desktop = join(root, 'workbuddy-desktop.info')
    const now = Date.now()
    await writeFile(desktop, credentialDocument('copilot.tencent.com', 'desktop-token'))
    // The plugin copy belongs to the *same* account but expires later: it wins,
    // which is what makes a refresh by either side effective.
    await writeFile(ownPath, JSON.stringify({
      version: 1,
      credential: {
        accessToken: 'own-token', refreshToken: 'rt', expiresAtMs: now + 7_200_000,
        domain: 'copilot.tencent.com', uid: 'uid-1', enterpriseId: 'ent-1', source: 'dsh',
      },
    }))
    const store = storeFor(CN_VARIANT, desktop, ownPath)
    await expect(store.current()).resolves.toMatchObject({ accessToken: 'own-token', source: 'dsh' })
  })

  it('prefers the desktop file when the account has changed', async () => {
    const root = await tempDir()
    const ownPath = join(root, 'own.json')
    const desktop = join(root, 'workbuddy-desktop.info')
    const now = Date.now()
    await writeFile(desktop, credentialDocument('copilot.tencent.com', 'desktop-token'))
    // The plugin copy still belongs to the PREVIOUS account and expires later,
    // because the plugin refreshed it. Choosing by expiry alone would send the
    // old uid in `X-User-Id` and answer as the wrong user.
    await writeFile(ownPath, JSON.stringify({
      version: 1,
      credential: {
        accessToken: 'stale-own', refreshToken: 'rt', expiresAtMs: now + 7_200_000,
        domain: 'copilot.tencent.com', uid: 'uid-OTHER', enterpriseId: 'ent-1', source: 'dsh',
      },
    }))
    const store = storeFor(CN_VARIANT, desktop, ownPath)
    await expect(store.current()).resolves.toMatchObject({ accessToken: 'desktop-token', uid: 'uid-1' })
  })

  it('reads the variant env var, not the CN one', async () => {
    const root = await tempDir()
    const aiFile = join(root, 'ai.info')
    await writeFile(aiFile, credentialDocument('www.workbuddy.ai'))
    vi.stubEnv('WORKBUDDY_AI_AUTH_FILE', aiFile)
    vi.stubEnv('WORKBUDDY_AUTH_FILE', '/nonexistent/cn.info')
    const store = new WorkBuddyCredentialStore({
      variant: AI_VARIANT,
      ownPath: join(root, 'own.json'),
      refresh: async credential => ({ accessToken: credential.accessToken }),
    })
    expect(store.desktopAuthPath()).toBe(aiFile)
    await expect(store.current()).resolves.toMatchObject({ domain: 'www.workbuddy.ai' })
  })

  it('own copies and diagnostics do not collide between variants', async () => {
    const root = await tempDir()
    vi.stubEnv('DSH_HOME', root)
    const cn = new WorkBuddyCredentialStore({ variant: CN_VARIANT, refresh: async c => ({ accessToken: c.accessToken }) })
    const ai = new WorkBuddyCredentialStore({ variant: AI_VARIANT, refresh: async c => ({ accessToken: c.accessToken }) })
    expect(cn.ownAuthPath()).not.toBe(ai.ownAuthPath())
    expect(cn.desktopAuthPath()).not.toBe(ai.desktopAuthPath())

    // logout removes only its own copy.
    await writeFile(ai.ownAuthPath(), '{}')
    await cn.logout()
    await expect(readFile(ai.ownAuthPath(), 'utf8')).resolves.toBe('{}')
  })
})

describe('catalog visibility and separation', () => {
  it('hides every model when the variant has no credential', () => {
    const catalog = new WorkBuddyCatalog(FALLBACK_WORKBUDDY_MODELS)
    expect(catalog.current().length).toBeGreaterThan(0)
    expect(catalog.setVisible(false)).toBe(true)
    // An empty list is how DSH drops the model group: the provider stays
    // registered, so a later sign-in needs no restart.
    expect(catalog.current()).toEqual([])
    // Idempotent: the caller uses the return value to decide on an invalidation.
    expect(catalog.setVisible(false)).toBe(false)
    expect(catalog.setVisible(true)).toBe(true)
    expect(catalog.current().length).toBeGreaterThan(0)
    expect(catalog.setVisible(true)).toBe(false)
  })

  it('keeps the fallback roster available behind the visibility gate', () => {
    const catalog = new WorkBuddyCatalog(FALLBACK_WORKBUDDY_AI_MODELS)
    catalog.setVisible(false)
    // The roster survives hiding, so becoming visible again serves it without a
    // re-fetch.
    expect(catalog.fallback()).toHaveLength(FALLBACK_WORKBUDDY_AI_MODELS.length)
  })

  it('gives each variant its own roster', () => {
    const cn = FALLBACK_WORKBUDDY_MODELS.map(model => model.id)
    const ai = FALLBACK_WORKBUDDY_AI_MODELS.map(model => model.id)
    expect(ai).toHaveLength(20)
    expect(cn).toHaveLength(19)
    expect(cn).toContain('deepseek-v4.1-flash')
    expect(cn).toContain('kimi-k2.8-preview')
    expect(cn).not.toContain('deepseek-v4-flash')
    expect(cn).toEqual([
      'hy4-preview', 'hy3', 'hy3-x', 'step-5-preview', 'space-bunny',
      'deepseek-v4.1-flash', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx',
      'glm-5.2', 'glm-5.1', 'glm-5v-turbo', 'minimax-m3-pay',
      'minimax-m2.7', 'kimi-k3-2', 'kimi-k2.8-preview', 'kimi-k2.7', 'kimi-k2.6',
      'deepseek-v4-pro',
    ])
    // International-only models must not appear in the CN roster, and vice
    // versa: the same id would otherwise carry the wrong rate and window.
    expect(ai).toContain('gpt-5.6-luna')
    expect(ai).not.toContain('minimax-m3-pay')
    expect(cn).not.toContain('gpt-5.6-luna')
    expect(cn).not.toContain('hy4-preview-f')
  })

  it('bakes no promo badge into the international fallback', () => {
    // Promotions are time-boxed; a static "free" flag would outlive the offer.
    for (const model of FALLBACK_WORKBUDDY_AI_MODELS) {
      expect(model.billing?.badges, `${model.id} must not carry a baked-in badge`).toBeUndefined()
    }
  })
})

describe('international catalog parsing', () => {
  const document = {
    models: [
      { id: 'hy3', name: 'Hy3', maxInputTokens: 1000, maxOutputTokens: 100, credits: 'x0.00', supportsImages: true, supportsReasoning: true, onlyReasoning: true, reasoning: { effort: 'high', summary: 'auto' } },
      { id: 'ctx-model', name: 'Ctx', maxInputTokens: 1_000_000, maxOutputTokens: 100, credits: 'x1.00', contextWindow: { defaultLength: 300_000, supportedLengths: [300_000, 1_000_000] } },
      { id: 'not-in-cli', name: 'Excluded', maxInputTokens: 1000, maxOutputTokens: 100 },
    ],
    agents: [{ name: 'cli', models: ['hy3', 'ctx-model'] }],
    modelPromotions: [{
      enabled: true,
      modelIds: ['hy3'],
      priority: 200,
      schedule: { validFrom: '2026-07-06T00:00:00+08:00', validUntil: '2026-09-30T00:00:00+08:00' },
      discount: { displayMode: 'replace', factor: 0 },
      badge: { label: 'Free now' },
    }],
  }

  it('follows the cli roster order and excludes models outside it', () => {
    const models = parseModelCatalog(document, true)
    expect(models.map(model => model.id)).toEqual(['hy3', 'ctx-model'])
  })

  it('uses the declared default window, not the maximum input ceiling', () => {
    const [, ctx] = parseModelCatalog(document, true)
    // The 1M value is what the upstream would accept; 300K is the budget the
    // plugin actually requests under. Reporting the ceiling as the window would
    // overstate the budget.
    expect(ctx!.contextWindow).toBe(300_000)
    expect(ctx!.defaultContextWindow).toBe(300_000)
    expect(ctx!.maxInputTokens).toBe(1_000_000)
    expect(ctx!.supportedContextWindows).toEqual([300_000, 1_000_000])
  })

  it('can switch an international catalog to its declared maximum windows', () => {
    const catalog = new WorkBuddyCatalog(FALLBACK_WORKBUDDY_AI_MODELS)
    expect(catalog.current().find(model => model.id === 'deepseek-v4.1-flash')?.contextWindow).toBe(300_000)
    expect(catalog.setUseMaximumContextWindow(true)).toBe(true)
    expect(catalog.current().find(model => model.id === 'deepseek-v4.1-flash')?.contextWindow).toBe(1_000_000)
    expect(catalog.current().find(model => model.id === 'gpt-5.6-sol')?.contextWindow).toBe(1_000_000)

    const legacyCatalog = new WorkBuddyCatalog([{
      id: 'legacy', name: 'Legacy', contextWindow: 300_000,
      supportedContextWindows: [300_000, 1_000_000], maxTokens: 1, supportsImages: false,
    }])
    legacyCatalog.setUseMaximumContextWindow(true)
    expect(legacyCatalog.current()[0]).toMatchObject({ contextWindow: 1_000_000, defaultContextWindow: 300_000 })
  })

  it('does not attach international fields to the CN shape', () => {
    const [cn] = parseModelCatalog(document, false)
    expect(cn).toEqual({
      id: 'hy3',
      name: 'Hy3',
      contextWindow: 1000,
      maxTokens: 100,
      supportsImages: true,
      reasoning: { supports: true, onlyReasoning: true, defaultEffort: 'high', canDisableThinking: false },
      billing: { credits: 'x0.00', free: true },
      promotions: [{
        start: Date.parse('2026-07-06T00:00:00+08:00'),
        end: Date.parse('2026-09-30T00:00:00+08:00'),
        label: 'Free now',
        factor: 0,
        priority: 200,
      }],
    })
  })

  it('reads the promotion feed out of the CN document too', () => {
    // `modelPromotions` sits beside `models` in BOTH regions' product documents.
    // Parsing it only for the international variant is why a CN account's card
    // showed no badges while its desktop app showed several.
    const cnDocument = {
      models: [{ id: 'glm-5.2', name: 'GLM-5.2', maxInputTokens: 1000, maxOutputTokens: 100, credits: 'x0.79', supportsImages: true }],
      agents: [{ name: 'cli', models: ['glm-5.2'] }],
      modelPromotions: [{
        id: 'ds-discount-daytime-badge-202608',
        enabled: true,
        modelIds: ['glm-5.2'],
        priority: 50,
        badge: { label: '夜间折扣', color: '#009273' },
        schedule: { timezone: 'Asia/Shanghai', daily: [{ start: '0:00', end: '23:59' }] },
      }],
    }
    const [parsed] = parseModelCatalog(cnDocument, false)
    expect(parsed!.promotions).toEqual([{
      label: '夜间折扣',
      daily: [{ start: '0:00', end: '23:59' }],
      timezone: 'Asia/Shanghai',
      priority: 50,
    }])
  })

  it('accepts the strikethrough display mode the CN night discounts use', () => {
    // Requiring `replace` alone silently dropped every real CN discount except
    // the free-trial ones: `glm-52-night-discount-202607` is `strikethrough`.
    const doc = {
      models: [{ id: 'glm-5.2', name: 'GLM-5.2', maxInputTokens: 1000, maxOutputTokens: 100, credits: 'x0.79' }],
      agents: [{ name: 'cli', models: ['glm-5.2'] }],
      modelPromotions: [{
        enabled: true,
        modelIds: ['glm-5.2'],
        priority: 100,
        badge: { label: '夜间折扣' },
        discount: { discountedCredits: '0.50x', displayMode: 'strikethrough', factor: 0.5 },
        schedule: { timezone: 'Asia/Shanghai', daily: [{ start: '23:00', end: '7:50' }] },
      }],
    }
    const [parsed] = parseModelCatalog(doc, false)
    expect(parsed!.promotions?.[0]?.factor).toBe(0.5)
  })

  it('keeps the upstream hover copy, which is the only statement of the real rule', () => {
    // `ds-discount-daytime-badge-202608` declares `daily: 0:00–23:59`, which on
    // its own reads as "discounted all day". Its hover copy says otherwise:
    // weekdays 09:00–12:00 and 14:00–18:00 are FULL PRICE. Anything that derives
    // hours from the window instead of quoting this gets them wrong.
    const doc = {
      models: [{ id: 'deepseek-v4.1-flash', name: 'DS', maxInputTokens: 1000, maxOutputTokens: 100, credits: 'x0.11' }],
      agents: [{ name: 'cli', models: ['deepseek-v4.1-flash'] }],
      modelPromotions: [{
        enabled: true,
        modelIds: ['deepseek-v4.1-flash'],
        priority: 50,
        badge: { label: '夜间折扣' },
        schedule: { timezone: 'Asia/Shanghai', daily: [{ start: '0:00', end: '23:59' }] },
        hover: {
          textZh: '周一至周五 09:00–12:00、14:00–18:00 属高峰原价，非高峰期积分5折',
          action: { type: 'selectModel', labelZh: '去使用' },
        },
      }],
    }
    const [parsed] = parseModelCatalog(doc, false)
    expect(parsed!.promotions?.[0]?.hover).toEqual({
      textZh: '周一至周五 09:00–12:00、14:00–18:00 属高峰原价，非高峰期积分5折',
    })
    // `hover.action` names a button for the upstream's own popover; this plugin
    // has no surface for it, so it must not ride along.
    expect(parsed!.promotions?.[0]?.hover).not.toHaveProperty('action')
  })

  it('drops a promotion entry that carries no badge label', () => {
    // The same array also carries image and video model rows, which are not
    // promotions: nothing to draw.
    const doc = {
      models: [{ id: 'glm-5.2', name: 'GLM-5.2', maxInputTokens: 1000, maxOutputTokens: 100 }],
      agents: [{ name: 'cli', models: ['glm-5.2'] }],
      modelPromotions: [
        { enabled: true, modelIds: ['glm-5.2'], priority: 10, badge: {} },
        { enabled: false, modelIds: ['glm-5.2'], priority: 10, badge: { label: '已停用' } },
      ],
    }
    const [parsed] = parseModelCatalog(doc, false)
    // Omitted rather than an empty array: "no promotion" has one spelling.
    expect(parsed!.promotions).toBeUndefined()
  })

  it('rejects a document with no cli roster rather than serving a partial list', () => {
    // The international App document's empty-shell form must never be read as a
    // successful (empty) catalog.
    expect(() => parseModelCatalog({ models: [], agents: [] }, true)).toThrow(/cli agent/)
    expect(() => parseModelCatalog({ productFeatures: {} }, true)).toThrow(/cli agent/)
  })

  it('parses a bare international document that omits the {code,msg,data} wrapper', async () => {
    // The reviewer reproduced an international answer with NO envelope at all:
    // the product document arrived bare at the top level. readEnvelope treats
    // a missing `data` as `{}`, which turned that into a spurious "no cli agent
    // models". The client must accept a bare catalog body as the answer itself.
    const bare = JSON.stringify({
      models: document.models,
      agents: document.agents,
      modelPromotions: document.modelPromotions,
    })
    let headers: Record<string, string> | undefined
    const request = vi.fn(async (_url: unknown, init?: RequestInit) => {
      headers = init?.headers as Record<string, string> | undefined
      return {
        ok: true,
        status: 200,
        text: () => Promise.resolve(bare),
      } as unknown as Response
    })
    vi.stubGlobal('fetch', request)
    const resolver = vi.fn(async () => ({ version: '5.5.2', source: 'fallback' as const }))
    const client = new WorkBuddyUpstreamClient({
      resolveAppVersion: resolver,
    })
    const models = await client.fetchModels({
      accessToken: 'at', refreshToken: 'rt', expiresAtMs: 0,
      domain: 'www.workbuddy.ai', uid: 'uid', source: 'desktop',
    })
    expect(models.map(model => model.id)).toEqual(['hy3', 'ctx-model'])
    expect(resolver).toHaveBeenCalledTimes(1)
    expect(headers?.['User-Agent']).toBe('WorkBuddyAI/5.5.2')
    vi.unstubAllGlobals()
  })

  it('still rejects a body that is neither wrapped nor a catalog', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      text: () => Promise.resolve(JSON.stringify({ unrelated: true })),
    } as unknown as Response)))
    const client = new WorkBuddyUpstreamClient({
      resolveAppVersion: async () => ({ version: '5.5.2', source: 'fallback' }),
    })
    await expect(client.fetchModels({
      accessToken: 'at', refreshToken: 'rt', expiresAtMs: 0,
      domain: 'www.workbuddy.ai', uid: 'uid', source: 'desktop',
    })).rejects.toThrow(/cli agent/)
    vi.unstubAllGlobals()
  })
})

describe('promotion lifetime', () => {
  const base = {
    id: 'hy3',
    name: 'Hy3',
    contextWindow: 1000,
    maxTokens: 100,
    supportsImages: false,
    billing: { credits: 'x0.50', free: false },
    promotions: [{
      start: Date.parse('2026-07-06T00:00:00+08:00'),
      end: Date.parse('2026-09-30T00:00:00+08:00'),
      label: 'Free now',
      factor: 0,
      priority: 200,
    }],
  }

  it('applies an active promotion', () => {
    const model = modelWithCurrentPromotion(base, Date.parse('2026-08-01T00:00:00+08:00'))
    expect(model.billing).toEqual({ credits: 'x0.00', free: true, badges: ['Free now'] })
  })

  it('withholds the rate once the window has closed', () => {
    // The catalog is cached for the process's life, and the upstream bakes the
    // DISCOUNTED value into the row's own `credits` field — so once the window
    // closes, neither the cached figure nor `free` can be repeated. The original
    // price is not recoverable from the row, so the honest answer is "unknown,
    // refresh": reverting to the cached `x0.50` would state a price that was
    // never the real one, and keeping `free` would advertise the ended offer.
    const model = modelWithCurrentPromotion(base, Date.parse('2026-10-01T00:00:00+08:00'))
    expect(model.billing).toEqual({ free: false, rateUnknown: true })
    expect(model.billing?.credits).toBeUndefined()
    expect(model.billing?.badges).toBeUndefined()
  })

  it('withholds the rate before the window opens', () => {
    const model = modelWithCurrentPromotion(base, Date.parse('2026-01-01T00:00:00+08:00'))
    expect(model.billing).toEqual({ free: false, rateUnknown: true })
    expect(model.billing?.credits).toBeUndefined()
  })

  it('still states a rate for a row that never had a promotion', () => {
    // The withholding is scoped to rows whose price derives from a promotion;
    // an ordinary row keeps reporting what the upstream said.
    const plain = {
      id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000, maxTokens: 100,
      supportsImages: true, billing: { credits: 'x0.79', free: false },
    }
    expect(modelWithCurrentPromotion(plain, Date.parse('2026-10-01T00:00:00+08:00'))).toBe(plain)
  })

  it('does not withhold the rate after a promo that equals the list price ends', () => {
    // A factor of exactly 1 changes nothing, so the row's own rate is still the
    // real price and there is nothing to withhold.
    const neutral = { ...base, promotions: [{ ...base.promotions[0]!, factor: 1 }] }
    const model = modelWithCurrentPromotion(neutral, Date.parse('2026-10-01T00:00:00+08:00'))
    expect(model.billing?.credits).toBe('x0.50')
    expect(model.billing?.rateUnknown).toBeUndefined()
  })

  it('scales a non-zero discount factor against the base rate', () => {
    const model = modelWithCurrentPromotion(
      { ...base, promotions: [{ ...base.promotions[0]!, factor: 0.5, label: 'Half off' }] },
      Date.parse('2026-08-01T00:00:00+08:00'),
    )
    expect(model.billing?.credits).toBe('x0.25')
    expect(model.billing?.free).toBe(false)
  })

  it('leaves a model with no promotions untouched', () => {
    const plain = { id: 'x', name: 'X', contextWindow: 1, maxTokens: 1, supportsImages: false, billing: { credits: 'x1.00', free: false } }
    expect(modelWithCurrentPromotion(plain, Date.now())).toBe(plain)
  })

  it('skips a scaling discount when the base rate is unparseable', () => {
    // The international Auto row carries an empty credits string. A factor of 0
    // is still meaningful there; a multiplier is not, so it is skipped rather
    // than invented.
    const auto = { id: 'default-model', name: 'Auto', contextWindow: 1, maxTokens: 1, supportsImages: false, billing: { credits: '', free: false }, promotions: base.promotions }
    expect(modelWithCurrentPromotion(auto, Date.parse('2026-08-01T00:00:00+08:00')).billing?.credits).toBe('x0.00')
    const scaledInput = {
      ...auto,
      promotions: [{ ...base.promotions[0]!, factor: 2 }],
    }
    expect(modelWithCurrentPromotion(scaledInput, Date.parse('2026-08-01T00:00:00+08:00'))).toBe(scaledInput)
  })
})

/**
 * The CN promotion feed, as `/v3/config` actually publishes it.
 *
 * These cases exist because the parser used to require BOTH an absolute window
 * and a `displayMode: 'replace'` discount. Every real CN entry fails one of the
 * two — the night discounts are spelled `strikethrough`, most carry
 * `schedule.daily` instead of a lifetime, and several carry no `discount` at
 * all — so the card showed no promotion badge while the desktop app showed
 * several. Each case below is a shape taken from the live document.
 */
describe('CN promotion shapes', () => {
  /** Noon and midnight in the zone the CN feed writes its windows in. */
  const noonShanghai = Date.parse('2026-12-02T12:00:00+08:00')
  const nightShanghai = Date.parse('2026-12-02T23:30:00+08:00')

  const model = (promotions: readonly unknown[], credits = 'x0.79') => ({
    id: 'glm-5.2',
    name: 'GLM-5.2',
    contextWindow: 1000,
    maxTokens: 100,
    supportsImages: true,
    billing: { credits, free: false },
    promotions: promotions as never,
  })

  /** `glm-52-night-discount-202607`: factor 0.5 on the night hours only. */
  const nightEntry = {
    label: '夜间折扣',
    factor: 0.5,
    daily: [{ start: '23:00', end: '7:50' }],
    timezone: 'Asia/Shanghai',
    priority: 100,
  }
  /** The paired daytime entry: same badge, no discount at all. */
  const dayEntry = {
    label: '夜间折扣',
    daily: [{ start: '7:50', end: '23:00' }],
    timezone: 'Asia/Shanghai',
    priority: 50,
  }

  it('discounts the price during the daily window', () => {
    const resolved = modelWithCurrentPromotion(model([nightEntry, dayEntry]), nightShanghai)
    expect(resolved.billing?.credits).toBe('x0.40')
    expect(resolved.billing?.badges).toEqual(['夜间折扣'])
  })

  it('stands the badge outside the window without moving the price', () => {
    // The defect this pins: a "night discount" badge next to the full price was
    // read as a disagreement. It is not — the daytime entry is a label only, and
    // the badge is meant to advertise the offer that starts tonight.
    const resolved = modelWithCurrentPromotion(model([nightEntry, dayEntry]), noonShanghai)
    expect(resolved.billing?.credits).toBe('x0.79')
    expect(resolved.billing?.badges).toEqual(['夜间折扣'])
  })

  it('shows a label-only promotion and leaves the rate untouched', () => {
    // `ds-discount-daytime-badge-202608` names deepseek-v4.1-flash with night
    // hours and NO discount object: the upstream says "this model has a night
    // discount" without publishing the discounted figure.
    const labelOnly = {
      label: '夜间折扣',
      daily: [{ start: '0:00', end: '23:59' }],
      timezone: 'Asia/Shanghai',
      priority: 50,
    }
    const resolved = modelWithCurrentPromotion(model([labelOnly], 'x0.11'), noonShanghai)
    expect(resolved.billing?.credits).toBe('x0.11')
    expect(resolved.billing?.badges).toEqual(['夜间折扣'])
    expect(resolved.billing?.free).toBe(false)
  })

  it('applies a 24-hour window written as 0:00-23:59', () => {
    const allDay = {
      label: '限时折扣',
      factor: 0.5,
      daily: [{ start: '0:00', end: '23:59' }],
      timezone: 'Asia/Shanghai',
      priority: 100,
    }
    expect(modelWithCurrentPromotion(model([allDay]), noonShanghai).billing?.credits).toBe('x0.40')
    expect(modelWithCurrentPromotion(model([allDay]), nightShanghai).billing?.credits).toBe('x0.40')
  })

  it('judges the daily window in the zone the feed names, not the machine zone', () => {
    // 23:30 Shanghai is 15:30 UTC — a window written in Shanghai time must be
    // evaluated there, or a night badge would light at the wrong hour for any
    // user outside China.
    const resolved = modelWithCurrentPromotion(model([nightEntry]), Date.parse('2026-12-02T15:30:00Z'))
    expect(resolved.billing?.credits).toBe('x0.40')
  })

  it('honours activeOnly so the badge disappears with the running period', () => {
    const trial = {
      label: '限时免费',
      factor: 0,
      start: Date.parse('2026-11-16T00:00:00+08:00'),
      end: Date.parse('2026-12-01T00:00:00+08:00'),
      daily: [{ start: '0:00', end: '23:59' }],
      timezone: 'Asia/Shanghai',
      activeOnly: true,
      priority: 200,
    }
    const live = modelWithCurrentPromotion(model([trial]), Date.parse('2026-11-20T12:00:00+08:00'))
    expect(live.billing?.badges).toEqual(['限时免费'])
    expect(live.billing?.free).toBe(true)
    // After the lifetime ends the badge must not stand and the price must not
    // repeat the discounted figure — it is withheld instead.
    const ended = modelWithCurrentPromotion(model([trial]), Date.parse('2026-12-02T12:00:00+08:00'))
    expect(ended.billing).toEqual({ free: false, rateUnknown: true })
  })

  it('never treats unreadable hours as a 24-hour campaign', () => {
    const broken = {
      label: '夜间折扣',
      factor: 0.5,
      dailyUnusable: true as const,
      timezone: 'Asia/Shanghai',
      priority: 100,
    }
    const resolved = modelWithCurrentPromotion(model([broken]), noonShanghai)
    expect(resolved.billing?.badges).toBeUndefined()
    expect(resolved.billing?.credits).toBeUndefined()
  })

  it('keeps the stated rate when an expired entry never claimed a price', () => {
    // `factor` is optional, and a label-only entry says nothing about price. An
    // earlier version tested `factor !== 1`, which read that ABSENCE as a
    // discount — so a plain rate got withheld as if it had been discounted.
    const labelOnly = {
      label: '限时折扣',
      start: Date.parse('2026-10-02T00:00:00+08:00'),
      end: Date.parse('2026-10-08T00:00:00+08:00'),
      priority: 100,
    }
    const expired = modelWithCurrentPromotion(model([labelOnly], 'x0.08'), noonShanghai)
    expect(expired.billing?.credits).toBe('x0.08')
    expect(expired.billing?.rateUnknown).toBeUndefined()
  })

  // The tooltip facts. The badge is only a label; a user deciding which model to
  // pick needs the hours and the size of the cut, and both are already parsed.
  describe('promotionDetailOf', () => {
    it('reports the window and the multiplier while the discount runs', () => {
      const detail = promotionDetailOf(model([nightEntry, dayEntry]), nightShanghai)
      expect(detail).toEqual({
        label: '夜间折扣',
        window: '23:00–7:50',
        timezone: 'Asia/Shanghai',
        factor: 0.5,
      })
    })

    it('states that the badge stands while the discount is not running', () => {
      // The daytime half: same badge, no discount. Saying so is what stops the
      // badge beside a full price from reading as a contradiction. The hours
      // reported are the NIGHT window the discount belongs to, not the daytime
      // companion entry's own hours — "23:00–7:50, half price, not now" is the
      // useful answer, while "7:50–23:00, no price" tells the reader nothing.
      const detail = promotionDetailOf(model([nightEntry, dayEntry]), noonShanghai)
      expect(detail).toEqual({
        label: '夜间折扣',
        window: '23:00–7:50',
        timezone: 'Asia/Shanghai',
        factor: 0.5,
        notRunningNow: true,
      })
    })

    it('reports a label-only entry without inventing a multiplier', () => {
      const labelOnly = {
        label: '夜间折扣',
        daily: [{ start: '0:00', end: '23:59' }],
        timezone: 'Asia/Shanghai',
        priority: 50,
      }
      // No `factor`: the upstream never published the discounted figure, so none
      // is invented. It is still "not running" in the pricing sense — there is
      // no discount to charge — which is exactly what a reader needs to know
      // beside an unchanged price.
      expect(promotionDetailOf(model([labelOnly], 'x0.11'), noonShanghai)).toEqual({
        label: '夜间折扣',
        window: '0:00–23:59',
        timezone: 'Asia/Shanghai',
        notRunningNow: true,
      })
    })

    it('says nothing for a row with no promotions at all', () => {
      const plain = { id: 'hy4', name: 'Hy4', contextWindow: 1000, maxTokens: 100, supportsImages: true }
      expect(promotionDetailOf(plain, noonShanghai)).toBeUndefined()
    })

    it('carries the upstream copy so the caption can quote instead of derive', () => {
      // The 24-hour window says nothing useful; the published sentence says the
      // real rule. Both travel, and the caller prefers the sentence.
      const withHover = {
        ...model([{ ...dayEntry, hover: { textZh: '周一至周五 09:00–12:00、14:00–18:00 属高峰原价' } }]),
      }
      const detail = promotionDetailOf(withHover, noonShanghai)
      expect(detail?.hover).toEqual({ textZh: '周一至周五 09:00–12:00、14:00–18:00 属高峰原价' })
    })

    it('says nothing once every entry has expired', () => {
      const ended = {
        label: '限时免费',
        factor: 0,
        start: Date.parse('2026-11-16T00:00:00+08:00'),
        end: Date.parse('2026-12-01T00:00:00+08:00'),
        activeOnly: true,
        priority: 200,
      }
      expect(promotionDetailOf(model([ended]), noonShanghai)).toBeUndefined()
    })
  })
})

/**
 * Promotions whose real rule lives ONLY in the upstream's hover sentence.
 *
 * `ds-discount-daytime-badge-202608` names `deepseek-v4.1-flash` and
 * `deepseek-v4-pro` with a plain 24-hour `daily` window and NO `discount`
 * object, so the schedule says "always" and the entry states no multiplier.
 * The rule it does publish is prose: weekdays 09:00–12:00 and 14:00–18:00 are
 * peak full price, and everything else is half price. Read literally, the
 * plugin therefore showed a grey badge beside a full price at 21:00 — which is
 * exactly the hour the offer is live.
 *
 * The reading below is deliberately CONSERVATIVE: a rule is only derived when
 * the sentence states both the peak hours and the multiplier, and the discount
 * is only claimed OUTSIDE those hours. Anything ambiguous yields no rule at
 * all, because the failure mode of guessing is advertising a price the user
 * will not be charged.
 */
describe('hover-derived off-peak rules', () => {
  /** The live sentence, verbatim from `/v3/config`. */
  const PEAK_SENTENCE = '周一至周五 09:00–12:00、14:00–18:00 属高峰原价，非高峰期积分5折'

  /** Wednesday 2026-12-02, so weekday-sensitive cases have a fixed anchor. */
  const wedPeak = Date.parse('2026-12-02T10:00:00+08:00')
  const wedOffPeak = Date.parse('2026-12-02T21:00:00+08:00')
  const wedLunchGap = Date.parse('2026-12-02T13:00:00+08:00')
  const satMorning = Date.parse('2026-12-05T10:00:00+08:00')

  const deepseek = (hover: string, credits = 'x0.80') => ({
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek-V4.1-Flash',
    contextWindow: 1000,
    maxTokens: 100,
    supportsImages: true,
    billing: { credits, free: false, badges: ['夜间折扣'] },
    promotions: [{
      label: '夜间折扣',
      daily: [{ start: '0:00', end: '23:59' }],
      timezone: 'Asia/Shanghai',
      priority: 50,
      hover: { textZh: hover },
    }] as never,
  })

  it('discounts the price outside the published peak hours', () => {
    const resolved = modelWithCurrentPromotion(deepseek(PEAK_SENTENCE), wedOffPeak)
    expect(resolved.billing?.credits).toBe('x0.40')
    expect(promotionBadgeTone(deepseek(PEAK_SENTENCE), wedOffPeak)).toBe('success')
  })

  it('charges the full price inside the published peak hours', () => {
    const resolved = modelWithCurrentPromotion(deepseek(PEAK_SENTENCE), wedPeak)
    expect(resolved.billing?.credits).toBe('x0.80')
    expect(promotionBadgeTone(deepseek(PEAK_SENTENCE), wedPeak)).toBe('neutral')
  })

  it('treats the gap between two peak windows as off-peak', () => {
    // 12:00–14:00 sits between the two published ranges and is not peak.
    expect(modelWithCurrentPromotion(deepseek(PEAK_SENTENCE), wedLunchGap).billing?.credits).toBe('x0.40')
  })

  it('treats the weekend as off-peak when the rule names weekdays', () => {
    expect(modelWithCurrentPromotion(deepseek(PEAK_SENTENCE), satMorning).billing?.credits).toBe('x0.40')
    expect(promotionBadgeTone(deepseek(PEAK_SENTENCE), satMorning)).toBe('success')
  })

  // The sentence is prose the upstream may rewrite at any time, so the reader
  // has to survive the spellings a human would actually write.
  it.each([
    ['工作日 instead of a weekday range', '工作日 09:00–12:00、14:00–18:00 属高峰原价，非高峰期积分5折'],
    ['a hyphen instead of an en dash', '周一至周五 09:00-12:00、14:00-18:00 属高峰原价，非高峰期积分5折'],
    ['a tilde instead of a dash', '周一至周五 09:00～12:00、14:00～18:00 属高峰原价，非高峰期积分5折'],
    ['a comma instead of the ideographic separator', '周一至周五 09:00–12:00, 14:00–18:00 属高峰原价，非高峰期积分5折'],
    ['full-width colon in the clock times', '周一至周五 09：00–12：00、14：00–18：00 属高峰原价，非高峰期积分5折'],
    ['a Chinese numeral for the multiplier', '周一至周五 09:00–12:00、14:00–18:00 属高峰原价，非高峰期积分五折'],
    ['a space before the multiplier', '周一至周五 09:00–12:00、14:00–18:00 属高峰原价，非高峰期积分 5 折'],
    ['the range spelled 到', '周一到周五 09:00–12:00、14:00–18:00 属高峰原价，非高峰期积分5折'],
    ['a bare 周五 without the 周 prefix on the end', '周一至五 09:00–12:00、14:00–18:00 属高峰原价，非高峰期积分5折'],
  ])('reads %s', (_label, sentence) => {
    expect(modelWithCurrentPromotion(deepseek(sentence), wedOffPeak).billing?.credits).toBe('x0.40')
    expect(modelWithCurrentPromotion(deepseek(sentence), wedPeak).billing?.credits).toBe('x0.80')
  })

  // The conservative half: no rule is better than a wrong price.
  it.each([
    ['no multiplier at all', '周一至周五 09:00–12:00、14:00–18:00 属高峰原价'],
    ['a "from" multiplier that only guarantees a minimum', '周一至周五 09:00–12:00、14:00–18:00 属高峰原价，非高峰期积分5折起'],
    ['peak hours with no clock times', '工作日属高峰原价，非高峰期积分5折'],
    ['a discount with no peak statement', '非高峰期积分5折'],
    ['an out-of-range multiplier', '周一至周五 09:00–12:00 属高峰原价，非高峰期积分15折'],
  ])('derives no rule from %s', (_label, sentence) => {
    // The badge still stands (the entry names the model), the price does not move.
    expect(modelWithCurrentPromotion(deepseek(sentence), wedOffPeak).billing?.credits).toBe('x0.80')
    expect(promotionBadgeTone(deepseek(sentence), wedOffPeak)).toBe('neutral')
  })

  it('reports the derived rule to a tooltip', () => {
    const detail = promotionDetailOf(deepseek(PEAK_SENTENCE), wedOffPeak)
    expect(detail?.factor).toBe(0.5)
    expect(detail?.notRunningNow).toBeUndefined()
    // Inside the peak hours the same entry reports no live discount.
    expect(promotionDetailOf(deepseek(PEAK_SENTENCE), wedPeak)?.notRunningNow).toBe(true)
  })

  it('prefers an explicit discount over the prose when both are published', () => {
    // `glm-52-night-discount-202607` states `factor: 0.5` outright; its hover
    // copy must not be re-read as a second, competing rule.
    const explicit = {
      id: 'glm-5.2',
      name: 'GLM-5.2',
      contextWindow: 1000,
      maxTokens: 100,
      supportsImages: true,
      billing: { credits: 'x0.80', free: false, badges: ['夜间折扣'] },
      promotions: [{
        label: '夜间折扣',
        factor: 0.5,
        daily: [{ start: '23:00', end: '7:50' }],
        timezone: 'Asia/Shanghai',
        priority: 100,
        hover: { textZh: PEAK_SENTENCE },
      }] as never,
    }
    // 21:00 is outside the night window, so the stated factor must not apply —
    // and the prose must not rescue it into a discount either.
    expect(modelWithCurrentPromotion(explicit, wedOffPeak).billing?.credits).toBe('x0.80')
    expect(promotionBadgeTone(explicit, wedOffPeak)).toBe('neutral')
  })
})

describe('prepareInternationalChatBody', () => {
  it('prepends a system message when the first message is not one', () => {
    const body = JSON.parse(prepareInternationalChatBody(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })))
    expect(body.messages[0].role).toBe('system')
    expect(body.messages[1]).toEqual({ role: 'user', content: 'hi' })
  })

  it('keeps user content, order, and count intact', () => {
    const body = JSON.parse(prepareInternationalChatBody(JSON.stringify({
      messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }],
    })))
    expect(body.messages.map((message: { content: string }) => message.content)).toEqual(['You are a helpful assistant.', 'a', 'b', 'c'])
  })

  it('leaves a body that already starts with system alone', () => {
    const input = JSON.stringify({ messages: [{ role: 'system', content: 'custom' }, { role: 'user', content: 'hi' }] })
    const body = JSON.parse(prepareInternationalChatBody(input))
    expect(body.messages[0].content).toBe('custom')
    expect(body.messages).toHaveLength(2)
  })

  it('still rewrites developer to system and forces streaming', () => {
    const body = JSON.parse(prepareInternationalChatBody(JSON.stringify({
      stream: false,
      messages: [{ role: 'developer', content: 'sys' }, { role: 'user', content: 'hi' }],
    })))
    expect(body.stream).toBe(true)
    expect(body.messages[0].role).toBe('system')
    // The developer rewrite already made the first message a system one, so no
    // extra prompt is added.
    expect(body.messages).toHaveLength(2)
  })

  it('returns unparseable input unchanged instead of throwing', () => {
    // Regression: this used to JSON.parse() prepareChatBody's output, which
    // passes non-JSON straight through — so any non-JSON body crashed the chat
    // path with a SyntaxError rather than reaching the upstream's own error.
    expect(prepareInternationalChatBody('not json')).toBe('not json')
    expect(prepareInternationalChatBody('')).toBe('')
    expect(prepareInternationalChatBody('[1,2,3]')).toBe('[1,2,3]')
    expect(prepareInternationalChatBody('"a string"')).toBe('"a string"')
  })

  it('handles a JSON object with no messages array', () => {
    expect(JSON.parse(prepareInternationalChatBody('{"model":"x"}'))).toEqual({ model: 'x', stream: true })
    expect(JSON.parse(prepareInternationalChatBody('{"messages":null}')).messages).toBeNull()
  })
})

describe('parseWorkBuddyAuth stays shape-compatible across products', () => {
  it('parses both products with one parser', () => {
    // The international desktop document is structurally identical to the CN
    // one; only the domain differs, which is what routes the base URL.
    const ai = parseWorkBuddyAuth(credentialDocument('www.workbuddy.ai'))
    const cn = parseWorkBuddyAuth(credentialDocument('copilot.tencent.com'))
    expect(ai?.domain).toBe('www.workbuddy.ai')
    expect(cn?.domain).toBe('copilot.tencent.com')
    expect(ai?.uid).toBe(cn?.uid)
  })
})
