import { describe, expect, it } from 'vitest'
import { projectBurnup } from '../src/client/credit-burnup.ts'
import type { WorkBuddyWebCredits, WorkBuddyWebCreditHistory } from '../src/status-paths.ts'

const start = new Date(2026, 10, 1).getTime()
const end = new Date(2026, 11, 1).getTime()
const day20 = new Date(2026, 10, 20).getTime()
const day21 = new Date(2026, 10, 21).getTime()
const history: WorkBuddyWebCreditHistory = {
  key: 'pro', packageName: 'Pro', size: 1000, startTimeMs: start, endTimeMs: end,
  estimated: false, points: [{ at: day20, remain: 900 }, { at: day21, remain: 700 }],
}
function credits(histories: WorkBuddyWebCreditHistory[]): WorkBuddyWebCredits {
  return { total: 700, accounts: [{ resourceId: 'pro', packageName: 'Pro', size: 1000, remain: 700 }], history: histories }
}

describe('credit burnup projection', () => {
  it('burns the cycle-initial total linearly to zero and preserves actual increases', () => {
    const increased = { ...history, points: [{ at: day20, remain: 700 }, { at: day21, remain: 900 }] }
    const projection = projectBurnup(credits([increased]), 'pro')!
    expect(projection.ideal(start)).toBe(1000)
    expect(projection.ideal(end)).toBe(0)
    expect(projection.idealTotal).toBe(1000)
    expect(projection.actual.map(point => point.value)).toEqual([700, 900])
    expect(projection.delta).toBeGreaterThan(0)
  })

  it('sums known package ideals and labels a partial total', () => {
    const other: WorkBuddyWebCreditHistory = { ...history, key: 'bonus', packageName: 'Bonus', size: 500, points: [{ at: day21, remain: 400 }] }
    const value = credits([history, other])
    value.accounts = [...value.accounts, { packageName: 'Unknown', size: 100, remain: 50 }]
    const projection = projectBurnup(value, 'total')!
    expect(projection.ideal(start)).toBe(1500)
    expect(projection.actual.at(-1)?.value).toBe(1100)
    expect(projection.partial).toBe(true)
  })

  it('keeps a single real point rather than inventing a trend', () => {
    const projection = projectBurnup(credits([{ ...history, points: [{ at: day20, remain: 800 }] }]), 'pro')!
    expect(projection.actual).toHaveLength(1)
    expect(projection.estimated).toBe(false)
  })

  it('does not project unlimited or unavailable history', () => {
    expect(projectBurnup({ total: 0, unlimited: true, accounts: [] }, 'total')).toBeUndefined()
    expect(projectBurnup(credits([]), 'total')).toBeUndefined()
  })
})
