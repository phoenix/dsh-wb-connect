import { describe, expect, it } from 'vitest'
import * as memorySubpath from '../../src/memory/index.ts'

/**
 * The DSH loader validates an entry's `config` against the plugin's exported
 * `Config` schema only; any other export name is invisible to it. A row with no
 * `config` therefore reaches `apply()` as `undefined`, and reading a field off
 * that value fails the whole fiber — the memory row would show `failed` while
 * looking installed. These tests pin the loader-facing contract, not the
 * internal schema object.
 */

interface StandardSchema {
  '~standard': {
    validate(value: unknown): { issues?: readonly unknown[]; value?: unknown }
  }
}

function loaderConfig(): StandardSchema {
  const schema = (memorySubpath as Record<string, unknown>).Config
  expect(schema).toBeDefined()
  return schema as StandardSchema
}

describe('memory subpath plugin export shape', () => {
  it('exports the schema under the name the loader reads', () => {
    expect(loaderConfig()).toBeDefined()
  })

  it('keeps ConfigSchema as an alias of the same schema', () => {
    expect((memorySubpath as Record<string, unknown>).ConfigSchema).toBe(loaderConfig())
  })

  it('resolves defaults for an unconfigured row', () => {
    const result = loaderConfig()['~standard'].validate({})
    expect(result.issues).toBeUndefined()
    expect(result.value).toMatchObject({
      enabled: true,
      hotMemoryEnabled: true,
      coldMemoryEnabled: false,
      // Off by default: a cold extraction call after every substantive turn
      // re-derives what the model already knew while working. The model writes
      // through memory_update / memory_journal instead.
      autoExtractionEnabled: false,
    })
  })
})
