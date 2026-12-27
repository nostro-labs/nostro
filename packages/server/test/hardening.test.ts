/** Limits that keep one key from affecting other tenants or the process. */
import { describe, expect, it } from 'vitest'
import { MemoryStore } from '@nostro-labs/nostro'
import { HttpProblem, RateLimiter, apiKeys, createServer } from '../src/index.js'

const TENANT_KEY = 'tenant-'.padEnd(40, 'k')
const ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'

function server() {
  const store = new MemoryStore()
  const app = createServer({
    store,
    authenticate: apiKeys({ [TENANT_KEY]: { tenant: 'acme', scopes: ['read', 'accounts', 'expectations', 'audit', 'events'] } }),
  })
  return { app, store }
}

const auth = { authorization: `Bearer ${TENANT_KEY}` }

describe('request hardening', () => {
  it('refuses an oversized body before buffering it for the audit log', async () => {
    const { app } = server()
    const big = JSON.stringify({ account: ACCOUNT, pad: 'x'.repeat(200 * 1024) })
    const res = await app.inject({ method: 'POST', url: '/v1/accounts', headers: { ...auth, 'content-type': 'application/json' }, payload: big })
    expect(res.statusCode).toBe(413)
    expect(res.json()).toMatchObject({ code: 'body_too_large' })
  })

  it('refuses an oversized chunked body that declares no length', async () => {
    const { app } = server()
    const { Readable } = await import('node:stream')
    const chunks = Array.from({ length: 100 }, () => Buffer.alloc(4096, 0x20))
    const res = await app.inject({
      method: 'POST',
      url: '/v1/accounts',
      headers: { ...auth, 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      payload: Readable.from(chunks),
    })
    expect(res.statusCode).toBe(413)
  })

  it('needs the operator scope to register a token, which every tenant shares', async () => {
    const { app } = server()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/tokens',
      headers: auth,
      payload: { network: 'public', asset: `contract:C${'A'.repeat(55)}`, decimals: 0 },
    })
    expect(res.statusCode).toBe(403)
  })

  it('bounds a schedule reference pattern so generated references stay valid', async () => {
    const { app } = server()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/schedules',
      headers: auth,
      payload: {
        referencePattern: `INV-{period}-${'x'.repeat(300)}`,
        account: ACCOUNT,
        amount: '10',
        cadence: { kind: 'monthly', day: 1 },
        startAt: '2026-01-01T00:00:00Z',
      },
    })
    expect(res.statusCode).toBe(400)
    expect(res.body).toContain('referencePattern')
  })
})

describe('schedule and expectation input checks', () => {
  const schedule = (over: Record<string, unknown>) => ({
    referencePattern: 'RENT-{period}',
    account: ACCOUNT,
    amount: '10',
    cadence: { kind: 'monthly', day: 1 },
    startAt: '2026-01-01T00:00:00Z',
    ...over,
  })
  const post = (url: string, payload: unknown) => server().app.inject({ method: 'POST', url, headers: auth, payload: payload as object })

  it.each([
    ['an unknown asset', { asset: 'NOT AN ASSET' }, 'asset must be'],
    ['too many decimals', { amount: '1.123456789' }, 'amount:'],
    ['a text memo over 28 bytes', { memo: { type: 'text', value: 'x'.repeat(29) } }, '28 bytes'],
    ['a hash memo that is not hex', { memo: { type: 'hash', value: 'zz' } }, '64 hex'],
    ['a return memo that is not hex', { memo: { type: 'return', value: 'zz' } }, '64 hex'],
  ])('refuses a schedule with %s', async (_label, over, message) => {
    const res = await post('/v1/schedules', schedule(over))
    expect([400, 422]).toContain(res.statusCode)
    expect(res.body).toContain(message)
  })

  it.each(['abc', '1.5', '-1', '', ' ', '0x10', '1e5', 'native'])('refuses a schedule whose id memo is %j, which is not a whole number', async (value) => {
    const res = await post('/v1/schedules', schedule({ memo: { type: 'id', value } }))
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ code: 'invalid_expectation', detail: 'memo.value must be a whole number for an id memo.' })
  })

  it('accepts a schedule with each memo type and cadence', async () => {
    const { app } = server()
    const hash = 'AB'.repeat(32)
    for (const [memo, cadence] of [
      [{ type: 'text', value: 'rent' }, { kind: 'daily' }],
      [{ type: 'id', value: '42' }, { kind: 'weekly', day: 1 }],
      [{ type: 'hash', value: hash }, { kind: 'monthly', day: 1 }],
      [{ type: 'return', value: hash }, { kind: 'monthly', day: 2 }],
    ] as const) {
      const res = await app.inject({ method: 'POST', url: '/v1/schedules', headers: auth, payload: schedule({ memo, cadence, referencePattern: `R-${memo.type}-{period}` }) })
      expect(res.statusCode).toBe(201)
      if (memo.type === 'hash' || memo.type === 'return') expect(res.json().memo.value).toBe(hash.toLowerCase())
    }
  })

  const expectation = (over: Record<string, unknown>) => ({ reference: 'INV-1', account: ACCOUNT, amount: '10', ...over })

  it.each([
    ['an unknown asset', { asset: 'NOT AN ASSET' }, 'asset must be'],
    ['an unregistered contract token', { asset: `contract:C${'A'.repeat(55)}` }, ''],
    ['too many decimals', { amount: '1.123456789' }, 'amount:'],
    ['a text memo over 28 bytes', { memo: { type: 'text', value: 'x'.repeat(29) } }, '28 bytes'],
    ['an id memo that is not a number', { memo: { type: 'id', value: 'abc' } }, ''],
    ['an uppercase hash memo', { memo: { type: 'hash', value: 'AB'.repeat(32) } }, ''],
  ])('refuses an expectation with %s', async (_label, over, message) => {
    const res = await post('/v1/expectations', expectation(over))
    expect([400, 422]).toContain(res.statusCode)
    expect(res.body).toContain(message)
  })
})

describe('account checksums and audited writes', () => {
  const BAD = `G${'A'.repeat(55)}`

  it('names a payer whose checksum is wrong, and a wrong account in a batch', async () => {
    const { app } = server()
    const payer = await app.inject({ method: 'POST', url: '/v1/expectations', headers: auth, payload: { reference: 'INV-2', account: ACCOUNT, amount: '1', payers: [ACCOUNT, BAD] } })
    expect(payer.statusCode).toBe(422)
    expect(payer.json().detail).toContain('payers[1]')
    const batch = await app.inject({ method: 'POST', url: '/v1/expectations/batch', headers: auth, payload: [{ reference: 'INV-3', account: BAD, amount: '1' }] })
    expect(batch.statusCode).toBe(422)
    expect(batch.json().detail).toContain('[0].account')
  })

  it('records a DELETE in the audit log with its account as the subject', async () => {
    const { app } = server()
    expect((await app.inject({ method: 'POST', url: '/v1/accounts', headers: auth, payload: { account: ACCOUNT } })).statusCode).toBeLessThan(300)
    const removed = await app.inject({ method: 'DELETE', url: `/v1/accounts/${ACCOUNT}`, headers: auth })
    expect(removed.statusCode).toBeLessThan(300)
    const audit = await app.inject({ method: 'GET', url: '/v1/audit', headers: auth })
    const rows = audit.json().data as { method: string; subjectId: string | null }[]
    expect(rows.find((r) => r.method === 'DELETE')?.subjectId).toBe(ACCOUNT)
  })
})

describe('small guards', () => {
  it('checks each entry of an array field in a batch item', async () => {
    const { app } = server()
    const tooMany = await app.inject({ method: 'POST', url: '/v1/expectations/batch', headers: auth, payload: [{ reference: 'INV-4', account: ACCOUNT, amount: '1', payers: Array(101).fill(ACCOUNT) }] })
    expect(tooMany.statusCode).toBe(207)
    expect(tooMany.body).toContain('too many entries')
    const notStrings = await app.inject({ method: 'POST', url: '/v1/expectations/batch', headers: auth, payload: [{ reference: 'INV-5', account: ACCOUNT, amount: '1', payers: [7] }] })
    expect(notStrings.statusCode).toBe(207)
    expect(notStrings.body).toContain('payers[0]')
  })

  it('refuses a negative or fractional rate limit', () => {
    expect(() => new RateLimiter({ perMinute: -1 })).toThrow(/whole number/)
    expect(() => new RateLimiter({ perMinute: 1.5 })).toThrow(/whole number/)
  })

  it('titles a problem with an unlisted status generically', () => {
    expect(new HttpProblem(418 as never, 'internal', 'x').toJSON()).toMatchObject({ title: 'Error', status: 418 })
  })
})

describe('event type filter', () => {
  it('filters the event log by type, and refuses an unknown type', async () => {
    const { app } = server()
    await app.inject({ method: 'POST', url: '/v1/expectations', headers: auth, payload: { reference: 'INV-9', account: ACCOUNT, amount: '1' } })
    const filtered = await app.inject({ method: 'GET', url: '/v1/events?type=expectation.created', headers: auth })
    expect(filtered.statusCode).toBe(200)
    expect((filtered.json().data as { type: string }[]).map((e) => e.type)).toEqual(['expectation.created'])
    const none = await app.inject({ method: 'GET', url: '/v1/events?type=exception.opened', headers: auth })
    expect(none.json().data).toEqual([])
    const unknown = await app.inject({ method: 'GET', url: '/v1/events?type=nope', headers: auth })
    expect(unknown.statusCode).toBe(400)
  })
})
