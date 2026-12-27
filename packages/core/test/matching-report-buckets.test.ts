/**
 * `matchingReport()` (issue #202): settlement outcomes counted by direction and
 * asset over a period of `occurredAt`, with fees left out.
 */
import { describe, expect, it } from 'vitest'
import type { NewMovement } from '../src/index.js'
import { MemoryStore, Money, NATIVE, asset, matchingReport, reconcile } from '../src/index.js'

const T = 'rates'
const ACCOUNT = `G${'A'.repeat(55)}`
const OUTSIDE = `G${'D'.repeat(55)}`
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)
const day = (d: number) => new Date(Date.UTC(2026, 9, d))

let n = 0
function movement(over: Partial<NewMovement> = {}): NewMovement {
  n += 1
  return {
    tenantId: T,
    network: 'testnet',
    source: 'horizon',
    externalId: `rate-${n}`,
    account: ACCOUNT,
    direction: 'credit',
    kind: 'transfer',
    amount: usdc('10'),
    ledger: 1000 + n,
    occurredAt: day(5),
    txHash: n.toString(16).padStart(64, '0'),
    ...over,
  }
}

async function books() {
  const store = new MemoryStore({ now: () => day(1) })
  await store.transaction(async (tx) => {
    await tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('10') })
    await tx.insertExpectation({ tenantId: T, reference: 'INV-2', account: ACCOUNT, amount: usdc('10') })
    await tx.insertMovements([
      // Paid exactly: allocated automatically.
      movement({ memo: { type: 'text', value: 'INV-1' }, occurredAt: day(3) }),
      // Overpaid: allocated with a residual exception, so a person must look at it.
      movement({ memo: { type: 'text', value: 'INV-2' }, amount: usdc('12'), occurredAt: day(5) }),
      // No memo: an exception.
      movement({ occurredAt: day(7) }),
      // Money out, in another asset.
      movement({ direction: 'debit', amount: Money.parse('3', NATIVE), counterparty: OUTSIDE, occurredAt: day(7) }),
      // A fee never counts.
      movement({ direction: 'debit', kind: 'fee', amount: Money.fromRaw(100n, NATIVE), occurredAt: day(7) }),
    ])
  })
  return store
}

describe('matchingReport', () => {
  it('counts every movement but fees as open until it is reconciled', async () => {
    const store = await books()
    expect(await matchingReport({ store, tenantId: T })).toEqual({
      tenantId: T,
      from: null,
      to: null,
      buckets: {
        [`credit:${USDC}`]: { payments: 3, automatic: 0, manual: 0, ignored: 0, open: 3 },
        'debit:native': { payments: 1, automatic: 0, manual: 0, ignored: 0, open: 1 },
      },
    })
  })

  it('splits outcomes into automatic, manual and ignored per direction and asset', async () => {
    const store = await books()
    await reconcile({ store, tenantId: T })
    const report = await matchingReport({ store, tenantId: T })
    expect(report.buckets).toEqual({
      [`credit:${USDC}`]: { payments: 3, automatic: 1, manual: 2, ignored: 0, open: 0 },
      'debit:native': { payments: 1, automatic: 0, manual: 1, ignored: 0, open: 0 },
    })
  })

  it('selects movements by when they occurred, from inclusive to exclusive', async () => {
    const store = await books()
    await reconcile({ store, tenantId: T })
    const middle = await matchingReport({ store, tenantId: T, from: day(5), to: day(7) })
    expect(middle).toEqual({
      tenantId: T,
      from: day(5),
      to: day(7),
      buckets: { [`credit:${USDC}`]: { payments: 1, automatic: 0, manual: 1, ignored: 0, open: 0 } },
    })
    const fromOnly = await matchingReport({ store, tenantId: T, from: day(7) })
    expect(Object.keys(fromOnly.buckets).sort()).toEqual([`credit:${USDC}`, 'debit:native'])
    expect(fromOnly.buckets[`credit:${USDC}`]).toEqual({ payments: 1, automatic: 0, manual: 1, ignored: 0, open: 0 })
    expect((await matchingReport({ store, tenantId: T, to: day(4) })).buckets).toEqual({
      [`credit:${USDC}`]: { payments: 1, automatic: 1, manual: 0, ignored: 0, open: 0 },
    })
    expect((await matchingReport({ store, tenantId: T, from: day(20) })).buckets).toEqual({})
  })
})

describe('matchingReport and internal transfers', () => {
  it('leaves out money moved between the tenant\'s own accounts', async () => {
    const store = await books()
    const OTHER = `G${'B'.repeat(55)}`
    const txHash = 'f'.repeat(64)
    await store.transaction((tx) => tx.insertMovements([
      movement({ direction: 'debit', amount: usdc('5'), counterparty: OTHER, txHash, occurredAt: day(6) }),
      movement({ account: OTHER, direction: 'credit', amount: usdc('5'), counterparty: ACCOUNT, txHash, occurredAt: day(6) }),
    ]))
    await reconcile({ store, tenantId: T })
    expect(await store.listInternalTransferLinks({ tenantId: T })).toHaveLength(1)
    // The same buckets as without the transfer.
    expect((await matchingReport({ store, tenantId: T })).buckets).toEqual({
      [`credit:${USDC}`]: { payments: 3, automatic: 1, manual: 2, ignored: 0, open: 0 },
      'debit:native': { payments: 1, automatic: 0, manual: 1, ignored: 0, open: 0 },
    })
  })
})
