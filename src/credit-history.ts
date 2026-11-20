/**
 * Current-cycle credit observations: one real balance per package and local day.
 * Only package metadata and balances are stored, never credentials or chat data.
 * A failed write degrades this optional history, never the billing answer.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { WorkBuddyCredits } from './upstream.ts'
import type { WorkBuddyWebCreditHistory, WorkBuddyWebCreditPoint } from './status-paths.ts'

export const WORKBUDDY_CREDIT_HISTORY_FILENAME = '.workbuddy-credit-history.json'
export function workbuddyCreditHistoryPath(filename: string = WORKBUDDY_CREDIT_HISTORY_FILENAME): string {
  return join(resolveDshHome(), filename)
}

interface Document { version: 1, accounts: Record<string, WorkBuddyWebCreditHistory[]> }
function finite(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) }
function isPoint(value: unknown): value is WorkBuddyWebCreditPoint {
  if (typeof value !== 'object' || value === null) return false
  const point = value as Record<string, unknown>
  return finite(point['at']) && finite(point['remain']) && point['remain'] >= 0
}
function isHistory(value: unknown): value is WorkBuddyWebCreditHistory {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return typeof entry['key'] === 'string' && entry['key'] !== ''
    && typeof entry['packageName'] === 'string' && finite(entry['size'])
    && finite(entry['startTimeMs']) && finite(entry['endTimeMs']) && entry['startTimeMs'] < entry['endTimeMs']
    && typeof entry['estimated'] === 'boolean' && Array.isArray(entry['points']) && entry['points'].every(isPoint)
}

export class WorkBuddyCreditHistoryStore {
  private readonly path: string
  private accounts: Record<string, WorkBuddyWebCreditHistory[]> | undefined
  constructor(options: { path?: string } = {}) { this.path = options.path ?? workbuddyCreditHistoryPath() }
  filePath(): string { return this.path }

  private load(): Record<string, WorkBuddyWebCreditHistory[]> {
    if (this.accounts !== undefined) return this.accounts
    const accounts: Record<string, WorkBuddyWebCreditHistory[]> = {}
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, 'utf8'))
      if (typeof parsed === 'object' && parsed !== null) {
        const raw = (parsed as Record<string, unknown>)['version'] === 1 ? (parsed as Record<string, unknown>)['accounts'] : undefined
        if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
          for (const [account, entries] of Object.entries(raw)) {
            if (Array.isArray(entries)) {
              const valid = entries.filter(isHistory)
              if (valid.length > 0) accounts[account] = valid
            }
          }
        }
      }
    } catch { /* Missing or malformed history is an empty optional history. */ }
    this.accounts = accounts
    return accounts
  }

  points(account: string): readonly WorkBuddyWebCreditHistory[] { return this.load()[account] ?? [] }

  record(account: string, credits: WorkBuddyCredits, now: number): void {
    if (account === '' || credits.unlimited === true || !Number.isFinite(now)) return
    const previous = this.load()[account] ?? []
    const next: WorkBuddyWebCreditHistory[] = []
    for (const pkg of credits.accounts) {
      if (pkg.unlimited === true || pkg.size <= 0 || pkg.remain < 0 || pkg.endTimeMs === undefined) continue
      const startTimeMs = pkg.startTimeMs ?? pkg.estimatedStartTimeMs
      if (startTimeMs === undefined || startTimeMs >= pkg.endTimeMs || now < startTimeMs || now > pkg.endTimeMs) continue
      const key = pkg.resourceId ?? pkg.packageName
      const entry: WorkBuddyWebCreditHistory = {
        key, packageName: pkg.packageName, size: pkg.size, startTimeMs, endTimeMs: pkg.endTimeMs,
        estimated: pkg.startTimeMs === undefined, points: [],
      }
      const old = previous.find(item => item.key === key && item.startTimeMs === startTimeMs && item.endTimeMs === pkg.endTimeMs)
      const points = [...old?.points ?? []]
      const today = new Date(now)
      const dayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
      const last = points.at(-1)
      if (last !== undefined && last.at >= dayStart && new Date(last.at).getDate() === today.getDate()
        && new Date(last.at).getMonth() === today.getMonth() && new Date(last.at).getFullYear() === today.getFullYear()) {
        points[points.length - 1] = { at: now, remain: pkg.remain }
      } else points.push({ at: now, remain: pkg.remain })
      entry.points = points
      next.push(entry)
    }
    const accounts = { ...this.load() }
    if (next.length === 0) delete accounts[account]
    else accounts[account] = next
    try {
      const directory = dirname(this.path)
      if (!existsSync(directory)) mkdirSync(directory, { recursive: true })
      const document: Document = { version: 1, accounts }
      const temporary = resolve(`${this.path}.tmp`)
      writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
      renameSync(temporary, this.path)
      this.accounts = accounts
    } catch { /* Billing remains useful when the optional history cannot persist. */ }
  }
}
