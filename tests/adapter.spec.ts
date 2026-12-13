import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { createWorkBuddyAdapter } from '../src/adapter.ts'
import type { WorkBuddyAdapterOptions } from '../src/adapter.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { WORKBUDDY_PROVIDER } from '../src/adapter.ts'
import type { WorkBuddyCredentialStore } from '../src/auth.ts'
import type { WorkBuddyShim } from '../src/shim.ts'

afterEach(() => vi.unstubAllGlobals())

/** The pi-ai collection built by an adapter exposes the exact model descriptor it consumes. */
interface AdapterSnapshot {
  models: {
    getModel(provider: string, model: string): {
      compat?: { maxTokensField?: string }
      thinkingLevelMap?: Partial<Record<string, string | null>>
    } | undefined
  }
}

/** A catalog with one row that both only-reasons and claims it can be disabled. */
function onlyReasoningCatalog(): WorkBuddyCatalog {
  return new WorkBuddyCatalog([{
    id: 'only-reasoning',
    name: 'Only Reasoning',
    contextWindow: 1_000,
    maxTokens: 128_000,
    supportsImages: false,
    billing: { free: false },
    reasoning: {
      supports: true,
      onlyReasoning: true,
      canDisableThinking: true,
      supportedEfforts: ['low', 'high', 'max'],
    },
  }])
}

/** The thinking map this adapter offers for a catalog's single row. */
function thinkingModelFor(
  catalog: WorkBuddyCatalog,
  region: 'cn' | 'global',
): { thinkingLevelMap?: Record<string, string | null> } | undefined {
  const { adapter } = createWorkBuddyAdapter({
    catalog,
    region,
    store: {} as WorkBuddyCredentialStore,
    shim: {
      ready: Promise.resolve(),
      baseUrl: () => 'http://127.0.0.1:1',
      token: () => 'test-token',
      close: async () => {},
    } as WorkBuddyShim,
  })
  const snapshot = (adapter as unknown as { current(): AdapterSnapshot }).current()
  const id = catalog.current()[0]?.id ?? ''
  return snapshot.models.getModel(WORKBUDDY_PROVIDER, id) as
    | { thinkingLevelMap?: Record<string, string | null> }
    | undefined
}

describe('WorkBuddy adapter model descriptors', () => {
  it('uses WorkBuddy\'s max_tokens output-cap field', () => {
    const catalog = new WorkBuddyCatalog([{
      id: 'model', name: 'Model', contextWindow: 1_000, maxTokens: 128_000,
      supportsImages: false, billing: { free: false },
    }])
    const { adapter } = createWorkBuddyAdapter({
      catalog,
      store: {} as WorkBuddyCredentialStore,
      shim: {
        ready: Promise.resolve(),
        baseUrl: () => 'http://127.0.0.1:1',
        token: () => 'test-token',
        close: async () => {},
      } as WorkBuddyShim,
    })

    // `current()` is private in the adapter's public API, but this is the
    // descriptor seam pi-ai reads before it serializes a request.
    const snapshot = (adapter as unknown as { current(): AdapterSnapshot }).current()
    expect(snapshot.models.getModel(WORKBUDDY_PROVIDER, 'model')?.compat?.maxTokensField).toBe('max_tokens')
  })

  it('keeps the `off` thinking level selectable when thinking can be disabled', () => {
    // `off` must stay pinned to a string: pi-ai exposes a level only when its
    // `thinkingLevelMap` entry is a string, and `null` would drop it from the
    // picker. The wire spelling is stripped in *both* regions since #87 — see
    // `dropUnsupportedEffort` and its specs, plus issues #49 and #87.
    // Known limitation that stays: selecting Off does not guarantee thinking is
    // disabled — the field is omitted and the upstream decides.
    const catalog = new WorkBuddyCatalog([{
      id: 'model', name: 'Model', contextWindow: 1_000, maxTokens: 128_000,
      supportsImages: false, billing: { free: false },
      reasoning: { supports: true, onlyReasoning: false, canDisableThinking: true, supportedEfforts: ['low', 'high', 'max'] },
    }])
    const { adapter } = createWorkBuddyAdapter({
      catalog,
      store: {} as WorkBuddyCredentialStore,
      shim: {
        ready: Promise.resolve(),
        baseUrl: () => 'http://127.0.0.1:1',
        token: () => 'test-token',
        close: async () => {},
      } as WorkBuddyShim,
    })

    const snapshot = (adapter as unknown as { current(): AdapterSnapshot }).current()
    const model = snapshot.models.getModel(WORKBUDDY_PROVIDER, 'model')
    expect(model?.thinkingLevelMap?.off).toBe('off')
    // A model without the declaration still offers no `off` at all.
    const bare = new WorkBuddyCatalog([{
      id: 'bare', name: 'Bare', contextWindow: 1_000, maxTokens: 8_000,
      supportsImages: false, billing: { free: false },
      reasoning: { supports: true, onlyReasoning: true, canDisableThinking: false, supportedEfforts: ['high'] },
    }])
    const second = createWorkBuddyAdapter({
      catalog: bare,
      store: {} as WorkBuddyCredentialStore,
      shim: {
        ready: Promise.resolve(),
        baseUrl: () => 'http://127.0.0.1:1',
        token: () => 'test-token',
        close: async () => {},
      } as WorkBuddyShim,
    })
    const bareSnapshot = (second.adapter as unknown as { current(): AdapterSnapshot }).current()
    expect(bareSnapshot.models.getModel(WORKBUDDY_PROVIDER, 'bare')?.thinkingLevelMap?.off).toBeNull()
  })

  it('withholds `off` on CN when the model declares it can only reason (issue #87)', () => {
    // The CN catalog ships both flags true on `deepseek-v4.1-flash` and
    // `kimi-k2.8-preview`, which cannot both hold. The endpoint sides with
    // `onlyReasoning` (400 / 11150 for every `off` request), so the picker must
    // not offer a level that is certain to fail.
    const model = thinkingModelFor(onlyReasoningCatalog(), 'cn')
    expect(model?.thinkingLevelMap?.off).toBeNull()
    expect(model?.thinkingLevelMap?.low).toBe('low')
    expect(model?.thinkingLevelMap?.high).toBe('high')
    expect(model?.thinkingLevelMap?.max).toBe('max')
  })

  it('keeps `off` on Global for the same row, so the change stays CN-scoped', () => {
    // The `onlyReasoning` veto is a CN measurement (#87). The international
    // catalog does not carry the contradiction, and hiding Off there would
    // remove a level those models still accept — outside this issue's scope.
    const model = thinkingModelFor(onlyReasoningCatalog(), 'global')
    expect(model?.thinkingLevelMap?.off).toBe('off')
    // The declared efforts are untouched in both regions.
    expect(model?.thinkingLevelMap?.low).toBe('low')
    expect(model?.thinkingLevelMap?.high).toBe('high')
    expect(model?.thinkingLevelMap?.max).toBe('max')
  })

  it('offers no `off` anywhere when the model cannot disable thinking', () => {
    for (const region of ['cn', 'global'] as const) {
      const model = thinkingModelFor(new WorkBuddyCatalog([{
        id: 'model',
        name: 'Model',
        contextWindow: 1_000,
        maxTokens: 128_000,
        supportsImages: false,
        billing: { free: false },
        reasoning: {
          supports: true,
          onlyReasoning: false,
          canDisableThinking: false,
          supportedEfforts: ['low', 'high', 'max'],
        },
      }]), region)
      expect(model?.thinkingLevelMap?.off).toBeNull()
    }
  })

  it('keeps `off` in both regions for a row that only allows disabling', () => {
    // The pre-#87 rule, which Global must keep exactly: declared set present
    // and `canDisableThinking`, with `onlyReasoning` false.
    for (const region of ['cn', 'global'] as const) {
      const model = thinkingModelFor(new WorkBuddyCatalog([{
        id: 'model',
        name: 'Model',
        contextWindow: 1_000,
        maxTokens: 128_000,
        supportsImages: false,
        billing: { free: false },
        reasoning: {
          supports: true,
          onlyReasoning: false,
          canDisableThinking: true,
          supportedEfforts: ['low', 'high', 'max'],
        },
      }]), region)
      expect(model?.thinkingLevelMap?.off).toBe('off')
    }
  })
})

describe('catalog decoration: rate on the name, promo badge on the badge field', () => {
  /**
   * The composer seat renders `model.name` and `model.badge`, and nothing else —
   * so the rate MUST ride the name (it has no field of its own) while the promo
   * badge MUST ride `badge` (that is what the host paints as a tinted pill).
   * Concatenating both into the name, which is what this plugin used to do, is
   * exactly why the seat showed plain text where the card showed chips.
   */
  function listed(promotions: readonly unknown[], credits = 'x0.79') {
    const catalog = new WorkBuddyCatalog([{
      id: 'glm-5.2',
      name: 'GLM-5.2',
      contextWindow: 1_000,
      maxTokens: 32_000,
      supportsImages: false,
      billing: { credits, free: false, badges: ['夜间折扣'] },
      promotions: promotions as never,
    }])
    const { adapter } = createWorkBuddyAdapter({
      catalog,
      store: {} as WorkBuddyCredentialStore,
      shim: {
        ready: Promise.resolve(),
        baseUrl: () => 'http://127.0.0.1:1',
        token: () => 'test-token',
        close: async () => {},
      } as WorkBuddyShim,
    })
    return { adapter, catalog }
  }

  /** The live night-discount entry: factor 0.5 on the night hours only. */
  const nightEntry = {
    label: '夜间折扣',
    factor: 0.5,
    daily: [{ start: '23:00', end: '7:50' }],
    timezone: 'Asia/Shanghai',
    priority: 100,
  }

  it('keeps the badge out of the name and puts it on the badge field', async () => {
    const { adapter } = listed([nightEntry])
    const model = (await adapter.listModels(WORKBUDDY_PROVIDER)).find(entry => entry.id === 'glm-5.2')
    // The name carries the rate and ONLY the rate. Which rate is the clock's
    // business (the promotion scales it inside its window), so the assertion is
    // about the shape: a name plus one multiplier, never a badge glued on.
    expect(model?.name).toMatch(/^GLM-5\.2 · x\d+\.\d{2}$/u)
    expect(model?.name).not.toContain('夜间折扣')
    // Tone is the discount STATE (pinned separately); here only the label matters.
    expect(model?.badge?.text).toBe('夜间折扣')
  })

  it('states the hours and the discount on the hover caption', async () => {
    // The caption rides `description`, which the picker never prints, so it is
    // available as a tooltip without costing a second read. It states the WINDOW
    // and the SIZE of the cut regardless of whether the window is open right
    // now — "when does this hold, and how much" is the question either way.
    const { adapter } = listed([nightEntry])
    const model = (await adapter.listModels(WORKBUDDY_PROVIDER)).find(entry => entry.id === 'glm-5.2')
    expect(model?.description).toContain('23:00–7:50')
    expect(model?.description).toContain('50% off')
  })

  it('quotes the upstream copy instead of deriving hours from the window', async () => {
    // The rule that broke: a 24-hour window plus a "night discount" badge. The
    // derived caption said "0:00–23:59" — describing the whole day as discounted
    // while the upstream's own words say weekdays 09:00–12:00 and 14:00–18:00
    // are FULL PRICE. Quoting is the only faithful option.
    const sentence = '周一至周五 09:00–12:00、14:00–18:00 属高峰原价，非高峰期积分5折'
    const { adapter } = listed([{
      label: '夜间折扣',
      daily: [{ start: '0:00', end: '23:59' }],
      timezone: 'Asia/Shanghai',
      priority: 50,
      hover: { textZh: sentence, textEn: 'Weekdays 09:00–12:00 and 14:00–18:00 are full price.' },
    }])
    const model = (await adapter.listModels(WORKBUDDY_PROVIDER)).find(entry => entry.id === 'glm-5.2')
    expect(model?.description).toBe(sentence)
    // And the derived line must NOT leak in alongside it.
    expect(model?.description).not.toContain('0:00–23:59')
  })

  it('paints the pill green only while a discount is actually charging', async () => {
    // The picker's pill cannot carry a tooltip here (a sibling plugin owns that
    // single slot and draws our badge without one), so the COLOUR has to carry
    // the state: green = you are being charged the discounted rate right now,
    // grey = the badge stands but the price is the full one.
    const catalog = new WorkBuddyCatalog([{
      id: 'glm-5.2',
      name: 'GLM-5.2',
      contextWindow: 1_000,
      maxTokens: 32_000,
      supportsImages: false,
      billing: { credits: 'x0.79', free: false, badges: ['夜间折扣'] },
      promotions: [
        // Night entry: half price, only inside 23:00–7:50.
        { label: '夜间折扣', factor: 0.5, daily: [{ start: '23:00', end: '7:50' }], timezone: 'Asia/Shanghai', priority: 100 },
        // Daytime companion: same badge, no discount at all.
        { label: '夜间折扣', daily: [{ start: '7:50', end: '23:00' }], timezone: 'Asia/Shanghai', priority: 50 },
      ],
    }])
    const { adapter } = createWorkBuddyAdapter({
      catalog,
      store: {} as WorkBuddyCredentialStore,
      shim: {
        ready: Promise.resolve(),
        baseUrl: () => 'http://127.0.0.1:1',
        token: () => 'test-token',
        close: async () => {},
      } as WorkBuddyShim,
    })
    // Wall clock decides, so the assertion is on the INVARIANT rather than on a
    // fixed tone: green exactly when the rate is the discounted one.
    const model = (await adapter.listModels(WORKBUDDY_PROVIDER)).find(entry => entry.id === 'glm-5.2')
    const discounted = model?.name?.includes('x0.40') === true
    expect(model?.badge).toEqual({ text: '夜间折扣', tone: discounted ? 'success' : 'neutral' })
  })

  it('greys a badge whose promotion never states a discount', async () => {
    // `ds-discount-daytime-badge-202608` carries a 24-hour window and no
    // `discount` object: always "running", never cheaper. Green would claim a
    // saving that does not exist.
    const { adapter } = listed([{
      label: '夜间折扣',
      daily: [{ start: '0:00', end: '23:59' }],
      timezone: 'Asia/Shanghai',
      priority: 50,
    }])
    const model = (await adapter.listModels(WORKBUDDY_PROVIDER)).find(entry => entry.id === 'glm-5.2')
    expect(model?.badge).toEqual({ text: '夜间折扣', tone: 'neutral' })
  })

  it('keeps a standing subscriber benefit green at any hour', async () => {
    // `订阅优先` is a perk, not a price: no `daily`, no `validFrom`/`validUntil`,
    // no `factor`. Dimming it claimed the right had lapsed, which it never does
    // — so the clock must not enter the decision at all.
    const catalog = new WorkBuddyCatalog([{
      id: 'glm-5.3',
      name: 'GLM-5.3',
      contextWindow: 1_000,
      maxTokens: 32_000,
      supportsImages: false,
      billing: { credits: 'x0.69', free: false, badges: ['订阅优先'] },
      promotions: [{
        label: '订阅优先',
        priority: 100,
        hover: { textZh: '资源紧张，订阅用户优先开放，如遇排队可切换模型继续使用' },
      }],
    }])
    const { adapter } = createWorkBuddyAdapter({
      catalog,
      store: {} as WorkBuddyCredentialStore,
      shim: {
        ready: Promise.resolve(),
        baseUrl: () => 'http://127.0.0.1:1',
        token: () => 'test-token',
        close: async () => {},
      } as WorkBuddyShim,
    })
    const model = (await adapter.listModels(WORKBUDDY_PROVIDER)).find(entry => entry.id === 'glm-5.3')
    expect(model?.badge).toEqual({ text: '订阅优先', tone: 'success' })
    // The price is untouched: a perk is not a discount, so it must not scale the
    // rate — only the colour reflects that it applies.
    expect(model?.name).toBe('GLM-5.3 · x0.69')
  })

  it('omits both fields for a row with no promotion at all', async () => {
    const catalog = new WorkBuddyCatalog([{
      id: 'plain', name: 'Plain', contextWindow: 1_000, maxTokens: 32_000,
      supportsImages: false, billing: { credits: 'x0.10', free: false },
    }])
    const { adapter } = createWorkBuddyAdapter({
      catalog,
      store: {} as WorkBuddyCredentialStore,
      shim: {
        ready: Promise.resolve(),
        baseUrl: () => 'http://127.0.0.1:1',
        token: () => 'test-token',
        close: async () => {},
      } as WorkBuddyShim,
    })
    const model = (await adapter.listModels(WORKBUDDY_PROVIDER))[0]
    expect(model?.name).toBe('Plain · x0.10')
    expect(model?.badge).toBeUndefined()
    expect(model?.description).toBeUndefined()
  })
})

describe('request-image contract across host generations', () => {
  /**
   * The exact failure observed on ≤0.1.5 hosts: a
   * link-installed plugin runs the pi-ai it was built with (0.1.6, which hands
   * `readImageRequest` a per-image target with no `maxPixels`) against a host
   * attachment service from ≤0.1.5 (which validates `maxPixels` and throws
   * otherwise). The adapter must fill its own route budget into a
   * pixel-less policy before the store sees it.
   */
  const IMAGE_MESSAGE = {
    id: 'test-message' as never,
    role: 'user' as const,
    source: { kind: 'user' as const },
    content: [
      { type: 'text' as const, text: 'describe' },
      { type: 'image' as const, attachment: { attachmentId: 'sha256:test', mediaType: 'image/png', width: 1, height: 1, bytes: 70 } },
    ],
  }

  function imageAdapter(
    store: Record<string, unknown>,
    providerId = WORKBUDDY_PROVIDER,
    resolveImageAccess?: WorkBuddyAdapterOptions['resolveImageAccess'],
  ) {
    const catalog = new WorkBuddyCatalog([{
      id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000, maxTokens: 128_000,
      supportsImages: true, billing: { free: false },
    }])
    return createWorkBuddyAdapter({
      providerId,
      catalog,
      store: {} as WorkBuddyCredentialStore,
      shim: {
        ready: Promise.resolve(),
        baseUrl: () => 'http://127.0.0.1:1',
        token: () => 'test-token',
        close: async () => {},
      } as WorkBuddyShim,
      resolveAttachments: () => store as never,
      ...(resolveImageAccess === undefined ? {} : { resolveImageAccess }),
    }).adapter
  }

  async function serializedImageBody(adapter: ReturnType<typeof imageAdapter>, provider: string, message: never = IMAGE_MESSAGE as never) {
    let body: Record<string, unknown> | undefined
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response('data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      })
    }))
    const call = await adapter.prepareCall(provider, 'glm-5.3')
    for await (const _chunk of call.stream({
      provider,
      model: 'glm-5.3',
      messages: [message],
    })) {
      // The serialized request is the contract under test.
    }
    return body
  }

  function textFromRequest(body: Record<string, unknown> | undefined): string {
    const messages = body?.['messages'] as { content?: string | { text?: string }[] }[] | undefined
    return messages?.map(message => typeof message.content === 'string'
      ? message.content
      : message.content?.map(block => block.text ?? '').join('\n') ?? '').join('\n') ?? ''
  }

  it.each([WORKBUDDY_PROVIDER, 'workbuddy-ai'])('serializes mapped image access and keeps image bytes for %s', async provider => {
    const hostPath = 'C:\\Users\\Corrine Hu\\图片\\原图.png'
    const executionPath = 'Z:\\WorkBuddy Data\\模型工具\\图像 "1".png'
    class PrivatePathAttachmentStore {
      #hostPath = hostPath

      imageHostPath() {
        return this.#hostPath
      }

      async readImageRequest() {
        return {
        variantId: 'variant' as never,
        attachment: IMAGE_MESSAGE.content[1]?.type === 'image' ? IMAGE_MESSAGE.content[1].attachment : undefined,
        data: new Uint8Array([1, 2, 3]),
        mediaType: 'image/png',
        bytes: 3,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
        } as never
      }
    }
    const store = new PrivatePathAttachmentStore()
    const adapter = imageAdapter(store as unknown as Record<string, unknown>, provider, (attachments, ref) => resolveImageAttachmentAccess(
        attachments,
        path => path === hostPath ? executionPath : undefined,
        ref,
      ))

    const body = await serializedImageBody(adapter, provider)
    const modelText = textFromRequest(body)
    const serialized = JSON.stringify(body)
    expect(modelText).toContain(JSON.stringify(executionPath))
    expect(modelText).toContain('Normalized copy (read-only;')
    expect(serialized).toContain('data:image/png;base64,AQID')
    expect(modelText).not.toContain(hostPath)

    const offloaded = {
      ...IMAGE_MESSAGE,
      content: [
        IMAGE_MESSAGE.content[0],
        { type: 'image' as const, attachment: IMAGE_MESSAGE.content[1]?.type === 'image' ? IMAGE_MESSAGE.content[1].attachment : undefined, offloaded: true as const },
      ],
    } as never
    const offloadedBody = await serializedImageBody(adapter, provider, offloaded)
    const offloadedText = textFromRequest(offloadedBody)
    expect(offloadedText).toContain('image omitted to fit request image limits')
    expect(offloadedText).toContain(JSON.stringify(executionPath))
  })

  it('propagates attachment path errors instead of hiding them', async () => {
    const store = {
      imageHostPath: () => { throw new Error('invalid image reference') },
      readImageRequest: async () => ({
        variantId: 'variant' as never,
        attachment: IMAGE_MESSAGE.content[1]?.type === 'image' ? IMAGE_MESSAGE.content[1].attachment : undefined,
        data: new Uint8Array([1, 2, 3]),
        mediaType: 'image/png',
        bytes: 3,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
      }) as never,
    }
    const adapter = imageAdapter(store, WORKBUDDY_PROVIDER, (attachments, ref) =>
      resolveImageAttachmentAccess(attachments, () => undefined, ref))
    const call = await adapter.prepareCall(WORKBUDDY_PROVIDER, 'glm-5.3')
    await expect(async () => {
      for await (const _chunk of call.stream({
        provider: WORKBUDDY_PROVIDER,
        model: 'glm-5.3',
        messages: [IMAGE_MESSAGE as never],
      })) {
        // The attachment failure occurs before the HTTP request.
      }
    }).rejects.toThrow('invalid image reference')
  })

  it('keeps the short handle when the attachment store offers no host path', async () => {
    // Plan §5's second degradation row: the mapper never runs without a host
    // path, so the request must keep the plain handle and the image bytes.
    const store = {
      imageHostPath: () => undefined,
      readImageRequest: async () => ({
        variantId: 'variant' as never,
        attachment: IMAGE_MESSAGE.content[1]?.type === 'image' ? IMAGE_MESSAGE.content[1].attachment : undefined,
        data: new Uint8Array([1, 2, 3]),
        mediaType: 'image/png',
        bytes: 3,
        width: 1,
        height: 1,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
      }) as never,
    }
    const adapter = imageAdapter(store as unknown as Record<string, unknown>, WORKBUDDY_PROVIDER, (attachments, ref) =>
      resolveImageAttachmentAccess(attachments, () => 'Z:\\would-be-mapping.png', ref))
    const body = await serializedImageBody(adapter, WORKBUDDY_PROVIDER)
    const modelText = textFromRequest(body)
    expect(modelText).not.toContain('Normalized copy (read-only;')
    expect(modelText).not.toContain('Z:\\would-be-mapping.png')
    expect(JSON.stringify(body)).toContain('data:image/png;base64,AQID')
  })

  it('fills the route pixel budget for a store that validates maxPixels (≤0.1.5 hosts)', async () => {
    let observed: unknown
    const store = {
      readImageRequest(_ref: unknown, policy: { maxPixels?: number }) {
        // The ≤0.1.5 contract, verbatim in spirit.
        if (!Number.isSafeInteger(policy.maxPixels) || (policy.maxPixels ?? 0) <= 0) {
          throw new Error('Image request maxPixels must be a positive integer.')
        }
        observed = policy
        // Sentinel past validation: proves the request survived the contract.
        throw new Error('PAST_VALIDATION')
      },
    }
    const adapter = imageAdapter(store)
    const call = await adapter.prepareCall(WORKBUDDY_PROVIDER, 'glm-5.3')
    // The message rides dsh-llm's branded ids/media types; the test's interest
    // is the policy at the attachment boundary, not Message branding.
    const messages = [IMAGE_MESSAGE as never]
    await expect(async () => {
      for await (const _chunk of call.stream({ provider: WORKBUDDY_PROVIDER, model: 'glm-5.3', messages })) {
        // drain; the store's sentinel is expected to end the iteration
      }
    }).rejects.toThrow('PAST_VALIDATION')
    expect(observed).toMatchObject({ maxPixels: 4_194_304 })
  })

  it('passes a policy that already carries maxPixels through untouched', async () => {
    let observed: unknown
    const store = {
      readImageRequest(_ref: unknown, policy: Record<string, unknown>) {
        observed = policy
        throw new Error('PAST_VALIDATION')
      },
    }
    const adapter = imageAdapter(store)
    const call = await adapter.prepareCall(WORKBUDDY_PROVIDER, 'glm-5.3')
    const messages = [IMAGE_MESSAGE as never]
    await expect(async () => {
      for await (const _chunk of call.stream({ provider: WORKBUDDY_PROVIDER, model: 'glm-5.3', messages })) {
        // drain
      }
    }).rejects.toThrow('PAST_VALIDATION')
    // The target shape reached the store with only the budget added. Since
    // pi-ai 1.9 the per-image target carries no maxBytes of its own — the
    // byte cap comes from the route budget the wrapper fills in.
    expect(observed).toMatchObject({ width: 1, height: 1, maxPixels: 4_194_304 })
  })

  it('replaces a present-but-non-positive maxPixels with the route budget', async () => {
    // The ≤0.1.5 store accepts only a *positive* safe integer; 0 and negatives
    // are safe integers and would slip through an isSafeInteger-only guard,
    // then be rejected by the store — so the wrapper replaces them too.
    // Called directly on the wrapped store (pi-ai itself always sends a
    // pixel-less target, so only a future pi-ai could produce these shapes).
    let observed: { maxPixels?: number } | undefined
    const store = {
      readImageRequest(_ref: unknown, policy: { maxPixels?: number }) {
        if (!Number.isSafeInteger(policy.maxPixels) || (policy.maxPixels ?? 0) <= 0) {
          throw new Error('Image request maxPixels must be a positive integer.')
        }
        observed = policy
        return Promise.resolve({ bytes: 1 })
      },
    }
    const adapter = imageAdapter(store)
    const wrapped = (adapter as unknown as {
      config: { resolveAttachments: () => { readImageRequest: (ref: unknown, policy: unknown, signal?: AbortSignal) => Promise<unknown> } }
    }).config.resolveAttachments()
    for (const invalid of [0, -1]) {
      observed = undefined
      await wrapped.readImageRequest(
        { attachmentId: 'sha256:test', mediaType: 'image/png', width: 1, height: 1, bytes: 70 },
        { width: 1, height: 1, maxBytes: 1_048_576, maxPixels: invalid },
      )
      expect(observed).toMatchObject({ maxPixels: 4_194_304 })
    }
    // A positive value is forwarded exactly as received.
    await wrapped.readImageRequest(
      { attachmentId: 'sha256:test', mediaType: 'image/png', width: 1, height: 1, bytes: 70 },
      { maxPixels: 999 },
    )
    expect(observed).toMatchObject({ maxPixels: 999 })
  })
})

describe('WorkBuddy adapter retry policy', () => {
  /** The minimum options every adapter here shares; the policy is what varies. */
  function baseOptions(): WorkBuddyAdapterOptions {
    return {
      catalog: new WorkBuddyCatalog([{
        id: 'model', name: 'Model', contextWindow: 1_000, maxTokens: 8_000,
        supportsImages: false, billing: { free: false },
      }]),
      store: {} as WorkBuddyCredentialStore,
      shim: {
        ready: Promise.resolve(),
        baseUrl: () => 'http://127.0.0.1:1',
        token: () => 'test-token',
        close: async () => {},
      } as WorkBuddyShim,
    }
  }

  it('serves the resolved policy its plugin config handed it', () => {
    // WorkBuddy's upstream can drop every request for minutes; the default
    // budget (5 retries ≈ 15.5 s of scheduled backoff, before per-request
    // time) exhausts inside such a window and the turn fails with a transport
    // error. The plugin config is where that budget is raised, so the adapter
    // must serve exactly what it resolved.
    const policy = resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 15,
      backoff: { initialDelayMs: 2_000, maxDelayMs: 30_000 },
    }, 'dsh-workbuddy-connect retryPolicy')
    const { adapter } = createWorkBuddyAdapter({ ...baseOptions(), retryPolicy: policy })
    expect(adapter.providerRetryPolicy(WORKBUDDY_PROVIDER)).toEqual(policy)
  })

  it('keeps the dsh-llm default when no policy is configured', () => {
    const { adapter } = createWorkBuddyAdapter(baseOptions())
    expect(adapter.providerRetryPolicy(WORKBUDDY_PROVIDER)).toMatchObject({
      mode: 'normal',
      maxRetries: 5,
      initialDelayMs: 500,
      maxDelayMs: 10_000,
    })
  })
})
