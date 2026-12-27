import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MemoryStore,
  calculateNextAttempt,
  classifyFailure,
  deliverWebhooks,
  eventCursorKey,
  formatFailureReason,
  parseSignature,
  parseSignatures,
  parseWebhookRetryAfter,
  signWebhook,
  verifyWebhook,
} from '../src/index.js'
import { verifyWebhook as verifyWebhookWebCrypto } from '../src/webhooks/browser.js'

const T = 'acme'
const A = `G${'A'.repeat(55)}`
const SECRET = 's'.repeat(64)
const NOW = new Date('2026-10-22T12:00:00Z')
const now = () => NOW
const NOW_S = NOW.getTime() / 1000
const HEX = 'ab'.repeat(32)

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function withEvents(count = 3): Promise<MemoryStore> {
  const store = new MemoryStore()
  for (let i = 0; i < count; i++) {
    await store.transaction((tx) => tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: A, detail: `e${i + 1}` }))
  }
  return store
}

/** Answers each POST with the next scripted reply; records each body's detail. */
function receiver(replies: (number | Response | Error | string)[] = []) {
  const details: string[] = []
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    details.push(JSON.parse(init!.body as string).data.exception.detail as string)
    const next = replies.shift() ?? 200
    if (next instanceof Error) throw next
    // A non-Error rejection, as some fetch polyfills produce.
    if (typeof next === 'string') throw next as unknown as Error
    return next instanceof Response ? next : new Response('ok', { status: next })
  }) as typeof globalThis.fetch
  return { details, fetch }
}

const deliver = (store: MemoryStore, fetch: typeof globalThis.fetch, extra: object = {}) =>
  deliverWebhooks({ store, tenantId: T, url: 'https://hooks.example/nostro', secret: SECRET, fetch, now, ...extra })

describe('deliverWebhooks retry state and parking', () => {
  it('records a Retry-After backoff and waits it out only when backoff is on', async () => {
    const store = await withEvents()
    const events = await store.listEvents({ tenantId: T })
    const busy = new Response('slow down', { status: 429, headers: { 'retry-after': '120' } })
    expect((await deliver(store, receiver([busy]).fetch)).failure).toEqual({ eventId: events[0]!.id, reason: 'HTTP 429' })
    const state = await store.getWebhookRetryState(T, 'webhook')
    expect(state).toMatchObject({ consecutiveFailures: 1, nextAttemptAt: new Date('2026-10-22T12:02:00Z') })
    expect(state!.lastFailureReason).toMatch(/^http_429: /)

    const waiting = receiver()
    expect(await deliver(store, waiting.fetch, { backoff: true })).toEqual({
      delivered: 0,
      position: 0,
      failure: { eventId: '', reason: 'backing_off_until_2026-10-22T12:02:00.000Z' },
      contended: false,
    })
    expect(waiting.details).toEqual([])

    // Once the backoff has passed, the same event is retried and the state cleared.
    const later = () => new Date('2026-10-22T12:03:00Z')
    const resumed = receiver()
    expect(await deliver(store, resumed.fetch, { backoff: true, now: later })).toMatchObject({ delivered: 3, failure: null })
    expect(resumed.details).toEqual(['e1', 'e2', 'e3'])
    expect(await store.getWebhookRetryState(T, 'webhook')).toBeNull()
  })

  it('ignores a recorded backoff when backoff is off', async () => {
    const store = await withEvents(1)
    await store.transaction((tx) =>
      tx.setWebhookRetryState(T, 'webhook', { tenantId: T, consumer: 'webhook', consecutiveFailures: 4, nextAttemptAt: new Date('2030-01-01T00:00:00Z') }),
    )
    expect(await deliver(store, receiver().fetch)).toMatchObject({ delivered: 1, failure: null })
  })

  it('reports the pruned-through position while backing off before any position is saved', async () => {
    const store = await withEvents(1)
    await store.transaction((tx) =>
      tx.setWebhookRetryState(T, 'fresh', { tenantId: T, consumer: 'fresh', consecutiveFailures: 1, nextAttemptAt: new Date('2026-10-22T13:00:00Z') }),
    )
    const report = await deliver(store, receiver().fetch, { consumer: 'fresh', backoff: true })
    expect(report).toMatchObject({ delivered: 0, position: 0, contended: false })
    expect(report.failure!.reason).toBe('backing_off_until_2026-10-22T13:00:00.000Z')
    expect(await store.getCursor(eventCursorKey(T, 'fresh'))).toBeNull()
  })

  it('counts consecutive failures and grows the backoff without a Retry-After', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5) // no jitter
    const store = await withEvents(1)
    await deliver(store, receiver([503]).fetch)
    expect((await store.getWebhookRetryState(T, 'webhook'))!.nextAttemptAt).toEqual(new Date(NOW.getTime() + 60_000))
    await deliver(store, receiver([new Error('socket hang up')]).fetch)
    const state = await store.getWebhookRetryState(T, 'webhook')
    expect(state).toMatchObject({ consecutiveFailures: 2, lastFailureReason: 'network_error: socket hang up' })
    expect(state!.nextAttemptAt).toEqual(new Date(NOW.getTime() + 120_000))
  })

  it('reports a non-Error rejection by its string form', async () => {
    const store = await withEvents(1)
    const events = await store.listEvents({ tenantId: T })
    expect((await deliver(store, receiver(['offline']).fetch)).failure).toEqual({ eventId: events[0]!.id, reason: 'offline' })
    expect(await store.getWebhookRetryState(T, 'webhook')).toMatchObject({ consecutiveFailures: 1, lastFailureReason: 'network_error: offline' })
  })

  it('parks a permanently refused event at once when parking is on, and moves past it', async () => {
    const store = await withEvents()
    const events = await store.listEvents({ tenantId: T })
    const { details, fetch } = receiver([new Response(null, { status: 410, statusText: 'Gone' })])
    expect(await deliver(store, fetch, { parkAfter: 3 })).toEqual({
      delivered: 2,
      position: events[2]!.seq,
      failure: null,
      contended: false,
    })
    expect(details).toEqual(['e1', 'e2', 'e3'])
    const parked = await store.getParkedEvents(T, 'webhook')
    expect(parked).toHaveLength(1)
    expect(parked[0]).toMatchObject({ eventSeq: events[0]!.seq, parkedReason: 'permanent_http_410: Gone' })
    expect(await store.getWebhookRetryState(T, 'webhook')).toBeNull()
  })

  it('without parking, a permanent failure stops the round like any other', async () => {
    const store = await withEvents()
    const events = await store.listEvents({ tenantId: T })
    expect(await deliver(store, receiver([404]).fetch)).toMatchObject({
      delivered: 0,
      failure: { eventId: events[0]!.id, reason: 'HTTP 404' },
    })
    expect(await store.getParkedEvents(T, 'webhook')).toEqual([])
  })

  it('parks a refused event only after parkAfter consecutive refusals', async () => {
    const store = await withEvents(2)
    const events = await store.listEvents({ tenantId: T })
    const unprocessable = () => new Response(null, { status: 422, statusText: 'Unprocessable Content' })
    expect((await deliver(store, receiver([unprocessable()]).fetch, { parkAfter: 2 })).failure).toEqual({
      eventId: events[0]!.id,
      reason: 'HTTP 422',
    })
    expect(await store.getParkedEvents(T, 'webhook')).toEqual([])

    const second = receiver([unprocessable()])
    expect(await deliver(store, second.fetch, { parkAfter: 2 })).toMatchObject({ delivered: 1, position: events[1]!.seq, failure: null })
    expect(second.details).toEqual(['e1', 'e2'])
    const parked = await store.getParkedEvents(T, 'webhook')
    expect(parked.map((p) => [p.eventSeq, p.parkedReason])).toEqual([
      [events[0]!.seq, 'refusal_after_2_attempts_http_422: Unprocessable Content'],
    ])
  })

  it('skips an event that was parked earlier without posting it again', async () => {
    const store = await withEvents()
    const events = await store.listEvents({ tenantId: T })
    await store.transaction((tx) => tx.parkEvent(T, 'webhook', events[1]!.seq, 'operator'))
    const { details, fetch } = receiver()
    expect(await deliver(store, fetch)).toEqual({ delivered: 2, position: events[2]!.seq, failure: null, contended: false })
    expect(details).toEqual(['e1', 'e3'])
  })

  it('uses the global fetch when none is injected', async () => {
    const store = await withEvents(1)
    const { details, fetch } = receiver()
    vi.stubGlobal('fetch', fetch)
    expect(await deliverWebhooks({ store, tenantId: T, url: 'https://hooks.example/nostro', secret: SECRET, now })).toMatchObject({
      delivered: 1,
    })
    expect(details).toEqual(['e1'])
  })
})

describe('retry helpers', () => {
  it('doubles the backoff from 30 seconds up to an hour, with ±20% jitter', () => {
    const at = (failures: number, random: number) => {
      vi.spyOn(Math, 'random').mockReturnValue(random)
      return (calculateNextAttempt(failures, NOW).getTime() - NOW.getTime()) / 1000
    }
    expect(at(0, 0.5)).toBe(30)
    expect(at(1, 0.5)).toBe(60)
    expect(at(3, 0.5)).toBe(240)
    expect(at(20, 0.5)).toBe(3600)
    expect(at(1, 0)).toBeCloseTo(48)
    expect(at(1, 1)).toBeCloseTo(72)
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const start = Date.now()
    expect(calculateNextAttempt(1).getTime()).toBeGreaterThanOrEqual(start + 60_000)
  })

  it('reads Retry-After as seconds or an HTTP date, capped at a day', () => {
    expect(parseWebhookRetryAfter(null, NOW)).toBeNull()
    expect(parseWebhookRetryAfter('', NOW)).toBeNull()
    expect(parseWebhookRetryAfter('0', NOW)).toEqual(NOW)
    expect(parseWebhookRetryAfter('90', NOW)).toEqual(new Date('2026-10-22T12:01:30Z'))
    expect(parseWebhookRetryAfter('1000000', NOW)).toEqual(new Date('2026-10-23T12:00:00Z'))
    expect(parseWebhookRetryAfter('Thu, 22 Oct 2026 12:10:00 GMT', NOW)).toEqual(new Date('2026-10-22T12:10:00Z'))
    expect(parseWebhookRetryAfter('Fri, 30 Oct 2026 12:00:00 GMT', NOW)).toEqual(new Date('2026-10-23T12:00:00Z'))
    expect(parseWebhookRetryAfter('soon', NOW)).toBeNull()
    const start = Date.now()
    expect(parseWebhookRetryAfter('5')!.getTime()).toBeGreaterThanOrEqual(start + 5_000)
  })

  it('classifies failures as temporary, permanent or refusal', () => {
    const status = (s: number) => classifyFailure(new Response(null, { status: s }))
    expect(classifyFailure(new Error('timeout'))).toBe('temporary')
    for (const s of [408, 425, 429, 500, 502, 503]) expect(status(s)).toBe('temporary')
    for (const s of [301, 302, 303, 307, 308, 401, 403, 404, 410]) expect(status(s)).toBe('permanent')
    for (const s of [400, 405, 409, 413, 422, 499]) expect(status(s)).toBe('refusal')
    for (const s of [200, 204, 304]) expect(status(s)).toBe('temporary')
  })

  it('formats a failure reason from a response or an error', () => {
    expect(formatFailureReason(new Error('ECONNRESET'))).toBe('network_error: ECONNRESET')
    expect(formatFailureReason(new Response(null, { status: 503, statusText: 'Service Unavailable' }))).toBe(
      'http_503: Service Unavailable',
    )
  })
})

describe('signature header parsing', () => {
  it('parseSignature keeps one v1 and refuses anything malformed or stale', () => {
    expect(parseSignature(`t=${NOW_S},v1=${HEX}`, NOW_S, 300)).toEqual({ t: NOW_S, v1: HEX })
    expect(parseSignature(` t = ${NOW_S} , v1 = ${HEX} `, NOW_S, 300)).toEqual({ t: NOW_S, v1: HEX })
    for (const header of [`v1=${HEX}`, `t=${NOW_S}`, `t=now,v1=${HEX}`, `t=${NOW_S},v1=${HEX.toUpperCase()}`, `t=${NOW_S},v1=abc`, '']) {
      expect(parseSignature(header, NOW_S, 300)).toBeNull()
    }
    expect(parseSignature(`t=${NOW_S - 301},v1=${HEX}`, NOW_S, 300)).toBeNull()
    expect(parseSignature(`t=${NOW_S + 300},v1=${HEX}`, NOW_S, 300)).toEqual({ t: NOW_S + 300, v1: HEX })
  })

  it('parseSignatures keeps every well-formed v1 and skips parts without a value', () => {
    const other = 'cd'.repeat(32)
    expect(parseSignatures(`t=${NOW_S},junk,v1=${HEX},v1=nothex,v2=${other},v1=${other}`, NOW_S, 300)).toEqual({
      t: NOW_S,
      v1: [HEX, other],
    })
    expect(parseSignatures(`t=${NOW_S},v1=nothex`, NOW_S, 300)).toBeNull()
    expect(parseSignatures(`t=1234567890123,v1=${HEX}`, NOW_S, 300)).toBeNull()
  })

  it('the Node verifier falls back to the real clock without a now option', () => {
    const body = '{"id":"e1"}'
    const t = Math.floor(Date.now() / 1000)
    expect(verifyWebhook({ secret: SECRET, header: signWebhook(SECRET, body, t), body })).toBe(true)
    expect(verifyWebhook({ secret: SECRET, header: signWebhook(SECRET, body, t - 3_600), body })).toBe(false)
  })
})

describe('Web Crypto verifier', () => {
  const body = '{"id":"evt-1"}'
  const OLD = 'o'.repeat(64)

  it('accepts what the Node signer produced and refuses any change', async () => {
    const header = signWebhook(SECRET, body, NOW_S)
    expect(await verifyWebhookWebCrypto({ secret: SECRET, header, body, now })).toBe(true)
    expect(await verifyWebhookWebCrypto({ secret: SECRET, header, body: '{"id":"evt-2"}', now })).toBe(false)
    expect(await verifyWebhookWebCrypto({ secret: OLD, header, body, now })).toBe(false)
    expect(await verifyWebhookWebCrypto({ secret: SECRET, header: header.replace(/v1=../, 'v1=00'), body, now })).toBe(false)
  })

  it('agrees with the Node verifier during a rotation', async () => {
    const both = signWebhook(SECRET, body, NOW_S, OLD)
    const onlyOld = signWebhook(OLD, body, NOW_S)
    expect(await verifyWebhookWebCrypto({ secret: OLD, header: both, body, now })).toBe(true)
    expect(await verifyWebhookWebCrypto({ secret: SECRET, secrets: [OLD], header: onlyOld, body, now })).toBe(true)
    expect(verifyWebhook({ secret: SECRET, secrets: [OLD], header: onlyOld, body, now })).toBe(true)
  })

  it('refuses a missing, malformed or stale header', async () => {
    for (const header of [null, undefined, '', `t=${NOW_S}`, `t=${NOW_S},v1=xyz`]) {
      expect(await verifyWebhookWebCrypto({ secret: SECRET, header, body, now })).toBe(false)
    }
    const stale = signWebhook(SECRET, body, NOW_S - 301)
    expect(await verifyWebhookWebCrypto({ secret: SECRET, header: stale, body, now })).toBe(false)
    expect(await verifyWebhookWebCrypto({ secret: SECRET, header: stale, body, now, toleranceSeconds: 600 })).toBe(true)
  })

  it('uses the real clock by default', async () => {
    const header = signWebhook(SECRET, body, Math.floor(Date.now() / 1000))
    expect(await verifyWebhookWebCrypto({ secret: SECRET, header, body })).toBe(true)
  })

  it('refuses everything where Web Crypto is unavailable', async () => {
    const header = signWebhook(SECRET, body, NOW_S)
    vi.stubGlobal('crypto', undefined)
    expect(await verifyWebhookWebCrypto({ secret: SECRET, header, body, now })).toBe(false)
    vi.stubGlobal('crypto', {})
    expect(await verifyWebhookWebCrypto({ secret: SECRET, header, body, now })).toBe(false)
  })
})
