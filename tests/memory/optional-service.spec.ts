import { describe, expect, it } from 'vitest'
import { optionalService } from '../../src/memory/plugin.ts'

/**
 * Regression cover for the failure that made every new session uncreatable:
 * the row read `ctx.sessionQuery` without declaring it in `inject`, cordis's
 * service proxy threw `cannot get property "sessionQuery" without inject`, and
 * because that read happened inside `agent/created` the throw aborted session
 * creation instead of merely disabling the optional history feature.
 *
 * These tests drive the same shape through a stand-in context, so the guard is
 * pinned without booting a harness.
 */

/** A context whose service properties throw on direct read, like cordis's proxy. */
function strictContext(services: Record<string, unknown>): {
  ctx: { get(name: string): unknown }
  reads: string[]
} {
  const reads: string[] = []
  return {
    reads,
    ctx: {
      get(name: string): unknown {
        reads.push(name)
        return services[name]
      },
    },
  }
}

describe('optionalService', () => {
  it('returns the provided service', () => {
    const service = { search: () => [] }
    const { ctx, reads } = strictContext({ sessionQuery: service })
    expect(optionalService(ctx as never, 'sessionQuery')).toBe(service)
    expect(reads).toEqual(['sessionQuery'])
  })

  it('returns undefined when nothing provides the service', () => {
    const { ctx } = strictContext({})
    expect(optionalService(ctx as never, 'sessionQuery')).toBeUndefined()
  })

  it('reads through ctx.get, never through the service property itself', () => {
    // A direct property read is what threw; the helper must not touch it.
    const accessed: string[] = []
    const ctx = {
      get: (name: string) => undefined,
    }
    Object.defineProperty(ctx, 'sessionQuery', {
      get() {
        accessed.push('sessionQuery')
        throw new Error('cannot get property "sessionQuery" without inject')
      },
    })
    expect(() => optionalService(ctx as never, 'sessionQuery')).not.toThrow()
    expect(accessed).toEqual([])
  })
})
