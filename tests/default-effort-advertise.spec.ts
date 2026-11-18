/**
 * The default reasoning level a WorkBuddy model runs at must reach the picker.
 *
 * `dsh-llm-pi-ai` derives a model's `reasoning.defaultEffort` from the
 * **profile's** configured effort alone — never from the pi-ai descriptor's
 * `thinkingLevelMap`. This plugin builds one profile for the whole route, so
 * every model came back with a tier list and no default: the picker fell back
 * to its literal "Default" caption, and a session that never chose a level sent
 * no `reasoning_effort` at all, even when the upstream row declares one.
 *
 * The catalog already knows the level (it is what `toPiModel` sized the tiers
 * from), so the adapter advertises it — but only when the tier list really
 * offers it. Reporting a level the model does not support makes the kernel
 * reject the request outright with `INVALID_MODEL_REASONING`, which is worse
 * than the picker saying "Default"; that guard is asserted here too.
 */
import { describe, expect, it } from 'vitest'
import { createWorkBuddyAdapter, WORKBUDDY_PROVIDER } from '../src/adapter.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import type { WorkBuddyCatalog as WorkBuddyCatalogType, WorkBuddyModelInfo } from '../src/catalog.ts'
import type { WorkBuddyCredentialStore } from '../src/auth.ts'
import type { WorkBuddyShim } from '../src/shim.ts'
import type { WorkBuddyRegion } from '../src/upstream.ts'

/**
 * A CN row whose declared default is one of its own tiers. `canDisableThinking:
 * false` keeps `off` out of the map, so the tier list is exactly the three
 * declared levels and the expectation below cannot pass by accident.
 */
const CN_GLM: WorkBuddyModelInfo = {
  id: 'glm-5.3',
  name: 'GLM-5.3',
  contextWindow: 1_000_000,
  maxTokens: 64_000,
  supportsImages: true,
  reasoning: {
    supports: true,
    onlyReasoning: true,
    supportedEfforts: ['low', 'high', 'max'],
    defaultEffort: 'max',
    canDisableThinking: false,
  },
  billing: { free: false },
}

function adapterFor(model: WorkBuddyModelInfo, region: WorkBuddyRegion = 'cn') {
  const catalog: WorkBuddyCatalogType = new WorkBuddyCatalog([model])
  return createWorkBuddyAdapter({
    providerId: WORKBUDDY_PROVIDER,
    region,
    catalog,
    store: {} as WorkBuddyCredentialStore,
    shim: {
      ready: Promise.resolve(),
      baseUrl: () => 'http://127.0.0.1:1',
      token: () => 'test-token',
      close: async () => {},
    } as WorkBuddyShim,
    resolveAttachments: () => ({}) as never,
  }).adapter
}

describe('the default reasoning level a model advertises', () => {
  it('reports the catalog default on the exact-route resolution', async () => {
    const info = await adapterFor(CN_GLM).resolveModel(WORKBUDDY_PROVIDER, CN_GLM.id)
    expect(info.reasoning?.efforts.map(level => level.id)).toEqual(['low', 'high', 'max'])
    expect(info.reasoning?.defaultEffort).toBe('max')
  })

  it('reports it on the prepared call too, so the first turn already runs at it', async () => {
    // `prepareCall` is what a step actually dispatches with; a default that
    // only shows up in the picker would still send no `reasoning_effort`.
    const call = await adapterFor(CN_GLM).prepareCall(WORKBUDDY_PROVIDER, CN_GLM.id)
    expect(call.model.reasoning?.defaultEffort).toBe('max')
  })

  it('never reports a level the model does not offer', async () => {
    // An upstream row can declare a default outside its own tier list. Naming
    // it would make the kernel reject every request for this model, so the
    // adapter must stay silent and let the picker say "Default".
    const contradictory: WorkBuddyModelInfo = {
      ...CN_GLM,
      reasoning: { ...CN_GLM.reasoning!, defaultEffort: 'xhigh' },
    }
    const adapter = adapterFor(contradictory)
    const info = await adapter.resolveModel(WORKBUDDY_PROVIDER, contradictory.id)
    expect(info.reasoning?.efforts.map(level => level.id)).not.toContain('xhigh')
    expect(info.reasoning?.defaultEffort).toBeUndefined()
    const call = await adapter.prepareCall(WORKBUDDY_PROVIDER, contradictory.id)
    expect(call.model.reasoning?.defaultEffort).toBeUndefined()
  })

  it('leaves a row with no declared default exactly as the seam built it', async () => {
    // `exactOptionalPropertyTypes` is on, so the absent key is spelled by
    // omitting it rather than by writing `undefined`.
    const { defaultEffort: _omitted, ...declaration } = CN_GLM.reasoning!
    const undeclared: WorkBuddyModelInfo = { ...CN_GLM, reasoning: declaration }
    const info = await adapterFor(undeclared).resolveModel(WORKBUDDY_PROVIDER, undeclared.id)
    expect(info.reasoning?.efforts.map(level => level.id)).toEqual(['low', 'high', 'max'])
    expect(info.reasoning?.defaultEffort).toBeUndefined()
  })

  it('leaves a model with no reasoning capability untouched', async () => {
    const { reasoning: _none, ...withoutReasoning } = CN_GLM
    const plain: WorkBuddyModelInfo = { ...withoutReasoning, id: 'plain-model' }
    const info = await adapterFor(plain).resolveModel(WORKBUDDY_PROVIDER, plain.id)
    expect(info.reasoning).toBeUndefined()
  })
})
