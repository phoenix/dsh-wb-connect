import { describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import {
  createMemoryKey,
  memoryStatusHandler,
  type MemoryStatusRouteOptions,
} from '../../src/memory/status-route.ts'
import {
  MEMORY_KEY_HEADER,
  MEMORY_STATUS_PATH,
  isMemoryCardUpdate,
  memoryWriteHeaders,
} from '../../src/memory/status-path.ts'

/**
 * The memory card's route is the only thing that writes this plugin's
 * configuration, and it does so into the user's profile. These tests pin the
 * guards that keep that honest: a loopback page alone is not authorization, a
 * refused save never reports success, and the GET never leaks a write.
 */

const KEY = 'a'.repeat(48)

/** Minimal request: loopback Host/Origin unless told otherwise. */
function request(method: string, body?: unknown, options: {
  host?: string
  origin?: string
  key?: string
} = {}): IncomingMessage {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage
  stream.method = method
  stream.headers = {
    host: options.host ?? '127.0.0.1:10052',
    ...options.origin === undefined ? {} : { origin: options.origin },
    ...options.key === undefined ? {} : { 'x-workbuddy-probe-key': options.key },
    'content-type': 'application/json',
  } as IncomingMessage['headers']
  return stream
}

/** Minimal response capturing what the handler wrote. */
function response(): { res: ServerResponse; status: () => number; body: () => unknown } {
  let status = 0
  let payload = ''
  const res = {
    writeHead: (code: number) => { status = code },
    end: (chunk?: string) => { payload += chunk ?? '' },
  } as unknown as ServerResponse
  return {
    res,
    status: () => status,
    body: () => (payload === '' ? undefined : JSON.parse(payload)),
  }
}

function deps(overrides: Partial<MemoryStatusRouteOptions> = {}): MemoryStatusRouteOptions {
  return {
    config: () => ({
      enabled: true,
      hotMemoryEnabled: true,
      coldMemoryEnabled: false,
      autoExtractionEnabled: true,
    }),
    paths: () => ({ userMemory: 'C:/Users/u/.dsh/memory' }),
    extractionCount: async () => 3,
    save: async () => undefined,
    ...overrides,
  }
}

describe('memory card route', () => {
  it('answers the GET with the running configuration, the paths, and the write key', async () => {
    const handler = memoryStatusHandler(deps(), KEY)
    const out = response()
    await handler(request('GET'), out.res)

    expect(out.status()).toBe(200)
    const body = out.body() as Record<string, unknown>
    expect(body['config']).toMatchObject({ enabled: true, coldMemoryEnabled: false })
    expect(body['extractionCount']).toBe(3)
    expect(body['canSave']).toBe(true)
    expect(body['key']).toBe(KEY)
  })

  it('refuses a page that is not on loopback, before reading any body', async () => {
    const save = vi.fn(async () => undefined)
    const handler = memoryStatusHandler(deps({ save }), KEY)
    const out = response()
    await handler(request('POST', { enabled: false }, { host: 'evil.example.com', key: KEY }), out.res)

    expect(out.status()).toBe(403)
    expect(save).not.toHaveBeenCalled()
  })

  it('refuses a write without the in-process key, since loopback alone is not authentication', async () => {
    const save = vi.fn(async () => undefined)
    const handler = memoryStatusHandler(deps({ save }), KEY)
    const out = response()
    await handler(request('POST', { enabled: false }), out.res)

    expect(out.status()).toBe(403)
    expect(out.body()).toMatchObject({ error: 'invalid-memory-key' })
    expect(save).not.toHaveBeenCalled()
  })

  it('refuses a body that is not a recognised update', async () => {
    const save = vi.fn(async () => undefined)
    const handler = memoryStatusHandler(deps({ save }), KEY)
    const out = response()
    await handler(request('POST', { hindsightUrl: 'http://x' }, { key: KEY }), out.res)

    expect(out.status()).toBe(400)
    expect(save).not.toHaveBeenCalled()
  })

  it('reports a successful save as saved', async () => {
    const save = vi.fn(async () => undefined)
    const handler = memoryStatusHandler(deps({ save }), KEY)
    const out = response()
    await handler(request('POST', { enabled: false }, { key: KEY }), out.res)

    expect(save).toHaveBeenCalledWith({ enabled: false })
    expect(out.body()).toEqual({ saved: true })
  })

  it('never reports success for a refusal: the reason comes back to the card', async () => {
    const handler = memoryStatusHandler(deps({ save: async () => 'a higher layer overrides this value' }), KEY)
    const out = response()
    await handler(request('POST', { enabled: false }, { key: KEY }), out.res)

    expect(out.body()).toEqual({ saved: false, detail: 'a higher layer overrides this value' })
  })

  it('turns a thrown save into a refusal with its message, not a broken response', async () => {
    const handler = memoryStatusHandler(deps({
      save: async () => { throw new Error('Configuration entry is no longer available') },
    }), KEY)
    const out = response()
    await handler(request('POST', { enabled: false }, { key: KEY }), out.res)

    expect(out.status()).toBe(200)
    expect(out.body()).toMatchObject({ saved: false, detail: 'Configuration entry is no longer available' })
  })

  it('says so when the profile cannot persist configuration at all', async () => {
    const handler = memoryStatusHandler(deps({ save: undefined }), KEY)
    const out = response()
    await handler(request('POST', { enabled: false }, { key: KEY }), out.res)

    expect(out.body()).toMatchObject({ saved: false })
    const body = out.body() as Record<string, unknown>
    expect(String(body['detail'])).toContain('cannot persist')
  })

  it('mints a fresh key per process', () => {
    expect(createMemoryKey()).not.toBe(createMemoryKey())
    expect(createMemoryKey()).toHaveLength(48)
  })
})

describe('shared update contract', () => {
  it('accepts the two shapes the card sends', () => {
    expect(isMemoryCardUpdate({ enabled: false })).toBe(true)
    expect(isMemoryCardUpdate({
      enabled: true, hotMemoryEnabled: true, coldMemoryEnabled: true, autoExtractionEnabled: false,
    })).toBe(true)
    expect(isMemoryCardUpdate({ hindsightUrl: 'http://h:8888', hindsightBankId: 'coding' })).toBe(true)
  })

  it('rejects anything else, so a malformed body cannot reach the profile', () => {
    expect(isMemoryCardUpdate(undefined)).toBe(false)
    expect(isMemoryCardUpdate([])).toBe(false)
    expect(isMemoryCardUpdate({})).toBe(false)
    expect(isMemoryCardUpdate({ enabled: 'yes' })).toBe(false)
    expect(isMemoryCardUpdate({ hindsightUrl: 'http://h:8888' })).toBe(false)
    expect(isMemoryCardUpdate({ granted: true, role: 'admin' })).toBe(false)
  })

  it('mounts under the path the card fetches', () => {
    expect(MEMORY_STATUS_PATH).toBe('/plugins/dsh-workbuddy-connect/memory')
  })

  /**
   * The card used to save without the key: the route refused it with `403
   * invalid-memory-key` before anything reached the profile, which looked like
   * the configured Hindsight endpoint rejecting the user. These two pin the
   * halves together — the header the card sends is the one the route reads.
   */
  it('sends the key under the header the route reads, so a save is not refused', async () => {
    const save = vi.fn(async () => undefined)
    const handler = memoryStatusHandler(deps({ save }), KEY)
    const out = response()
    await handler(
      request('POST', { hindsightUrl: 'http://h:8888', hindsightBankId: 'coding' }, {
        key: memoryWriteHeaders(KEY)[MEMORY_KEY_HEADER] ?? '',
      }),
      out.res,
    )

    expect(out.status()).toBe(200)
    expect(out.body()).toEqual({ saved: true })
    expect(save).toHaveBeenCalledWith({ hindsightUrl: 'http://h:8888', hindsightBankId: 'coding' })
  })

  it('omits the key header when no read has happened yet, rather than sending a blank one', () => {
    expect(memoryWriteHeaders(undefined)).not.toHaveProperty(MEMORY_KEY_HEADER)
    expect(memoryWriteHeaders('')).not.toHaveProperty(MEMORY_KEY_HEADER)
    expect(memoryWriteHeaders(KEY)).toMatchObject({
      'content-type': 'application/json',
      [MEMORY_KEY_HEADER]: KEY,
    })
  })
})
