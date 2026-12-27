/**
 * Query options the other route tests leave out: movement filters (counter
 * asset, counterparty, entity, exact amount), explaining a recorded decision,
 * replaying decisions with options, expectation and exception filters, the
 * options of every report, the aging report's payables, a clean period check,
 * openings, and the export formats with dates and rows.
 */
import { describe, expect, it } from 'vitest'
import { HorizonEffectsSource, HorizonFeesSource, MemoryStore, Money, NATIVE, parseAsset, reconcile, sync } from '@nostro-labs/nostro'
import { FakeHorizon } from 'nostro-testkit'
import { apiKeys, createServer } from '../src/index.js'

const A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const B = 'GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H'
const C = 'GAIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCF6M'
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = `USDC:${ISSUER}`
const CASH = `assets:stellar:testnet:${A}`
const KEY = 'r'.repeat(40)
const headers = { authorization: `Bearer ${KEY}` }

/**
 * acme: account A belongs to entity alpha; B pays A 25 XLM for INV-1 and A
 * pays B 5 XLM, both reconciled. A path payment of 2 XLM arrives having left
 * the sender as USDC. INV-2 (a receivable with no due date) and BILL-1 (a
 * payable, overdue) are open.
 */
async function seeded() {
  const store = new MemoryStore()
  await store.transaction(async (tx) => {
    await tx.insertEntity({ tenantId: 'acme', id: 'alpha', name: 'Alpha' })
    await tx.assignAccountEntity({ tenantId: 'acme', network: 'testnet', account: A, entityId: 'alpha' })
  })
  const h = new FakeHorizon()
  h.payment(10, B, A, '25', { memo: 'INV-1' })
  h.payment(11, A, B, '5', { memo: 'refund' })
  const client = h.client()
  for (const source of [new HorizonEffectsSource({ client, network: 'testnet' }), new HorizonFeesSource({ client, network: 'testnet' })]) {
    await sync({ store, source, tenantId: 'acme', accounts: [A] })
  }
  await store.transaction(async (tx) => {
    await tx.insertMovements([{
      tenantId: 'acme', network: 'testnet', source: 'fixture', externalId: 'path-1',
      account: A, direction: 'credit', kind: 'transfer', amount: Money.parse('2', NATIVE),
      counterAmount: Money.parse('1.5', parseAsset(USDC)), counterparty: C,
      ledger: 12, occurredAt: new Date('2026-10-06T00:00:00Z'),
    }])
    await tx.insertExpectation({ tenantId: 'acme', reference: 'INV-1', account: A, amount: Money.parse('25', NATIVE), dueAt: new Date('2026-09-01T00:00:00Z') })
    await tx.insertExpectation({ tenantId: 'acme', reference: 'INV-2', account: A, amount: Money.parse('40', NATIVE) })
    await tx.insertExpectation({
      tenantId: 'acme', reference: 'BILL-1', account: A, direction: 'debit', amount: Money.parse('7', NATIVE),
      dueAt: new Date('2026-01-15T00:00:00Z'),
    })
  })
  await reconcile({ store, tenantId: 'acme' })
  const app = createServer({ store, authenticate: apiKeys({ [KEY]: 'acme' }) })
  const get = async (url: string, status = 200) => {
    const res = await app.inject({ url, headers })
    expect(res.statusCode, `${url}: ${res.body}`).toBe(status)
    return res.json()
  }
  return { store, app, get }
}

describe('movement filters', () => {
  it('filters by counter asset, counterparty, entity and exact amount', async () => {
    const { get } = await seeded()
    const ids = async (query: string) => ((await get(`/v1/movements?${query}`)).data as { externalId: string; amount: string }[]).map((m) => m.amount)

    expect(await ids(`counterAsset=${USDC}`)).toEqual(['2.0000000'])
    expect(await ids('counterAsset=native')).toEqual([])
    const bad = await get('/v1/movements?counterAsset=nope', 400)
    expect(bad).toMatchObject({ code: 'invalid_request', detail: expect.stringMatching(/^counterAsset must be "native" or CODE:ISSUER/) })

    expect(await ids(`counterparty=${C}`)).toEqual(['2.0000000'])
    expect((await ids(`counterparty=${B}`)).sort()).toEqual(['25.0000000', '5.0000000'])
    expect(await ids('entityId=alpha')).toEqual(['25.0000000', '5.0000000', '0.0000100', '2.0000000'])
    expect(await ids('entityId=beta')).toEqual([])
    expect(await ids('asset=native&amount=25')).toEqual(['25.0000000'])
    expect(await ids('asset=native&amount=25.5')).toEqual([])
  }, 30_000)

  it('explains a recorded decision for a movement it has', async () => {
    const { get } = await seeded()
    const [credit] = (await get(`/v1/movements?counterparty=${B}&direction=credit`)).data as { id: string }[]
    const report = await get(`/v1/movements/${credit!.id}/explain`)
    expect(report).toMatchObject({ movementId: credit!.id, status: 'agree', reason: null })
    expect(report.recorded).toEqual(report.current)
  }, 30_000)
})

describe('GET /v1/decisions/replay with options', () => {
  it('replays with a threshold, a margin, one or several named strategies and a date window', async () => {
    const { get } = await seeded()
    const all = await get('/v1/decisions/replay')
    expect(all.replayed).toBeGreaterThan(0)

    const tuned = await get('/v1/decisions/replay?threshold=0.5&margin=0.1&strategy=memo_text&strategy=muxed_id&from=2020-01-01T00:00:00Z&to=2100-01-01T00:00:00Z&limit=50')
    expect(tuned.replayed).toBe(all.replayed)
    expect(tuned.truncated).toBe(false)

    // With only the muxed-id strategy, the INV-1 payment (matched by its text memo) would go to a person.
    const muxedOnly = await get('/v1/decisions/replay?strategy=muxed_id')
    expect(muxedOnly.wouldGoToPerson).toBeGreaterThan(0)

    const none = await get('/v1/decisions/replay?from=2100-01-01T00:00:00Z')
    expect(none.replayed).toBe(0)
    const one = await get('/v1/decisions/replay?limit=1')
    expect(one.rows).toHaveLength(1)
  }, 30_000)
})

describe('GET /v1/decisions/replay with a wide margin', () => {
  it('replays a lone candidate the margin does not clear as an exception, not a 500', async () => {
    const { get } = await seeded()
    const wide = await get('/v1/decisions/replay?margin=1')
    expect(wide.replayed).toBeGreaterThan(0)
  }, 30_000)
})

describe('expectation and exception reads', () => {
  it('filters expectations by direction and due date', async () => {
    const { get } = await seeded()
    const refs = async (query: string) => ((await get(`/v1/expectations?${query}`)).data as { reference: string }[]).map((e) => e.reference)
    expect(await refs('direction=debit')).toEqual(['BILL-1'])
    expect((await refs('direction=credit')).sort()).toEqual(['INV-1', 'INV-2'])
    expect(await refs('dueFrom=2026-06-01T00:00:00Z')).toEqual(['INV-1'])
    expect(await refs('dueTo=2026-06-01T00:00:00Z')).toEqual(['BILL-1'])
    expect(await refs('dueFrom=2026-01-01T00:00:00Z&dueTo=2026-12-31T00:00:00Z&direction=credit')).toEqual(['INV-1'])
  }, 30_000)

  it('shows an exception with no movement, or with neither movement nor expectation', async () => {
    const { store, get } = await seeded()
    const bill = (await get('/v1/expectations/by-reference?reference=BILL-1')).expectation
    const [onExpectation, onNothing] = await store.transaction(async (tx) => [
      await tx.openException({ tenantId: 'acme', code: 'EXPECTATION_EXPIRED', expectationId: bill.id, detail: 'BILL-1 lapsed' }),
      await tx.openException({ tenantId: 'acme', code: 'SOURCE_GAP_DETECTED', account: A, detail: 'ledgers 5-9 missing' }),
    ])
    const one = await get(`/v1/exceptions/${onExpectation.id}`)
    expect(one.movement).toBeNull()
    expect(one.expectation).toMatchObject({ id: bill.id, reference: 'BILL-1' })
    expect(one.exception).toMatchObject({ code: 'EXPECTATION_EXPIRED', expectationId: bill.id, movementId: null })
    const other = await get(`/v1/exceptions/${onNothing.id}`)
    expect(other).toMatchObject({ movement: null, expectation: null, exception: { code: 'SOURCE_GAP_DETECTED', account: A } })
  }, 30_000)
})

describe('report options', () => {
  it('reports the trial balance by a dimension and as known at an instant', async () => {
    const { get } = await seeded()
    const byProject = await get('/v1/reports/trial-balance?by=project')
    expect(byProject.balanced).toBe(true)
    expect(byProject.lines.length).toBeGreaterThan(0)
    expect(byProject.lines.every((l: { dimension?: string }) => l.dimension === '')).toBe(true)
    const plain = await get('/v1/reports/trial-balance')
    expect(plain.lines.every((l: object) => !('dimension' in l))).toBe(true)
    expect((await get('/v1/reports/trial-balance?knownAt=2000-01-01T00:00:00Z')).lines).toEqual([])
  }, 30_000)

  it('takes to and knownAt on the ledger, knownAt on the balance sheet, and from and knownAt on the income statement', async () => {
    const { get } = await seeded()
    const ledger = await get(`/v1/reports/ledger?account=${CASH}&asset=native&to=2000-01-01T00:00:00Z`)
    expect(ledger).toMatchObject({ openingBalance: '0.0000000', closingBalance: '0.0000000', lines: [] })
    const unknown = await get(`/v1/reports/ledger?account=${CASH}&asset=native&knownAt=2000-01-01T00:00:00Z`)
    expect(unknown.lines).toEqual([])
    const known = await get(`/v1/reports/ledger?account=${CASH}&asset=native&knownAt=2100-01-01T00:00:00Z&entityId=alpha`)
    expect(known.lines.length).toBeGreaterThan(0)

    const bs = await get('/v1/reports/balance-sheet?knownAt=2000-01-01T00:00:00Z')
    expect(bs.balanced).toBe(true)
    expect(bs.sections.flatMap((s: { accounts: unknown[] }) => s.accounts)).toEqual([])
    const bsKnown = await get('/v1/reports/balance-sheet?knownAt=2100-01-01T00:00:00Z')
    expect(bsKnown.sections.flatMap((s: { accounts: unknown[] }) => s.accounts).length).toBeGreaterThan(0)

    // Nothing is effective after 2100, so the fee account nets to zero in that window.
    const income = await get('/v1/reports/income?from=2100-01-01T00:00:00Z')
    expect(income.lines).toEqual([{ account: 'expenses:network-fees', kind: 'expense', asset: 'native', amount: '0.0000000' }])
    const incomeKnown = await get('/v1/reports/income?knownAt=2100-01-01T00:00:00Z')
    expect(incomeKnown.lines).toEqual([{ account: 'expenses:network-fees', kind: 'expense', asset: 'native', amount: '0.0000100' }])
  }, 30_000)

  it('values gains in a reporting asset given as native, CODE:ISSUER or a bare currency code, up to a date', async () => {
    const { get } = await seeded()
    for (const reportingAsset of ['native', USDC, 'USD']) {
      const report = await get(`/v1/reports/gains?asset=native&reportingAsset=${encodeURIComponent(reportingAsset)}&to=2100-01-01T00:00:00Z`)
      expect(report, reportingAsset).toMatchObject({ asset: 'native' })
    }
    const bad = await get('/v1/reports/gains?asset=native&reportingAsset=nope:x', 400)
    expect(bad).toMatchObject({ code: 'invalid_request' })
  }, 30_000)

  it('reports changes as of a date and known before an instant', async () => {
    const { get } = await seeded()
    // Every entry was posted after 2000 and is known by 2100.
    const all = await get('/v1/reports/changes?knownAt=2100-01-01T00:00:00Z&knownAtBefore=2000-01-01T00:00:00Z&asOf=2100-01-01T00:00:00Z')
    const journal = (await get('/v1/journal')).data as { id: string }[]
    expect(all.entries.map((e: { id: string }) => e.id)).toEqual(journal.map((e) => e.id))
    expect(all.knownAtBefore).toBe('2000-01-01T00:00:00.000Z')
    // None was posted after 2099, and none is effective before 2000.
    expect((await get('/v1/reports/changes?knownAt=2100-01-01T00:00:00Z&knownAtBefore=2099-01-01T00:00:00Z')).entries).toEqual([])
    expect((await get('/v1/reports/changes?knownAt=2100-01-01T00:00:00Z&asOf=2000-01-01T00:00:00Z')).entries).toEqual([])
  }, 30_000)

  it('ages payables and receivables with no due date, and refuses buckets that are not integers', async () => {
    const { get } = await seeded()
    const aging = await get('/v1/reports/aging?asOf=2100-01-01T00:00:00Z')
    expect(aging.payables.items).toEqual([
      expect.objectContaining({ reference: 'BILL-1', direction: 'debit', dueAt: '2026-01-15T00:00:00.000Z', remainingAmount: '7.0000000' }),
    ])
    expect(aging.payables.byAsset).toEqual([
      expect.objectContaining({ asset: 'native', totalRemaining: '7.0000000', buckets: expect.arrayContaining([expect.objectContaining({ count: 1, total: '7.0000000' })]) }),
    ])
    expect(aging.receivables.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ reference: 'INV-2', dueAt: null, remainingAmount: '40.0000000' }),
    ]))

    const bad = await get('/v1/reports/aging?buckets=30,soon', 400)
    expect(bad).toMatchObject({ code: 'invalid_request', detail: 'buckets: soon is not an integer' })
  }, 30_000)
})

describe('periods and openings', () => {
  it('answers 200 for a period with nothing blocking its close, and shows a reopen with no through date', async () => {
    const store = new MemoryStore()
    const app = createServer({ store, authenticate: apiKeys({ [KEY]: 'acme' }) })
    const check = await app.inject({ url: '/v1/periods/check?through=2026-01-31T23:59:59Z', headers })
    expect(check.statusCode).toBe(200)
    expect(check.json()).toMatchObject({
      ok: true,
      through: '2026-01-31T23:59:59.000Z',
      pendingMovements: { count: 0, ids: [] },
      openExceptions: { count: 0, ids: [] },
    })

    expect((await app.inject({ method: 'POST', url: '/v1/periods/close', headers, payload: { through: '2026-01-31T23:59:59Z' } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/v1/periods/reopen', headers, payload: { reason: 'late invoice' } })).statusCode).toBe(200)
    const history = (await app.inject({ url: '/v1/periods', headers })).json() as { action: string; through: string | null; reason: string | null }[]
    expect(history.map((h) => `${h.action} ${h.through}`)).toEqual(['close 2026-01-31T23:59:59.000Z', 'reopen null'])
    expect(history[1]!.reason).toBe('late invoice')
  }, 30_000)

  it('lists account openings with their balances, by network and account, a limited number at a time', async () => {
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      await tx.insertAccountOpening({
        tenantId: 'acme', network: 'testnet', account: A, ledger: 100, occurredAt: new Date('2026-01-01T00:00:00Z'),
        balances: [{ amount: Money.parse('12.5', NATIVE), lastModifiedLedger: 90 }, { amount: Money.parse('3', parseAsset(USDC)), lastModifiedLedger: null }],
        note: 'migrated',
      })
      await tx.insertAccountOpening({ tenantId: 'acme', network: 'public', account: B, ledger: 200, balances: [{ amount: Money.parse('1', NATIVE), lastModifiedLedger: null }] })
    })
    const app = createServer({ store, authenticate: apiKeys({ [KEY]: 'acme' }) })
    const list = async (query: string) => (await app.inject({ url: `/v1/openings${query}`, headers })).json().data as { account: string; network: string }[]

    const all = await list('')
    expect(all).toHaveLength(2)
    expect(all[0]).toMatchObject({
      network: 'testnet',
      account: A,
      ledger: 100,
      occurredAt: '2026-01-01T00:00:00.000Z',
      note: 'migrated',
      balances: [
        { asset: 'native', amount: '12.5000000', lastModifiedLedger: 90 },
        { asset: USDC, amount: '3.0000000', lastModifiedLedger: null },
      ],
    })
    expect(await list('?network=public')).toEqual([
      expect.objectContaining({ account: B, note: null, balances: [{ asset: 'native', amount: '1.0000000', lastModifiedLedger: null }] }),
    ])
    expect((await list(`?account=${A}`)).map((o) => o.account)).toEqual([A])
    expect(await list('?limit=1')).toHaveLength(1)
  }, 30_000)
})

describe('exports with dates and rows', () => {
  const post = async (app: Awaited<ReturnType<typeof seeded>>['app'], format: string, payload: object) =>
    app.inject({ method: 'POST', url: `/v1/exports/${format}`, headers, payload })

  it('streams every row of a QuickBooks, Xero and Beancount export inside the dates asked for', async () => {
    const { app, get } = await seeded()
    const accounts = ((await get('/v1/reports/trial-balance')).lines as { account: string }[]).map((l) => l.account)
    const accountMap = Object.fromEntries(accounts.map((a) => [a, a === CASH ? 'Stellar wallet' : `GL ${a}`]))
    const qb = await post(app, 'quickbooks', { accountMap, from: '2020-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', entityId: 'alpha' })
    expect(qb.statusCode).toBe(200)
    expect(qb.headers['content-disposition']).toBe('attachment; filename="quickbooks.csv"')
    const qbRows = qb.body.trim().split(/\r?\n/)
    expect(qbRows.length).toBeGreaterThan(2)
    expect(qb.body).toContain('Stellar wallet')
    const qbEmpty = await post(app, 'quickbooks', { accountMap, to: '2000-01-01T00:00:00Z' })
    expect(qbEmpty.body.trim().split(/\r?\n/)).toHaveLength(1)

    const xero = await post(app, 'xero', { accountMap, from: '2020-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' })
    expect(xero.statusCode).toBe(200)
    expect(xero.body.trim().split(/\r?\n/).length).toBeGreaterThan(2)

    const commodityMap = { native: 'XLM' }
    const bc = await post(app, 'beancount', { commodityMap, from: '2020-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z' })
    expect(bc.statusCode, bc.body).toBe(200)
    expect(bc.headers['content-type']).toMatch(/^text\/plain/)
    expect(bc.headers['content-disposition']).toBe('attachment; filename="journal.beancount"')
    expect(bc.body).toContain('XLM')
  }, 30_000)

  it('answers 422 when a Beancount export has no commodity for an asset it must write', async () => {
    const { app } = await seeded()
    const res = await post(app, 'beancount', { commodityMap: {} })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ code: 'invalid_export', detail: expect.stringContaining('commodity') })
  }, 30_000)

  it('writes an OFX statement for all time when no dates are given, and refuses a missing or invalid currency', async () => {
    const { app } = await seeded()
    const ofx = await post(app, 'ofx', { account: A, currency: 'USD' })
    expect(ofx.statusCode, ofx.body).toBe(200)
    expect(ofx.headers['content-type']).toMatch(/^application\/x-ofx/)
    expect(ofx.body).toContain('<CURDEF>USD')
    expect(ofx.body).toContain('<STMTTRN>')

    for (const payload of [{ account: A }, { account: A, asset: 'native', currency: 'dollars' }]) {
      const res = await post(app, 'ofx', payload)
      expect(res.statusCode, JSON.stringify(payload)).toBe(422)
      expect(res.json()).toMatchObject({ code: 'invalid_export', detail: expect.stringContaining('currencyCode') })
    }
    const badAsset = await post(app, 'ofx', { account: A, asset: 'nope', currency: 'USD' })
    expect(badAsset.statusCode).toBe(400)
  }, 30_000)
})
