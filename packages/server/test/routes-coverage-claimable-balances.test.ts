/**
 * GET /v1/claimable-balances: which waiting balances are shown (relevant assets
 * only, unless all=true), how each one's memo is matched to an open
 * expectation, and how pages are cut when rows are filtered out.
 */
import { describe, expect, it } from 'vitest'
import type { Memo } from '@nostro-labs/nostro'
import { MemoryStore, Money, NATIVE, parseAsset } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '../src/index.js'

const A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const B = 'GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H'
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = parseAsset(`USDC:${ISSUER}`)
const KEY = 'k'.repeat(40)
const OTHER = 'o'.repeat(40)
const headers = { authorization: `Bearer ${KEY}` }
const HASH = 'ab'.repeat(32)

interface Row {
  balanceId: string
  account: string
  asset: string
  status: string
  seq: number
  memo: { type: string; value: string } | null
  matchingExpectation: { reference: string; amount: string; asset: string; status: string } | null
}

/**
 * Account A owes five invoices, matched by reference, muxed id, a hash memo,
 * a text memo and an id memo. Its waiting balances carry every kind of memo;
 * one is in an asset A never dealt in, and one belongs to B, which owes nothing.
 */
async function fixture() {
  const store = new MemoryStore()
  await store.transaction(async (tx) => {
    await tx.insertExpectation({ tenantId: 'acme', reference: 'INV-7', account: A, amount: Money.parse('10', NATIVE) })
    await tx.insertExpectation({ tenantId: 'acme', reference: 'ORDER-9', account: A, amount: Money.parse('3', NATIVE), muxedId: 42n })
    await tx.insertExpectation({ tenantId: 'acme', reference: 'HASHED', account: A, amount: Money.parse('4', NATIVE), memo: { type: 'hash', value: HASH } })
    await tx.insertExpectation({ tenantId: 'acme', reference: 'X-1', account: A, amount: Money.parse('6', NATIVE), memo: { type: 'text', value: 'PAY-55' } })
    await tx.insertExpectation({ tenantId: 'acme', reference: 'X-2', account: A, amount: Money.parse('8', NATIVE), memo: { type: 'id', value: 99n } })
    const balance = (balanceId: string, account: string, memo: Memo | null, asset = NATIVE) =>
      tx.upsertClaimableBalance({ tenantId: 'acme', network: 'testnet', account, balanceId, asset, amount: Money.parse('1', asset), memo })
    await balance('b01', A, { type: 'text', value: 'inv 7' })
    await balance('u01', A, { type: 'text', value: 'INV-7' }, USDC)
    await balance('x01', B, { type: 'text', value: 'INV-7' })
    await balance('b02', A, { type: 'id', value: 42n })
    await balance('b03', A, { type: 'hash', value: HASH })
    await balance('b04', A, null)
    await balance('b05', A, { type: 'text', value: '#' })
    await balance('b06', A, { type: 'text', value: 'nothing-like-it' })
    await balance('b07', A, { type: 'return', value: 'cd'.repeat(32) })
    await balance('b08', A, { type: 'id', value: 7n })
    await balance('b09', A, { type: 'hash', value: 'ef'.repeat(32) })
    await balance('b10', A, { type: 'text', value: 'pay 55' })
    await balance('b11', A, { type: 'id', value: 99n })
    await balance('c01', A, { type: 'text', value: 'INV-7' })
    await tx.setClaimableBalanceStatus('acme', 'testnet', 'c01', 'claimed')
  })
  const app = createServer({ store, authenticate: apiKeys({ [KEY]: 'acme', [OTHER]: 'other' }) })
  const list = async (query: string, key = KEY) => {
    const res = await app.inject({ url: `/v1/claimable-balances${query}`, headers: { authorization: `Bearer ${key}` } })
    expect(res.statusCode, query).toBe(200)
    return res.json() as { data: Row[]; next: number | null }
  }
  return { app, list }
}

describe('GET /v1/claimable-balances', () => {
  it('shows only balances in assets the account deals in, each with the open expectation its memo names', async () => {
    const { list } = await fixture()
    const page = await list('')
    expect(page.next).toBeNull()
    const byId = Object.fromEntries(page.data.map((r) => [r.balanceId, r.matchingExpectation?.reference ?? null]))
    expect(byId).toEqual({
      b01: 'INV-7', // a text memo, normalised to the invoice reference
      b02: 'ORDER-9', // an id memo, matched to the muxed id
      b03: 'HASHED', // a hash memo, matched to the expectation's hash memo
      b04: null, // no memo at all
      b05: null, // a text memo that normalises to nothing
      b06: null, // a text memo naming no open expectation
      b07: null, // a return memo is never matched
      b08: null, // an id memo naming no open expectation
      b09: null, // a hash memo naming no open expectation
      b10: 'X-1', // a text memo matched to the memo the payer was asked to send
      b11: 'X-2', // an id memo matched to the expectation's id memo
      c01: 'INV-7', // claimed, but still listed without a status filter
    })
    expect(page.data.find((r) => r.balanceId === 'b01')!.matchingExpectation).toEqual({
      id: expect.any(String),
      reference: 'INV-7',
      amount: '10.0000000',
      asset: 'native',
      status: 'open',
    })
    expect(page.data.find((r) => r.balanceId === 'b02')!.memo).toEqual({ type: 'id', value: '42' })
    // u01 (USDC, which A never dealt in) and x01 (B owes nothing) are left out.
    expect(page.data.some((r) => r.balanceId === 'u01' || r.balanceId === 'x01')).toBe(false)
  }, 30_000)

  it('shows every balance with all=true, and filters by account, network and status', async () => {
    const { list } = await fixture()
    const all = await list('?all=true')
    expect(all.data.map((r) => r.balanceId)).toEqual(expect.arrayContaining(['u01', 'x01']))
    expect(all.data).toHaveLength(14)
    expect(all.data.find((r) => r.balanceId === 'u01')).toMatchObject({ asset: USDC, account: A })
    // B owes nothing, so its balance names no expectation.
    expect(all.data.find((r) => r.balanceId === 'x01')!.matchingExpectation).toBeNull()

    const onlyB = await list(`?all=true&account=${B}`)
    expect(onlyB.data.map((r) => r.balanceId)).toEqual(['x01'])
    expect((await list('?all=true&network=public')).data).toEqual([])
    const waiting = await list('?status=waiting')
    expect(waiting.data.map((r) => r.balanceId)).not.toContain('c01')
    expect(waiting.data.every((r) => r.status === 'waiting')).toBe(true)
    const claimed = await list('?status=claimed')
    expect(claimed.data.map((r) => r.balanceId)).toEqual(['c01'])
    // Another tenant sees none of acme's balances.
    expect(await list('?all=true', OTHER)).toEqual({ data: [], next: null })
  }, 30_000)

  it('fills each page past filtered-out rows, and resumes after the last row it showed', async () => {
    const { list } = await fixture()
    const first = await list('?limit=2')
    expect(first.data.map((r) => r.balanceId)).toEqual(['b01', 'b02'])
    expect(first.next).toBe(first.data[1]!.seq)
    const second = await list(`?limit=2&after=${first.next}`)
    expect(second.data.map((r) => r.balanceId)).toEqual(['b03', 'b04'])
    expect(second.next).toBe(second.data[1]!.seq)

    const seen: string[] = []
    let after: number | null = null
    for (let guard = 0; guard < 20; guard++) {
      const page: { data: Row[]; next: number | null } = await list(`?limit=5${after === null ? '' : `&after=${after}`}`)
      seen.push(...page.data.map((r) => r.balanceId))
      if (page.next === null) break
      after = page.next
    }
    expect(seen).toEqual(['b01', 'b02', 'b03', 'b04', 'b05', 'b06', 'b07', 'b08', 'b09', 'b10', 'b11', 'c01'])

    // A page filled exactly by the last rows still says where the next one starts; that one is empty.
    const full = await list('?all=true&limit=14')
    expect(full.data).toHaveLength(14)
    expect(full.next).toBe(full.data[13]!.seq)
    expect(await list(`?all=true&limit=14&after=${full.next}`)).toEqual({ data: [], next: null })
  }, 30_000)

  it('refuses a query it does not understand', async () => {
    const { app } = await fixture()
    for (const query of ['?status=lost', '?all=yes', '?account=nope', '?limit=0']) {
      const res = await app.inject({ url: `/v1/claimable-balances${query}`, headers })
      expect(res.statusCode, query).toBe(400)
      expect(res.json()).toMatchObject({ code: 'invalid_request' })
    }
  }, 30_000)
})
