import { describe, expect, it } from 'vitest'
import {
  HorizonBalanceSource,
  HorizonClient,
  HorizonError,
  InvalidAssetError,
  NATIVE,
  asset,
  claimableOrigin,
  listClaimables,
  parseClaimable,
  poolAsset,
} from '../src/index.js'
import type { HorizonClaimableBalance } from '../src/index.js'

const ME = `G${'A'.repeat(55)}`
const PAYER = `G${'B'.repeat(55)}`
const ISSUER = `G${'C'.repeat(55)}`
const BALANCE_ID = `00000000${'ab'.repeat(32)}`
const USDC = asset('USDC', ISSUER)

type Handler = (url: URL) => { status?: number; body: unknown; headers?: Record<string, string> }

/** A HorizonClient over a routing fetch; records every URL requested. */
function horizon(handler: Handler) {
  const urls: URL[] = []
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    urls.push(url)
    const { status = 200, body, headers = {} } = handler(url)
    return new Response(JSON.stringify(body), { status, headers })
  }) as typeof globalThis.fetch
  return { client: new HorizonClient({ url: 'https://horizon.test', fetch, retries: 0 }), urls }
}

const collection = (records: unknown[]) => ({ _embedded: { records } })
const problem = (status: number) => ({ status, body: { type: `https://stellar.org/horizon-errors/${status}`, title: 'Problem', status } })

function op(i: number, extra: Record<string, unknown> = {}) {
  return {
    id: String(i),
    paging_token: `pt-${i}`,
    type: 'claim_claimable_balance',
    source_account: ME,
    transaction_hash: `${i}`.padStart(64, '0'),
    ...extra,
  }
}

describe('parseClaimable', () => {
  const base: HorizonClaimableBalance = {
    id: BALANCE_ID,
    paging_token: 'pt',
    asset: `USDC:${ISSUER}`,
    amount: '12.5000000',
    sponsor: PAYER,
    claimants: [{ destination: ME, predicate: { unconditional: true } }],
    last_modified_ledger: 77,
    created_at: '2026-03-01T10:00:00Z',
  }

  it('normalises a credit balance with its creator, claimants and creation time', () => {
    const parsed = parseClaimable(base)
    expect(parsed).toMatchObject({
      balanceId: BALANCE_ID,
      asset: USDC,
      creator: PAYER,
      claimants: base.claimants,
      ledger: 77,
      createdAt: new Date('2026-03-01T10:00:00Z'),
    })
    expect(parsed.amount.raw).toBe(125_000_000n)
  })

  it('reads native and missing assets as XLM and tolerates missing optional fields', () => {
    const bare = { id: BALANCE_ID, paging_token: 'pt', amount: '1.0000000', last_modified_ledger: 9 } as unknown as HorizonClaimableBalance
    for (const record of [{ ...base, asset: 'native' }, { ...base, asset: '' }, bare]) {
      expect(parseClaimable(record).asset).toBe(NATIVE)
    }
    expect(parseClaimable(bare)).toMatchObject({ creator: null, claimants: [], createdAt: null, ledger: 9 })
  })
})

describe('claimableOrigin', () => {
  it('finds the create operation among the balance operations and reads the payer memo', async () => {
    const create = op(2, {
      type: 'create_claimable_balance',
      sponsor: PAYER,
      transaction: { hash: 'f'.repeat(64), ledger: 123, memo_type: 'text', memo: 'INV-42' },
    })
    const { client, urls } = horizon(() => ({ body: collection([op(1), create]) }))
    expect(await claimableOrigin(client, BALANCE_ID)).toEqual({
      balanceId: BALANCE_ID,
      creator: PAYER,
      memo: { type: 'text', value: 'INV-42' },
      txHash: create.transaction_hash,
      ledger: 123,
    })
    expect(urls[0]!.pathname).toBe(`/claimable_balances/${BALANCE_ID}/operations`)
    expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({ order: 'asc', limit: '200', join: 'transactions' })
  })

  it('falls back to the source account and the joined transaction hash', async () => {
    const create = {
      id: '5',
      paging_token: 'pt-5',
      type: 'create_claimable_balance',
      source_account: PAYER,
      transaction: { hash: 'e'.repeat(64), ledger: 50, memo_type: 'id', memo: '18446744073709551615' },
    }
    const { client } = horizon(() => ({ body: collection([create]) }))
    expect(await claimableOrigin(client, BALANCE_ID)).toEqual({
      balanceId: BALANCE_ID,
      creator: PAYER,
      memo: { type: 'id', value: 18446744073709551615n },
      txHash: 'e'.repeat(64),
      ledger: 50,
    })
  })

  it.each(['hash', 'return'] as const)('keeps a %s memo, as hex like a movement\'s', async (memoType) => {
    const hex = 'c0ffee'.repeat(10) + 'beef'
    const create = op(3, {
      type: 'create_claimable_balance',
      sponsor: PAYER,
      transaction: { hash: 'f'.repeat(64), ledger: 123, memo_type: memoType, memo: Buffer.from(hex, 'hex').toString('base64') },
    })
    const { client } = horizon(() => ({ body: collection([create]) }))
    expect((await claimableOrigin(client, BALANCE_ID))!.memo).toEqual({ type: memoType, value: hex })
  })

  it('records no memo, hash or ledger when the transaction is not joined or has no memo', async () => {
    const lone = { id: '6', paging_token: 'pt-6', type: 'create_claimable_balance' }
    const { client } = horizon(() => ({ body: collection([lone]) }))
    expect(await claimableOrigin(client, BALANCE_ID)).toEqual({ balanceId: BALANCE_ID, creator: null, memo: null, txHash: null, ledger: null })

    const plain = op(7, { type: 'create_claimable_balance', transaction: { hash: 'd'.repeat(64), ledger: 8, memo_type: 'none' } })
    const second = horizon(() => ({ body: collection([plain]) }))
    expect((await claimableOrigin(second.client, BALANCE_ID))!.memo).toBeNull()

    const emptyText = op(8, { type: 'create_claimable_balance', transaction: { hash: 'd'.repeat(64), ledger: 8, memo_type: 'text' } })
    const third = horizon(() => ({ body: collection([emptyText]) }))
    expect((await claimableOrigin(third.client, BALANCE_ID))!.memo).toEqual({ type: 'text', value: '' })
  })

  it('pages on with the cursor while full pages hold no create operation', async () => {
    const full = Array.from({ length: 200 }, (_, i) => op(i))
    const create = op(500, { type: 'create_claimable_balance', sponsor: PAYER })
    const { client, urls } = horizon((url) => ({ body: collection(url.searchParams.has('cursor') ? [create] : full) }))
    expect(await claimableOrigin(client, BALANCE_ID)).toMatchObject({ creator: PAYER, txHash: create.transaction_hash })
    expect(urls.map((u) => u.searchParams.get('cursor'))).toEqual([null, 'pt-199'])
  })

  it('gives up after five full pages or at a short page without a create operation', async () => {
    const full = Array.from({ length: 200 }, (_, i) => op(i))
    const busy = horizon(() => ({ body: collection(full) }))
    expect(await claimableOrigin(busy.client, BALANCE_ID)).toBeNull()
    expect(busy.urls).toHaveLength(5)

    const empty = horizon(() => ({ body: collection([]) }))
    expect(await claimableOrigin(empty.client, BALANCE_ID)).toBeNull()
    expect(empty.urls).toHaveLength(1)
  })

  it('treats a balance Horizon no longer indexes as having no origin', async () => {
    for (const status of [404, 410]) {
      const { client } = horizon(() => problem(status))
      expect(await claimableOrigin(client, BALANCE_ID)).toBeNull()
    }
  })

  it('passes on any other failure', async () => {
    const { client } = horizon(() => problem(500))
    await expect(claimableOrigin(client, BALANCE_ID)).rejects.toMatchObject({ name: 'HorizonError', status: 500 })
    const broken = { page: async () => { throw new TypeError('not a Horizon failure') } } as unknown as HorizonClient
    await expect(claimableOrigin(broken, BALANCE_ID)).rejects.toThrow(TypeError)
  })
})

describe('listClaimables', () => {
  const record = (i: number): HorizonClaimableBalance => ({
    id: `00000000${String(i).padStart(64, '0')}`,
    paging_token: `cb-${i}`,
    asset: 'native',
    amount: '1.0000000',
    sponsor: PAYER,
    claimants: [{ destination: ME, predicate: { unconditional: true } }],
    last_modified_ledger: i,
  })

  it('pages the balances waiting for an account until a short page', async () => {
    const pages: Record<string, HorizonClaimableBalance[]> = { '': [record(1), record(2)], 'cb-2': [record(3)] }
    const { client, urls } = horizon((url) => ({ body: collection(pages[url.searchParams.get('cursor') ?? '']!) }))
    const balances = await listClaimables(client, ME, 2)
    expect(balances.map((b) => b.ledger)).toEqual([1, 2, 3])
    expect(urls.map((u) => Object.fromEntries(u.searchParams))).toEqual([
      { claimant: ME, order: 'asc', limit: '2' },
      { claimant: ME, order: 'asc', limit: '2', cursor: 'cb-2' },
    ])
  })

  it('reads at most fifty pages', async () => {
    let n = 0
    const { client, urls } = horizon(() => ({ body: collection([record(++n)]) }))
    expect(await listClaimables(client, ME, 1)).toHaveLength(50)
    expect(urls).toHaveLength(50)
  })

  it('asks for 200 per page by default', async () => {
    const { client, urls } = horizon(() => ({ body: collection([]) }))
    expect(await listClaimables(client, ME)).toEqual([])
    expect(urls[0]!.searchParams.get('limit')).toBe('200')
  })
})

describe('HorizonBalanceSource', () => {
  const source = (handler: Handler) => {
    const h = horizon(handler)
    return { balances: new HorizonBalanceSource({ client: h.client, network: 'testnet' }), urls: h.urls }
  }

  it('falls back to the account ledger for a pool share line without its own', async () => {
    const pool = 'b'.repeat(64)
    const { balances } = source(() => ({
      body: { id: ME, last_modified_ledger: 40, balances: [{ balance: '2.0000000', asset_type: 'liquidity_pool_shares', liquidity_pool_id: pool }] },
    }))
    const snapshot = await balances.snapshot(ME)
    expect(snapshot.ledger).toBeNull()
    expect(snapshot.balances.map((b) => [b.amount.asset, b.amount.raw, b.lastModifiedLedger])).toEqual([[poolAsset(pool), 20_000_000n, 40]])
  })

  it('refuses a pool share line without a pool id and a credit line without a code or issuer', async () => {
    const noPool = source(() => ({ body: { id: ME, last_modified_ledger: 1, balances: [{ balance: '1.0000000', asset_type: 'liquidity_pool_shares' }] } }))
    await expect(noPool.balances.snapshot(ME)).rejects.toThrow('Horizon pool share balance has no liquidity_pool_id')
    const noCode = source(() => ({ body: { id: ME, last_modified_ledger: 1, balances: [{ balance: '1.0000000', asset_type: 'credit_alphanum4', asset_issuer: ISSUER }] } }))
    await expect(noCode.balances.snapshot(ME)).rejects.toThrow(InvalidAssetError)
    const noIssuer = source(() => ({ body: { id: ME, last_modified_ledger: 1, balances: [{ balance: '1.0000000', asset_type: 'credit_alphanum4', asset_code: 'USDC' }] } }))
    await expect(noIssuer.balances.snapshot(ME)).rejects.toThrow(InvalidAssetError)
  })

  it('reports the outstanding supply of an asset its account issues', async () => {
    const { balances, urls } = source(() => ({
      headers: { 'latest-ledger': '900' },
      body: collection([
        {
          asset_type: 'credit_alphanum4',
          asset_code: 'USDC',
          asset_issuer: ISSUER,
          paging_token: 'x',
          balances: { authorized: '100.0000000', authorized_to_maintain_liabilities: '5.0000000', unauthorized: '1.0000000' },
          claimable_balances_amount: '2.0000000',
          liquidity_pools_amount: '3.0000000',
          contracts_amount: '4.0000000',
        },
      ]),
    }))
    const supply = await balances.supply(ISSUER, USDC)
    expect(supply).toMatchObject({ asset: USDC, ledger: 900 })
    expect(supply!.outstanding.toString()).toBe('115.0000000')
    expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({ asset_code: 'USDC', asset_issuer: ISSUER, limit: '1' })
  })

  it('counts missing supply fields as zero', async () => {
    const { balances } = source(() => ({
      body: collection([{ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER, paging_token: 'x', contracts_amount: '7.0000000' }]),
    }))
    const supply = await balances.supply(ISSUER, USDC)
    expect(supply!.outstanding.toString()).toBe('7.0000000')
    expect(supply!.ledger).toBeNull()
  })

  it('has no supply for XLM, pool shares, another issuer’s asset or an asset Horizon does not list', async () => {
    const { balances, urls } = source(() => ({ body: collection([]) }))
    expect(await balances.supply(ISSUER, NATIVE)).toBeNull()
    expect(await balances.supply(ISSUER, poolAsset('c'.repeat(64)))).toBeNull()
    expect(await balances.supply(ME, USDC)).toBeNull()
    expect(urls).toHaveLength(0)
    expect(await balances.supply(ISSUER, USDC)).toBeNull()
    const unlisted = source(() => ({ body: {} }))
    expect(await unlisted.balances.supply(ISSUER, USDC)).toBeNull()
  })

  it('passes on a failure reading the account', async () => {
    const { balances } = source(() => problem(503))
    const failure = await balances.snapshot(ME).catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(HorizonError)
    expect(failure).toMatchObject({ status: 503 })
  })
})
