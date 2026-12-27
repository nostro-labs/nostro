/**
 * The record CSV exports take the filters of the matching JSON lists and
 * apply them the same way: a filtered CSV holds exactly the rows the list
 * returns for the same query.
 */
import { describe, expect, it } from 'vitest'
import { HorizonEffectsSource, MemoryStore, Money, NATIVE, reconcile, sync } from '@nostro-labs/nostro'
import { FakeHorizon } from 'nostro-testkit'
import { apiKeys, createServer } from '../src/index.js'

const A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const B = 'GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H'
const KEY = 'c'.repeat(64)
const headers = { authorization: `Bearer ${KEY}` }

/**
 * A is paid 25 for INV-1 and 7 with no memo, and pays B 5; B is paid 3 for
 * INV-2. The first exception reconcile opens is dismissed.
 */
async function books() {
  const store = new MemoryStore()
  const h = new FakeHorizon()
  h.payment(10, B, A, '25', { memo: 'INV-1' })
  h.payment(11, A, B, '5', { memo: 'refund' })
  h.payment(12, B, A, '7')
  h.payment(13, A, B, '3', { memo: 'INV-2' })
  await sync({ store, source: new HorizonEffectsSource({ client: h.client(), network: 'testnet' }), tenantId: 'acme', accounts: [A, B] })
  await store.transaction(async (tx) => {
    await tx.insertExpectation({ tenantId: 'acme', reference: 'INV-1', account: A, amount: Money.parse('25', NATIVE) })
    await tx.insertExpectation({ tenantId: 'acme', reference: 'INV-2', account: B, amount: Money.parse('3', NATIVE) })
    await tx.insertExpectation({ tenantId: 'acme', reference: 'PO-9', account: A, amount: Money.parse('40', NATIVE), direction: 'debit' })
  })
  await reconcile({ store, tenantId: 'acme' })
  const [first] = await store.listExceptions({ tenantId: 'acme' })
  await store.transaction((tx) => tx.resolveException('acme', first!.id, { status: 'dismissed', note: 'seen' }))
  return createServer({ store, authenticate: apiKeys({ [KEY]: 'acme' }) })
}

/** The `id` column of each row of a CSV. */
function csvIds(body: string): string[] {
  const [header, ...rows] = body.split('\r\n').filter((line) => line !== '')
  const at = header!.split(',').indexOf('id')
  return rows.map((row) => row.split(',')[at]!)
}

describe('record CSV exports apply the list filters', () => {
  it('returns the rows the JSON list returns, for every filter both take', async () => {
    const app = await books()
    const get = async (url: string) => {
      const res = await app.inject({ url, headers })
      expect(res.statusCode, `${url}: ${res.body}`).toBe(200)
      return res
    }
    const cases: [list: string, query: string][] = [
      ['movements', `account=${A}`],
      ['movements', 'direction=debit'],
      ['movements', `counterparty=${B}&direction=credit`],
      ['movements', 'asset=native&minAmount=6'],
      ['movements', 'fromLedger=11&toLedger=13'],
      ['movements', 'disposition=allocated'],
      ['expectations', 'status=open'],
      ['expectations', 'referencePrefix=INV'],
      ['expectations', `account=${B}`],
      ['expectations', 'direction=debit'],
      ['expectations', 'asset=native&maxAmount=25'],
      ['exceptions', 'status=open'],
    ]
    const [exception] = (await get('/v1/exceptions?status=open')).json().data as { movementId: string }[]
    cases.push(['exceptions', `movementId=${exception!.movementId}`], ['exceptions', 'status=dismissed&code=UNEXPECTED_DEBIT'])
    for (const [list, query] of cases) {
      const json = (await get(`/v1/${list}?${query}`)).json().data as { id: string }[]
      const all = csvIds((await get(`/v1/${list}.csv`)).body)
      const filtered = csvIds((await get(`/v1/${list}.csv?${query}`)).body)
      expect(filtered, `${list}?${query}`).toEqual(json.map((row) => row.id))
      // The filter must actually narrow something, or the case proves nothing.
      expect(filtered.length, `${list}?${query}`).toBeLessThan(all.length)
    }
  }, 30_000)

  it('exports only the allocations of one movement or one expectation', async () => {
    const app = await books()
    const all = (await app.inject({ url: '/v1/allocations.csv', headers })).body
    const [header, ...rows] = all.split('\r\n').filter((line) => line !== '')
    expect(rows).toHaveLength(2)
    const columns = header!.split(',')
    const [first, second] = rows.map((row) => Object.fromEntries(row.split(',').map((cell, i) => [columns[i]!, cell])))
    for (const [query, want] of [
      [`movementId=${first!.movement_id}`, [first!.id]],
      [`expectationId=${second!.expectation_id}`, [second!.id]],
      [`movementId=${first!.movement_id}&expectationId=${second!.expectation_id}`, []],
    ] as const) {
      const res = await app.inject({ url: `/v1/allocations.csv?${query}`, headers })
      expect(res.statusCode).toBe(200)
      expect(csvIds(res.body), query).toEqual(want)
    }
  }, 30_000)
})
