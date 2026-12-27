import { describe, expect, it } from 'vitest'
import { MemoryStore, Money, NATIVE } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '../src/index.js'

const KEY = 'rd-'.padEnd(40, '7')
const G1 = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const auth = { authorization: `Bearer ${KEY}` }
const body = { account: G1, asset: 'native', currency: 'USD', from: '2026-09-01T00:00:00Z', to: '2026-11-01T00:00:00Z' }

async function storeWithPublicWallet(): Promise<MemoryStore> {
  const store = new MemoryStore()
  await store.transaction((tx) =>
    tx.insertAccountOpening({
      tenantId: 'acme',
      network: 'public',
      account: G1,
      ledger: 100,
      occurredAt: new Date('2026-09-15T00:00:00Z'),
      balances: [{ amount: Money.parse('123.45', NATIVE), lastModifiedLedger: 100 }],
    }),
  )
  return store
}

describe('POST /v1/exports/ofx', () => {
  it('exports a wallet on any network, and filters by network when asked', async () => {
    const server = createServer({ store: await storeWithPublicWallet(), authenticate: apiKeys({ [KEY]: { tenant: 'acme', scopes: ['read'] } }) })
    const all = await server.inject({ method: 'POST', url: '/v1/exports/ofx', headers: auth, payload: body })
    expect(all.statusCode, all.body).toBe(200)
    expect(all.body).toContain('123.45')
    const pub = await server.inject({ method: 'POST', url: '/v1/exports/ofx', headers: auth, payload: { ...body, network: 'public' } })
    expect(pub.statusCode, pub.body).toBe(200)
    expect(pub.body).toContain('123.45')
    const test = await server.inject({ method: 'POST', url: '/v1/exports/ofx', headers: auth, payload: { ...body, network: 'testnet' } })
    expect(test.body).not.toContain('123.45')
  })

  it('reports a bad input as 422, and a store failure as a 500 that says nothing', async () => {
    const store = await storeWithPublicWallet()
    const server = createServer({ store, authenticate: apiKeys({ [KEY]: { tenant: 'acme', scopes: ['read'] } }) })
    const bad = await server.inject({ method: 'POST', url: '/v1/exports/ofx', headers: auth, payload: { ...body, currency: 'dollars' } })
    expect(bad.statusCode).toBe(422)
    expect(bad.json().code).toBe('invalid_export')

    store.listAccountOpenings = async () => {
      throw new Error('connection to db-internal.example:5432 refused')
    }
    const failed = await server.inject({ method: 'POST', url: '/v1/exports/ofx', headers: auth, payload: body })
    expect(failed.statusCode).toBe(500)
    expect(failed.body).not.toContain('db-internal')
  })
})
