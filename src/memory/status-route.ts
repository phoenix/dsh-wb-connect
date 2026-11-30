/**
 * The memory row's own same-origin route: what memory is doing, and the one
 * place its configuration can be changed from the UI.
 *
 * Two guards, the same pair the probe route uses, because saving is a write:
 *
 * 1. **Loopback Host + Origin** drops DNS-rebinding pages, whose requests
 *    arrive addressed to the attacker's domain.
 * 2. **An in-process random key**, minted per process and handed only to the
 *    card with the GET document. Loopback alone is not authentication — any
 *    local process can send `Host: 127.0.0.1` — and this route writes the
 *    profile's plugin configuration, so the caller has to prove it was told the
 *    key.
 *
 * Persistence goes through DSH's `configEditor`, never by editing the profile
 * patch ourselves: that file belongs to the user and holds other plugins' rows
 * and comments. A profile that cannot save reports the refusal instead of
 * claiming the value landed.
 *
 * @module memory/status-route
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { hostIsLoopback, originIsLoopback } from '../loopback.ts'
import { MEMORY_KEY_HEADER, MEMORY_STATUS_PATH } from './status-path.ts'
import type {
  MemoryCardConfig,
  MemoryCardPaths,
  MemoryCardSaveResult,
  MemoryCardStatus,
  MemoryCardUpdate,
} from './status-path.ts'
import { isMemoryCardUpdate } from './status-path.ts'

/** Largest body accepted; these payloads are a few hundred bytes. */
const MAX_BODY_BYTES = 4096

/** Node lowercases inbound header names, so the write key is read under that form. */
const KEY_HEADER = MEMORY_KEY_HEADER.toLowerCase()

/** Mint the per-process control key. */
export function createMemoryKey(): string {
  return randomBytes(24).toString('hex')
}

/** What the route needs from the memory row. */
export interface MemoryStatusRouteOptions {
  /** The configuration this row is running under, read live. */
  config: () => MemoryCardConfig
  /** The files the row writes to, resolved for the current process. */
  paths: () => MemoryCardPaths
  /** Turns the extraction ledger has recorded, or `undefined` when unreadable. */
  extractionCount: () => Promise<number>
  /**
   * Persist a partial configuration. Resolves to `undefined` on success, or a
   * short reason the card shows verbatim. Absent when this profile cannot
   * persist plugin configuration at all.
   */
  save?: ((update: MemoryCardUpdate) => Promise<string | undefined>) | undefined
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}

/** Constant-time key comparison; a length mismatch is a failure, not a crash. */
function keyMatches(expected: string, presented: string | undefined): boolean {
  if (presented === undefined || presented.length !== expected.length) return false
  const a = Buffer.from(expected)
  const b = Buffer.from(presented)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Read the request body with a hard ceiling. */
async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    total += buffer.length
    if (total > MAX_BODY_BYTES) return undefined
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Assemble the card's document. */
async function memoryStatusDocument(
  deps: MemoryStatusRouteOptions,
  key: string | undefined,
): Promise<MemoryCardStatus & { key?: string }> {
  const document: MemoryCardStatus = {
    config: deps.config(),
    paths: deps.paths(),
    extractionCount: await deps.extractionCount().catch(() => 0),
    canSave: deps.save !== undefined,
  }
  // The key rides only the GET: it authorizes writes, so it is never echoed
  // back in a save's response.
  return key === undefined ? document : { ...document, key }
}

/**
 * The route's handler, extracted so tests can mount it on a bare server with
 * a known key.
 * @param deps - row state and the save port.
 * @param key - the per-process control key.
 * @param options - `requireKey` is false for the read-only GET.
 * @returns the Node request handler.
 */
export function memoryStatusHandler(
  deps: MemoryStatusRouteOptions,
  key: string,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    if (!hostIsLoopback(req.headers.host) || !originIsLoopback(req.headers.origin)) {
      json(res, 403, { error: 'request-not-trusted' })
      return
    }
    if (req.method === 'GET') {
      try {
        json(res, 200, await memoryStatusDocument(deps, key))
      } catch (error: unknown) {
        json(res, 500, { error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' })
      return
    }
    if (!keyMatches(key, req.headers[KEY_HEADER] as string | undefined)) {
      json(res, 403, { error: 'invalid-memory-key' })
      return
    }
    const body = await readBody(req)
    if (body === undefined) {
      json(res, 413, { error: 'body too large' })
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      json(res, 400, { error: 'invalid update' })
      return
    }
    if (!isMemoryCardUpdate(parsed)) {
      json(res, 400, { error: 'invalid update' })
      return
    }
    if (deps.save === undefined) {
      const refused: MemoryCardSaveResult = {
        saved: false,
        detail: 'this profile cannot persist plugin configuration',
      }
      json(res, 200, refused)
      return
    }
    try {
      const detail = await deps.save(parsed)
      const result: MemoryCardSaveResult = detail === undefined ? { saved: true } : { saved: false, detail }
      json(res, 200, result)
    } catch (error: unknown) {
      json(res, 200, {
        saved: false,
        detail: error instanceof Error ? error.message : String(error),
      } satisfies MemoryCardSaveResult)
    }
  }
}

/**
 * Mount the memory route on an optional webServer context.
 * @param ctx - the webServer-carrying context.
 * @param deps - row state and the save port.
 * @param key - the per-process control key.
 */
export function registerMemoryStatusRoute(
  ctx: Context,
  deps: MemoryStatusRouteOptions,
  key: string,
): void {
  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: MEMORY_STATUS_PATH,
      handler: memoryStatusHandler(deps, key),
    })
    return () => {
      dispose()
    }
  }, 'dsh-workbuddy-connect: memory status route')
}
