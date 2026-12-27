/**
 * Token registration (POST/GET /v1/tokens) and wallet balance limits
 * (GET/PUT/POST/DELETE /v1/limits, issue #181).
 */
import { describe, expect, it } from 'vitest'
import { MemoryStore, NATIVE, contractIdOf, parseAsset, passphraseOf } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '../src/index.js'

const A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const B = 'GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H'
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = `USDC:${ISSUER}`
const CONTRACT = `C${'A'.repeat(55)}`
const OP_KEY = 'op'.padEnd(40, '1')
const ACME_KEY = 'ac'.padEnd(40, '2')
const OTHER_KEY = 'ot'.padEnd(40, '3')
const READ_ONLY_KEY = 'rd'.padEnd(40, '4')
const bearer = (key: string) => ({ authorization: `Bearer ${key}` })

function setup() {
  const store = new MemoryStore()
  const app = createServer({
    store,
    authenticate: apiKeys({
      [OP_KEY]: { tenant: 'ops', scopes: ['operator'] },
      [ACME_KEY]: 'acme',
      [OTHER_KEY]: 'other',
      [READ_ONLY_KEY]: { tenant: 'acme', scopes: ['read'] },
    }),
  })
  return { store, app }
}

describe('POST /v1/tokens', () => {
  it('registers a classic asset on a known network together with its derived contract', async () => {
    const { app } = setup()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/tokens',
      headers: bearer(OP_KEY),
      payload: { network: 'testnet', asset: USDC, decimals: 7, symbol: 'USDC', name: 'USD Coin' },
    })
    expect(res.statusCode).toBe(201)
    const sac = contractIdOf(parseAsset(USDC), passphraseOf('testnet')!)
    expect(res.json()).toMatchObject({
      network: 'testnet',
      asset: USDC,
      canonicalAsset: null,
      contractId: sac,
      decimals: 7,
      symbol: 'USDC',
      name: 'USD Coin',
    })

    const listed = await app.inject({ url: '/v1/tokens', headers: bearer(ACME_KEY) })
    expect(listed.statusCode).toBe(200)
    const rows = listed.json().data as { asset: string; canonicalAsset: string | null; contractId: string | null; symbol: string | null }[]
    expect(rows).toHaveLength(2)
    // The contract the classic asset wraps is registered as the same token.
    expect(rows.find((t) => t.asset === `contract:${sac}`)).toMatchObject({ canonicalAsset: USDC, contractId: sac, symbol: 'USDC' })
  }, 30_000)

  it('derives no contract for a network it has no passphrase for, for native, or for a contract asset', async () => {
    const { app } = setup()
    const post = (payload: object) => app.inject({ method: 'POST', url: '/v1/tokens', headers: bearer(OP_KEY), payload })

    const unknownNetwork = await post({ network: 'futurenet', asset: USDC, decimals: 7 })
    expect(unknownNetwork.statusCode).toBe(201)
    expect(unknownNetwork.json()).toMatchObject({ network: 'futurenet', contractId: null, symbol: null, name: null })

    const native = await post({ network: 'public', asset: 'native', decimals: 7 })
    expect(native.statusCode).toBe(201)
    expect(native.json()).toMatchObject({ asset: NATIVE, contractId: null })

    const contract = await post({ network: 'public', asset: `contract:${CONTRACT}`, decimals: 6, canonicalAsset: USDC, contractId: CONTRACT })
    expect(contract.statusCode).toBe(201)
    expect(contract.json()).toMatchObject({ asset: `contract:${CONTRACT}`, canonicalAsset: USDC, contractId: CONTRACT, decimals: 6 })

    const all = (await app.inject({ url: '/v1/tokens', headers: bearer(ACME_KEY) })).json().data as { network: string }[]
    expect(all).toHaveLength(3)
    const filtered = await app.inject({ url: '/v1/tokens?network=public&limit=1', headers: bearer(ACME_KEY) })
    expect(filtered.json().data).toHaveLength(1)
    expect(filtered.json().data[0].network).toBe('public')
  }, 30_000)

  it('refuses an asset, canonical asset or symbol it cannot store, with 422', async () => {
    const { app, store } = setup()
    const post = (payload: object) => app.inject({ method: 'POST', url: '/v1/tokens', headers: bearer(OP_KEY), payload })
    for (const payload of [
      { network: 'testnet', asset: 'nope', decimals: 7 },
      { network: 'testnet', asset: USDC, decimals: 7, canonicalAsset: 'nope' },
      { network: 'testnet', asset: USDC, decimals: 7, symbol: '   ' },
    ]) {
      const res = await post(payload)
      expect(res.statusCode, JSON.stringify(payload)).toBe(422)
      expect(res.json()).toMatchObject({ status: 422, code: 'invalid_expectation' })
    }
    expect(await store.listTokenRegistrations({})).toEqual([])
    // Out-of-range decimals never reach the store: the schema refuses them.
    expect((await post({ network: 'testnet', asset: USDC, decimals: 39 })).statusCode).toBe(400)
  }, 30_000)
})

describe('wallet balance limits', () => {
  it('sets, replaces, lists and removes a limit per account and asset, for its own tenant only', async () => {
    const { app } = setup()
    const call = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: object, key = ACME_KEY) =>
      app.inject({ method, url, headers: bearer(key), ...(payload === undefined ? {} : { payload }) })

    const created = await call('POST', '/v1/limits', { account: A, asset: 'native', minAmount: '5', maxAmount: '100' })
    expect(created.statusCode).toBe(200)
    const first = created.json()
    expect(first).toMatchObject({ account: A, asset: 'native', minAmount: '5.0000000', maxAmount: '100.0000000' })

    const replaced = await call('PUT', '/v1/limits', { account: A, asset: 'native', minAmount: '1', maxAmount: null })
    expect(replaced.statusCode).toBe(200)
    expect(replaced.json()).toMatchObject({ id: first.id, createdAt: first.createdAt, minAmount: '1.0000000', maxAmount: null })

    const usdc = await call('PUT', '/v1/limits', { account: B, asset: USDC, maxAmount: '50' })
    expect(usdc.statusCode).toBe(200)
    expect(usdc.json()).toMatchObject({ account: B, asset: USDC, minAmount: null, maxAmount: '50.0000000' })

    const list = async (query: string) => {
      const res = await call('GET', `/v1/limits${query}`)
      expect(res.statusCode, query).toBe(200)
      return (res.json().data as { account: string; asset: string }[]).map((l) => `${l.account === A ? 'A' : 'B'} ${l.asset}`)
    }
    expect(await list('')).toEqual(['A native', `B ${USDC}`])
    expect(await list(`?account=${A}`)).toEqual(['A native'])
    expect(await list('?asset=native')).toEqual(['A native'])
    expect(await list(`?asset=${USDC}`)).toEqual([`B ${USDC}`])
    expect((await call('GET', '/v1/limits', undefined, OTHER_KEY)).json()).toEqual({ data: [] })

    // Another tenant cannot remove acme's limit.
    expect((await call('DELETE', `/v1/limits?account=${A}&asset=native`, undefined, OTHER_KEY)).statusCode).toBe(404)
    const removed = await call('DELETE', `/v1/limits?account=${A}&asset=native`)
    expect(removed.statusCode).toBe(204)
    expect(removed.body).toBe('')
    const again = await call('DELETE', `/v1/limits?account=${A}&asset=native`)
    expect(again.statusCode).toBe(404)
    expect(again.json()).toMatchObject({ code: 'not_found', detail: `No wallet limit for ${A} on native.` })
    expect((await call('DELETE', `/v1/limits?account=${B}&asset=${USDC}`)).statusCode).toBe(204)
    expect(await list('')).toEqual([])
  }, 30_000)

  it('records a limit set by POST in the audit log', async () => {
    const { app } = setup()
    const res = await app.inject({ method: 'POST', url: '/v1/limits', headers: bearer(ACME_KEY), payload: { account: A, asset: 'native', maxAmount: '9' } })
    expect(res.statusCode).toBe(200)
    const requestId = res.headers['x-request-id']
    expect(requestId).toEqual(expect.any(String))
    const audit = (await app.inject({ url: '/v1/audit', headers: bearer(ACME_KEY) })).json().data as { requestId: string; operationId: string; statusCode: number | null; subjectId: string | null }[]
    const finished = audit.find((w) => w.requestId === requestId && w.statusCode !== null)
    expect(finished).toMatchObject({ operationId: 'POST /v1/limits', statusCode: 200, subjectId: res.json().id })
  }, 30_000)

  it('refuses an asset it cannot read, an amount it cannot keep exactly, and a limit with no bound', async () => {
    const { app } = setup()
    const put = (payload: object) => app.inject({ method: 'PUT', url: '/v1/limits', headers: bearer(ACME_KEY), payload })

    const badAsset = await put({ account: A, asset: 'nope', maxAmount: '1' })
    expect(badAsset.statusCode).toBe(422)
    expect(badAsset.json()).toMatchObject({ code: 'invalid_expectation', detail: expect.stringMatching(/^asset must be "native" or CODE:ISSUER/) })

    for (const payload of [
      { account: A, asset: 'native', minAmount: '1.12345678' },
      { account: A, asset: 'native', maxAmount: '0.000000001' },
      { account: A, asset: 'native' },
      { account: A, asset: 'native', minAmount: null, maxAmount: null },
      { account: A, asset: 'native', minAmount: '10', maxAmount: '5' },
    ]) {
      const res = await put(payload)
      expect(res.statusCode, JSON.stringify(payload)).toBe(422)
      expect(res.json()).toMatchObject({ code: 'invalid_expectation' })
    }
    expect((await app.inject({ url: '/v1/limits', headers: bearer(ACME_KEY) })).json()).toEqual({ data: [] })

    for (const url of ['/v1/limits?asset=nope', `/v1/limits?account=${A}&asset=nope`]) {
      const method = url.includes('account') ? 'DELETE' : 'GET'
      const res = await app.inject({ method, url, headers: bearer(ACME_KEY) })
      expect(res.statusCode, url).toBe(400)
      expect(res.json()).toMatchObject({ code: 'invalid_request', detail: expect.stringMatching(/^asset must be "native" or CODE:ISSUER/) })
    }
  }, 30_000)

  it('needs the accounts scope to change a limit, and read to list them', async () => {
    const { app } = setup()
    const denied = await app.inject({ method: 'PUT', url: '/v1/limits', headers: bearer(READ_ONLY_KEY), payload: { account: A, asset: 'native', maxAmount: '1' } })
    expect(denied.statusCode).toBe(403)
    expect(denied.json()).toMatchObject({ code: 'forbidden', detail: expect.stringContaining('"accounts"') })
    expect((await app.inject({ url: '/v1/limits', headers: bearer(READ_ONLY_KEY) })).statusCode).toBe(200)
    expect((await app.inject({ url: '/v1/limits', headers: bearer(OP_KEY) })).statusCode).toBe(403)
  }, 30_000)
})
