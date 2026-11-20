import type { WorkBuddyWebCreditHistory, WorkBuddyWebCredits } from '../status-paths.ts'

export interface BurnupPoint { at: number, value: number }
export interface BurnupProjection {
  key: string
  name: string
  estimated: boolean
  startTimeMs: number
  endTimeMs: number
  actual: readonly BurnupPoint[]
  ideal: (at: number) => number
  idealTotal: number
  actualTotal: number
  latestAt?: number
  delta?: number
  partial: boolean
}

/** Sum actual package balances by day without manufacturing intermediate reads. */
function actualByDay(histories: readonly WorkBuddyWebCreditHistory[]): BurnupPoint[] {
  const byDay = new Map<string, { at: number, value: number }>()
  for (const history of histories) for (const point of history.points) {
    const date = new Date(point.at)
    const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
    const old = byDay.get(key)
    byDay.set(key, { at: Math.max(old?.at ?? 0, point.at), value: (old?.value ?? 0) + point.remain })
  }
  return [...byDay.values()].sort((a, b) => a.at - b.at)
}

/** Project the chosen real histories and their cycle-initial ideal burnup. */
export function projectBurnup(credits: WorkBuddyWebCredits, key: string): BurnupProjection | undefined {
  if (credits.unlimited === true) return undefined
  const all = credits.history ?? []
  const selected = key === 'total' ? all : all.filter(item => item.key === key)
  if (selected.length === 0) return undefined
  const first = selected[0]!
  const actual = key === 'total' ? actualByDay(selected) : selected.flatMap(item => item.points.map(point => ({ at: point.at, value: point.remain })))
  const latestAt = actual.at(-1)?.at
  const actualTotal = actual.at(-1)?.value ?? 0
  const ideal = (at: number): number => selected.reduce((sum, item) => {
    if (at < item.startTimeMs) return sum
    const progress = Math.min(1, Math.max(0, (at - item.startTimeMs) / (item.endTimeMs - item.startTimeMs)))
    return sum + item.size * (1 - progress)
  }, 0)
  const idealTotal = ideal(latestAt ?? Date.now())
  return {
    key, name: key === 'total' ? 'total' : first.packageName,
    estimated: selected.some(item => item.estimated),
    startTimeMs: Math.min(...selected.map(item => item.startTimeMs)),
    endTimeMs: Math.max(...selected.map(item => item.endTimeMs)),
    actual, ideal, idealTotal: ideal(Math.min(...selected.map(item => item.startTimeMs))), actualTotal,
    ...latestAt === undefined ? {} : { latestAt },
    ...latestAt === undefined ? {} : { delta: actualTotal - idealTotal },
    partial: key === 'total' && credits.accounts.some(pkg => pkg.unlimited !== true && !all.some(item => item.key === (pkg.resourceId ?? pkg.packageName))),
  }
}
