/**
 * Refusals and edge cases the other route tests leave out: unwatching an
 * account that config owns or that still has open expectations, expectation
 * and batch bodies (a text memo, an array body, a conflict, a race on one
 * reference, an amount the store refuses), allocation reversal refusals,
 * pruned event history, schedules without a memo, entity refusals, Fastify's
 * own body limit, the audit trail of an unfinished write, a key's last use,
 * and keys that carry no key id.
 */
import { describe, expect, it } from 'vitest'
import type { Expectation } from '@nostro-labs/nostro'
import { HorizonEffectsSource, MemoryStore, Money, NATIVE, reconcile, sync } from '@nostro-labs/nostro'
import { FakeHorizon } from 'nostro-testkit'
import { SCOPES, apiKeys, createServer, firstOf, storedKeys } from '../src/index.js'
import type { Authenticate } from '../src/index.js'

const A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const B = 'GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H'
const KEY = 'e'.repeat(40)
const OP_KEY = 'p'.repeat(40)
const headers = { authorization: `Bearer ${KEY}` }

function serve(store = new MemoryStore()) {
  const app = createServer({ store, authenticate: apiKeys({ [KEY]: 'acme', [OP_KEY]: { tenant: 'ops', scopes: ['operator'] } }) })
  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, headers, payload: payload as object })
  return { store, app, post }
}

describe('DELETE /v1/accounts/:account refusals', () => {
  it('refuses an account the configuration owns, and one with open expectations unless forced', async () => {
    const { store, app } = serve()
    await store.transaction(async (tx) => {
      await tx.addWatchedAccount({ tenantId: 'acme', account: A, source: 'config', addedAt: new Date() })
      await tx.addWatchedAccount({ tenantId: 'acme', account: B, source: 'api', addedAt: new Date() })
      await tx.insertExpectation({ tenantId: 'acme', reference: 'INV-9', account: B, amount: Money.parse('1', NATIVE) })
    })
    const remove = (account: string, query = '') => app.inject({ method: 'DELETE', url: `/v1/accounts/${account}${query}`, headers })

    const config = await remove(A)
    expect(config.statusCode).toBe(409)
    expect(config.json()).toMatchObject({ code: 'config_managed', detail: expect.stringContaining('service configuration') })

    const open = await remove(B)
    expect(open.statusCode).toBe(409)
    expect(open.json()).toMatchObject({ code: 'has_open_expectations', detail: expect.stringContaining('force=true') })
    expect((await store.listWatchedAccounts('acme')).map((w) => w.account).sort()).toEqual([A, B].sort())

    expect((await remove(B, '?force=true')).statusCode).toBe(204)
    expect((await store.listWatchedAccounts('acme')).map((w) => w.account)).toEqual([A])
    // Its expectations are kept.
    expect(await store.getExpectationByReference('acme', 'INV-9')).not.toBeNull()
  }, 30_000)
})

describe('expectation bodies', () => {
  it('records a text memo that fits, and refuses a body that is an array of numbers', async () => {
    const { post } = serve()
    const created = await post('/v1/expectations', { reference: 'INV-T', account: A, amount: '5', memo: { type: 'text', value: 'pay INV-T' } })
    expect(created.statusCode).toBe(201)
    expect(created.json().memo).toEqual({ type: 'text', value: 'pay INV-T' })

    const array = await post('/v1/expectations', [1])
    expect(array.statusCode).toBe(400)
    expect(array.json()).toMatchObject({ code: 'invalid_request', detail: expect.stringContaining('body[0] must be a string') })
  }, 30_000)

  it('amends an expectation to a hash memo', async () => {
    const { post } = serve()
    const id = (await post('/v1/expectations', { reference: 'INV-H', account: A, amount: '5' })).json().id as string
    const hash = 'ab'.repeat(32)
    const amended = await post(`/v1/expectations/${id}/amend`, { reason: 'new memo', memo: { type: 'hash', value: hash } })
    expect(amended.statusCode).toBe(200)
    expect(amended.json().memo).toEqual({ type: 'hash', value: hash })
  }, 30_000)
})

/** A store whose reference lookups miss the next `n` times, as if another writer created the row in between. */
class RacingStore extends MemoryStore {
  misses = 0
  override async getExpectationByReference(tenantId: string, reference: string): Promise<Expectation | null> {
    if (this.misses > 0) {
      this.misses--
      return null
    }
    return super.getExpectationByReference(tenantId, reference)
  }
}

describe('POST /v1/expectations/batch edge cases', () => {
  const item = (reference: string, amount = '5') => ({ reference, account: A, amount })

  it('reports a reference already recorded with other details as a conflict, and the same details as unchanged', async () => {
    const { post } = serve()
    expect((await post('/v1/expectations', item('INV-1'))).statusCode).toBe(201)
    const res = await post('/v1/expectations/batch', [item('INV-1'), item('INV-1', '6'), item('INV-2')])
    expect(res.statusCode).toBe(207)
    const [same, different, created] = res.json().data
    expect(same).toMatchObject({ index: 0, status: 'unchanged', expectation: { reference: 'INV-1', amount: '5.0000000' } })
    expect(different).toMatchObject({
      index: 1,
      status: 'conflict',
      problem: { status: 409, code: 'expectation_conflict' },
      expected: { reference: 'INV-1', amount: '5.0000000' },
      received: item('INV-1', '6'),
    })
    expect(created).toMatchObject({ index: 2, status: 'created' })
  }, 30_000)

  it('reports an amount the store refuses as invalid, and carries on', async () => {
    const { post } = serve()
    const res = await post('/v1/expectations/batch', [item('ZERO', '0'), item('OK')])
    expect(res.statusCode).toBe(207)
    const [zero, ok] = res.json().data
    expect(zero).toMatchObject({ index: 0, reference: 'ZERO', status: 'invalid', problem: { status: 422, code: 'invalid_expectation' } })
    expect(ok).toMatchObject({ index: 1, status: 'created' })
  }, 30_000)

  it('when another writer records the reference between the lookup and the insert, reports it as unchanged', async () => {
    const store = new RacingStore()
    const { post } = serve(store)
    expect((await post('/v1/expectations', item('RACE'))).statusCode).toBe(201)
    store.misses = 1
    const res = await post('/v1/expectations/batch', [item('RACE')])
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toEqual([expect.objectContaining({ index: 0, reference: 'RACE', status: 'unchanged' })])
  }, 30_000)

  it('when the raced row cannot be read back, reports an error for that item and attempts no more', async () => {
    const store = new RacingStore()
    const { post } = serve(store)
    expect((await post('/v1/expectations', item('RACE'))).statusCode).toBe(201)
    store.misses = 2
    const res = await post('/v1/expectations/batch', [item('RACE'), item('LATER')])
    expect(res.statusCode).toBe(207)
    expect(res.json().data).toEqual([
      expect.objectContaining({ index: 0, status: 'error', problem: expect.objectContaining({ status: 500, code: 'internal' }) }),
      { index: 1, reference: 'LATER', status: 'not_attempted' },
    ])
    expect(await store.getExpectationByReference('acme', 'LATER')).toBeNull()
  }, 30_000)
})

describe('POST /v1/allocations/:id/reverse refusals', () => {
  it('answers 404 for an unknown allocation, 422 for a blank reason and 409 for a second reversal', async () => {
    const store = new MemoryStore()
    const h = new FakeHorizon()
    h.payment(10, B, A, '25', { memo: 'INV-1042' })
    await sync({ store, source: new HorizonEffectsSource({ client: h.client(), network: 'testnet' }), tenantId: 'acme', accounts: [A] })
    await store.transaction((tx) => tx.insertExpectation({ tenantId: 'acme', reference: 'INV-1042', account: A, amount: Money.parse('25', NATIVE) }))
    await reconcile({ store, tenantId: 'acme' })
    const { app, post } = serve(store)
    const [allocation] = (await app.inject({ url: '/v1/expectations/by-reference?reference=INV-1042', headers })).json().allocations as { id: string }[]

    const unknown = await post('/v1/allocations/no-such-allocation/reverse', { reason: 'wrong invoice' })
    expect(unknown.statusCode).toBe(404)
    expect(unknown.json()).toMatchObject({ code: 'not_found', detail: 'Allocation not found.' })

    const blank = await post(`/v1/allocations/${allocation!.id}/reverse`, { reason: '   ' })
    expect(blank.statusCode).toBe(422)
    expect(blank.json()).toMatchObject({ code: 'invalid_expectation', detail: expect.stringContaining('reason') })

    expect((await post(`/v1/allocations/${allocation!.id}/reverse`, { reason: 'wrong invoice' })).statusCode).toBe(200)
    const twice = await post(`/v1/allocations/${allocation!.id}/reverse`, { reason: 'again' })
    expect(twice.statusCode).toBe(409)
    expect(twice.json()).toMatchObject({ code: 'expectation_conflict', detail: expect.stringContaining('no longer reversible') })
  }, 30_000)
})

describe('GET /v1/events after pruning', () => {
  it('answers 410 for a position inside pruned history, with or without a type filter', async () => {
    const { store, app, post } = serve()
    expect((await post('/v1/expectations', { reference: 'INV-P', account: A, amount: '1' })).statusCode).toBe(201)
    await store.transaction((tx) => tx.pruneEventsBefore('acme', new Date(Date.now() + 60_000)))
    for (const url of ['/v1/events?after=0', '/v1/events?after=0&type=expectation.created']) {
      const res = await app.inject({ url, headers })
      expect(res.statusCode, url).toBe(410)
      expect(res.json()).toMatchObject({ code: 'event_history_pruned', detail: expect.stringMatching(/^Event history through sequence \d+ was pruned/) })
    }
    // Without a position, the log is read from what is left.
    expect((await app.inject({ url: '/v1/events', headers })).statusCode).toBe(200)
  }, 30_000)
})

describe('POST /v1/schedules', () => {
  it('creates a schedule with no memo, with payers, a direction and an end date', async () => {
    const { post } = serve()
    const res = await post('/v1/schedules', {
      referencePattern: 'RENT-{period}',
      account: A,
      amount: '100',
      direction: 'debit',
      payers: [B],
      cadence: { kind: 'weekly', day: 1 },
      startAt: '2026-01-05T00:00:00Z',
      endAt: '2026-12-28T00:00:00Z',
    })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({
      referencePattern: 'RENT-{period}',
      direction: 'debit',
      dueAfterDays: 0,
      expiresAfterDays: null,
      memo: null,
      payers: [B],
      amount: '100.0000000',
    })
  }, 30_000)

  it('takes dueAfterDays and expiresAfterDays as JSON integers, as the schema and OpenAPI describe them', async () => {
    const { app, post } = serve()
    const base = { referencePattern: 'D-{period}', account: A, amount: '1', cadence: { kind: 'daily' }, startAt: '2026-01-01T00:00:00Z' }
    const res = await post('/v1/schedules', { ...base, dueAfterDays: 3, expiresAfterDays: 14 })
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json()).toMatchObject({ dueAfterDays: 3, expiresAfterDays: 14 })
    expect((await app.inject({ url: `/v1/schedules/${res.json().id}`, headers })).json()).toMatchObject({ dueAfterDays: 3, expiresAfterDays: 14 })
    for (const [over, detail] of [
      [{ dueAfterDays: 1.5 }, /dueAfterDays must be integer/],
      [{ dueAfterDays: -1 }, /dueAfterDays must be >= 0/],
      [{ expiresAfterDays: 3650001 }, /expiresAfterDays must be <= 3650000/],
      [{ dueAfterDays: true }, /^body\.dueAfterDays must be a whole number of days\.$/],
      [{ expiresAfterDays: null }, /^body\.expiresAfterDays must be a whole number of days\.$/],
    ] as const) {
      const refused = await post('/v1/schedules', { ...base, referencePattern: `D${JSON.stringify(over).length}-{period}`, ...over })
      expect(refused.statusCode, JSON.stringify(over)).toBe(400)
      expect(refused.json().detail, JSON.stringify(over)).toMatch(detail)
    }
    // Every other number is still refused: an amount is never a JSON number.
    const amount = await post('/v1/schedules', { ...base, referencePattern: 'E-{period}', amount: 1 })
    expect(amount.statusCode).toBe(400)
    expect(amount.json().detail).toBe('body.amount must be a string: amounts and ids are sent as strings.')
  }, 30_000)

  it('lower-cases a return memo, and refuses an asset or amount it cannot keep exactly', async () => {
    const { post } = serve()
    const base = { referencePattern: 'R-{period}', account: A, amount: '1', cadence: { kind: 'daily' }, startAt: '2026-01-01T00:00:00Z' }
    const ret = await post('/v1/schedules', { ...base, memo: { type: 'return', value: 'AB'.repeat(32) } })
    expect(ret.statusCode).toBe(201)
    expect(ret.json().memo).toEqual({ type: 'return', value: 'ab'.repeat(32) })
    for (const [payload, detail] of [
      [{ ...base, referencePattern: 'R2-{period}', asset: 'nope' }, /^asset must be "native"/],
      [{ ...base, referencePattern: 'R3-{period}', amount: '1.123456789' }, /^amount: /],
    ] as const) {
      const res = await post('/v1/schedules', payload)
      expect(res.statusCode).toBe(422)
      expect(res.json()).toMatchObject({ code: 'invalid_expectation', detail: expect.stringMatching(detail) })
    }
  }, 30_000)
})

describe('entities', () => {
  it('refuses an id or name the store cannot keep, assigns to testnet by default, and 404s an unknown entity', async () => {
    const { app, post } = serve()
    for (const payload of [{ id: 'x'.repeat(101), name: 'Too long' }, { id: 'blank', name: '   ' }]) {
      const res = await post('/v1/entities', payload)
      expect(res.statusCode, JSON.stringify(payload)).toBe(400)
      expect(res.json()).toMatchObject({ code: 'invalid_request' })
    }
    expect((await app.inject({ url: '/v1/entities', headers })).json()).toEqual({ data: [] })

    expect((await post('/v1/entities', { id: 'alpha', name: 'Alpha' })).statusCode).toBe(201)
    const assigned = await post('/v1/entities/alpha/accounts', { account: A })
    expect(assigned.statusCode).toBe(201)
    expect(assigned.json()).toMatchObject({ network: 'testnet', account: A, entityId: 'alpha' })

    const unknown = await post('/v1/entities/nobody/accounts', { account: B })
    expect(unknown.statusCode).toBe(404)
    expect(unknown.json()).toMatchObject({ code: 'not_found', detail: 'No entity nobody.' })
  }, 30_000)
})

describe('body limits on a route the audit log does not read', () => {
  it("answers Fastify's own 413 as body_too_large", async () => {
    const { app } = serve()
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/limits',
      headers: { ...headers, 'content-type': 'application/json' },
      payload: JSON.stringify({ account: A, asset: 'native', maxAmount: '1', pad: 'x'.repeat(70 * 1024) }),
    })
    expect(res.statusCode).toBe(413)
    expect(res.json()).toMatchObject({ status: 413, code: 'body_too_large' })
  }, 30_000)
})

describe('audit and key bookkeeping', () => {
  it('shows a write that never finished with no finish time or status', async () => {
    const { store, app } = serve()
    const startedAt = new Date('2026-11-01T12:00:00Z')
    await store.transaction((tx) =>
      tx.insertApiWrite({
        requestId: 'req-1', phase: 'started', tenantId: 'acme', occurredAt: startedAt, keyId: 'k1', keyLabel: 'ci',
        method: 'POST', operationId: 'createExpectation', subjectId: null, bodySha256: null, statusCode: null, problemCode: null,
      }),
    )
    const res = await app.inject({ url: '/v1/audit', headers })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toEqual([
      expect.objectContaining({ requestId: 'req-1', startedAt: '2026-11-01T12:00:00.000Z', finishedAt: null, statusCode: null, keyLabel: 'ci' }),
    ])
  }, 30_000)

  it("lists a stored key's last use once it has been written", async () => {
    const store = new MemoryStore()
    const keys = storedKeys(store)
    const app = createServer({ store, authenticate: firstOf(apiKeys({ [OP_KEY]: { tenant: 'ops', scopes: ['operator'] } }), keys.authenticate) })
    const op = { authorization: `Bearer ${OP_KEY}` }
    const created = await app.inject({ method: 'POST', url: '/v1/operator/keys', headers: op, payload: { tenant: 'acme', label: 'ci', scopes: ['read'] } })
    expect(created.statusCode).toBe(201)
    const listed = async () => (await app.inject({ url: '/v1/operator/keys?tenant=acme', headers: op })).json().data as { lastUsedAt: string | null }[]
    expect((await listed())[0]!.lastUsedAt).toBeNull()

    expect((await app.inject({ url: '/v1/movements', headers: { authorization: `Bearer ${created.json().key}` } })).statusCode).toBe(200)
    await keys.flush()
    expect(Date.parse((await listed())[0]!.lastUsedAt!)).not.toBeNaN()
  }, 30_000)
})

describe('principals without a key id', () => {
  const bare: Authenticate = (token) => (token === KEY ? { tenantId: 'acme', scopes: new Set(SCOPES) } : null)

  it('share one rate-limit bucket per tenant, and the limiter runs on the real clock by default', async () => {
    const app = createServer({ store: new MemoryStore(), authenticate: bare, rateLimit: { perMinute: 1 } })
    expect((await app.inject({ url: '/v1/movements', headers })).statusCode).toBe(200)
    const limited = await app.inject({ url: '/v1/expectations', headers })
    expect(limited.statusCode).toBe(429)
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1)
    expect(limited.json()).toMatchObject({ code: 'too_many_requests' })
  }, 30_000)

  it("are recorded in the audit log as key 'unknown'", async () => {
    const app = createServer({ store: new MemoryStore(), authenticate: bare })
    const res = await app.inject({ method: 'POST', url: '/v1/expectations', headers, payload: { reference: 'INV-U', account: A, amount: '1' } })
    expect(res.statusCode).toBe(201)
    const audit = (await app.inject({ url: '/v1/audit', headers })).json().data
    expect(audit).toEqual([expect.objectContaining({ keyId: 'unknown', keyLabel: null, operationId: 'createExpectation', statusCode: 201, subjectId: res.json().id })])
  }, 30_000)
})

describe('routes with no declared scope', () => {
  it('refuses a HEAD request, which no scope names, rather than opening it', async () => {
    const { app } = serve()
    const res = await app.inject({ method: 'HEAD', url: '/v1/movements', headers })
    expect(res.statusCode).toBe(403)
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/)
    expect((await app.inject({ method: 'GET', url: '/v1/movements', headers })).statusCode).toBe(200)
  }, 30_000)
})
