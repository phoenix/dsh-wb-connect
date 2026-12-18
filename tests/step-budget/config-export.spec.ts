import { describe, expect, it } from 'vitest'
import * as stepBudgetSubpath from '../../src/step-budget/index.ts'

/**
 * The DSH loader validates an entry's `config` against the plugin's exported
 * `Config` schema only. A row with no readable schema reaches `apply()` as
 * `undefined` and fails its first field read. These tests pin the
 * loader-facing contract for the step-budget subpath.
 */

interface StandardSchema {
  '~standard': {
    validate(value: unknown): { issues?: readonly unknown[]; value?: unknown }
  }
}

function loaderConfig(): StandardSchema {
  const schema = (stepBudgetSubpath as Record<string, unknown>).Config
  expect(schema).toBeDefined()
  return schema as StandardSchema
}

describe('step-budget subpath plugin export shape', () => {
  it('exports the schema under the name the loader reads', () => {
    expect(loaderConfig()).toBeDefined()
  })

  it('keeps ConfigSchema as an alias of the same schema', () => {
    expect((stepBudgetSubpath as Record<string, unknown>).ConfigSchema).toBe(loaderConfig())
  })

  it('resolves defaults for an unconfigured row', () => {
    const result = loaderConfig()['~standard'].validate({})
    expect(result.issues).toBeUndefined()
    expect(result.value).toMatchObject({
      enabled: true,
      budget: 100,
      userMessageBonus: 10,
      writeBonus: 3,
    })
  })
})
