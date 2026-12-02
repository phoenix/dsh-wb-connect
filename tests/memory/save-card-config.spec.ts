import { afterEach, describe, expect, it, vi } from 'vitest'
import { saveCardConfig } from '../../src/memory/plugin.ts'
import type { Config } from '../../src/memory/plugin.ts'

/**
 * The card's save path is the only writer of this row's configuration, and it
 * had two defects that both looked like somebody else's fault:
 *
 * - Blanking either endpoint field assigned `undefined` instead of removing the
 *   key. The config editor compares the composed row against the candidate it
 *   was handed, and a key holding `undefined` is a difference, so the save was
 *   refused as `Configuration for "memory-orchestrator" is overridden by a home
 *   patch or command-line overlay` — a message about layers, for a bug in this
 *   function.
 * - Nothing checked that the address answered, so a dead host or a misspelled
 *   bank was persisted and only failed later, silently, at recall time.
 */

/** The config the row runs under. */
function running(overrides: Partial<Config> = {}): Config {
  return {
    enabled: true,
    hotMemoryEnabled: true,
    coldMemoryEnabled: false,
    autoExtractionEnabled: false,
    autoRecallEnabled: true,
    userCharLimit: 2200,
    projectCharLimit: 4000,
    ...overrides,
  }
}

interface Recorded {
  readonly edits: Array<Record<string, unknown>>
  readonly ctx: never
}

/** A context whose config editor records the candidate it was asked to write. */
function context(): Recorded {
  const edits: Array<Record<string, unknown>> = []
  const ctx = {
    get: (name: string) => (name === 'configEditor'
      ? {
        edit: async (
          _entry: unknown,
          change: (current: Record<string, unknown>) => Record<string, unknown>,
        ) => { edits.push(change({})) },
      }
      : undefined),
    fiber: { entry: { id: 'memory-orchestrator' } },
  }
  return { edits, ctx: ctx as never }
}

/** Answer every probe with a healthy bank. */
function stubHealthy(): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('saving the memory card configuration', () => {
  it('removes a blanked bank key instead of writing an undefined one', async () => {
    // The regression: `{ hindsightBankId: undefined }` survived the editor's
    // comparison and was reported as a layer override.
    stubHealthy()
    const { ctx, edits } = context()
    const refusal = await saveCardConfig(
      ctx,
      { hindsightUrl: 'http://host:8888', hindsightBankId: '' },
      running({ hindsightUrl: 'http://host:8888', hindsightBankId: 'coding' }),
    )

    expect(refusal).toBeUndefined()
    expect(edits).toHaveLength(1)
    expect(edits[0]).not.toHaveProperty('hindsightBankId')
    expect(edits[0]).toMatchObject({ hindsightUrl: 'http://host:8888' })
  })

  it('removes a blanked url key instead of writing an undefined one', async () => {
    const { ctx, edits } = context()
    const refusal = await saveCardConfig(
      ctx,
      { hindsightUrl: '', hindsightBankId: 'coding' },
      running({ hindsightUrl: 'http://host:8888' }),
    )

    expect(refusal).toBeUndefined()
    expect(edits[0]).not.toHaveProperty('hindsightUrl')
  })

  it('saves the REST root when the user pasted the MCP address', async () => {
    stubHealthy()
    const { ctx, edits } = context()
    await saveCardConfig(
      ctx,
      { hindsightUrl: 'http://100.116.254.113:8888/mcp', hindsightBankId: 'coding' },
      running(),
    )

    expect(edits[0]).toMatchObject({ hindsightUrl: 'http://100.116.254.113:8888' })
  })

  it('refuses to save an address that does not answer, and says why', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connect ECONNREFUSED') }))
    const { ctx, edits } = context()
    const refusal = await saveCardConfig(
      ctx,
      { hindsightUrl: 'http://host:8888', hindsightBankId: 'coding' },
      running(),
    )

    expect(refusal).toContain('无法连接')
    // A refused verification must not reach the profile.
    expect(edits).toHaveLength(0)
  })

  it('refuses a bank the service does not have', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))
    const { ctx, edits } = context()
    const refusal = await saveCardConfig(
      ctx,
      { hindsightUrl: 'http://host:8888', hindsightBankId: 'codingg' },
      running(),
    )

    expect(refusal).toContain('codingg')
    expect(edits).toHaveLength(0)
  })

  it('does not probe when only the switches change', async () => {
    const fetch = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const { ctx, edits } = context()
    const refusal = await saveCardConfig(ctx, { hotMemoryEnabled: false }, running())

    expect(refusal).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
    expect(edits[0]).toMatchObject({ hotMemoryEnabled: false })
  })

  it('verifies the stored endpoint when cold memory is switched on', async () => {
    // Turning the knowledge base on is when the address starts being used, so a
    // value written before saves were checked must not be trusted blindly.
    const fetch = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const { ctx } = context()
    const refusal = await saveCardConfig(
      ctx,
      { coldMemoryEnabled: true },
      running({ hindsightUrl: 'http://100.116.254.113:8888/mcp' }),
    )

    expect(refusal).toBeUndefined()
    expect(String((fetch.mock.calls[0] as unknown[])[0]))
      .toBe('http://100.116.254.113:8888/v1/default/banks/coding/stats')
  })

  it('refuses to switch cold memory on when the stored endpoint is dead', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connect ECONNREFUSED') }))
    const { ctx, edits } = context()
    const refusal = await saveCardConfig(
      ctx,
      { coldMemoryEnabled: true },
      running({ hindsightUrl: 'http://host:8888' }),
    )

    expect(refusal).toContain('无法连接')
    expect(edits).toHaveLength(0)
  })

  it('checks the pair that will be saved, not the pair that is running', async () => {
    // Editing only the bank still has to verify against the configured address.
    const fetch = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const { ctx } = context()
    await saveCardConfig(
      ctx,
      { hindsightUrl: 'http://host:8888', hindsightBankId: 'hermes' },
      running({ hindsightUrl: 'http://old:8888', hindsightBankId: 'coding' }),
    )

    expect(String((fetch.mock.calls[0] as unknown[])[0])).toContain('/banks/hermes/stats')
  })

  it('turns the editor\'s layer complaint into something the user can act on', async () => {
    const ctx = {
      get: () => ({
        edit: async () => {
          throw new Error('Configuration for "memory-orchestrator" is overridden by a home patch or command-line overlay')
        },
      }),
      fiber: { entry: { id: 'memory-orchestrator' } },
    } as never

    const refusal = await saveCardConfig(ctx, { enabled: false }, running())
    expect(refusal).toContain('overridden by a home patch')
    expect(refusal).toContain('~/.dsh/cordis.patch.yml')
  })

  it('reports a profile that cannot persist configuration at all', async () => {
    const ctx = { get: () => undefined, fiber: { entry: { id: 'memory-orchestrator' } } } as never
    await expect(saveCardConfig(ctx, { enabled: false }, running())).resolves.toContain('cannot persist')
  })
})
