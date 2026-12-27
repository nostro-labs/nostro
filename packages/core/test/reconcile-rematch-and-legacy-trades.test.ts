/**
 * Parts of `reconcile.ts` that run after the main pass: reclassifying trade
 * legs an older version left in the exceptions queue, the guards that keep a
 * leg a person acted on out of internal-transfer pairing, and `rematch()`,
 * which retries exceptions once a new or amended invoice can explain them.
 */
import { describe, expect, it } from 'vitest'
import type { Movement, NewMovement } from '../src/index.js'
import {
  MemoryStore,
  Money,
  NATIVE,
  asset,
  closeException,
  pairInternalTransfers,
  reconcile,
  rematch,
} from '../src/index.js'

const T = 'rematching'
const A = `G${'A'.repeat(55)}`
const B = `G${'C'.repeat(55)}`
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
    externalId: `rm-${n}`,
    account: A,
    direction: 'credit',
    kind: 'transfer',
    amount: usdc('10'),
    ledger: 1000 + n,
    occurredAt: day(5),
    txHash: n.toString(16).padStart(64, '0'),
    ...over,
  }
}

async function insert(store: MemoryStore, ...movements: NewMovement[]): Promise<Movement[]> {
  return [...(await store.transaction((tx) => tx.insertMovements(movements))).inserted]
}

async function invoice(store: MemoryStore, reference: string, amount = usdc('10')) {
  return store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference, account: A, amount }))
}

/** What an older version did with a trade leg: an open UNEXPECTED_* exception. */
async function legacyException(store: MemoryStore, m: Movement, code: 'UNEXPECTED_DEBIT' | 'UNEXPECTED_CREDIT' | 'AMBIGUOUS_MATCH') {
  await store.transaction(async (tx) => {
    await tx.openException({ tenantId: T, code, movementId: m.id, account: m.account, amount: m.amount, detail: 'from an older version' })
    await tx.setDisposition(T, m.id, 'exception')
  })
}

describe('reconcile reclassifies trade legs left in the exceptions queue', () => {
  it('dismisses their exceptions, ignores them as conversions and posts them', async () => {
    const store = new MemoryStore({ now: () => day(6) })
    const [sold, bought] = await insert(
      store,
      movement({ externalId: 'trade-1:sold', direction: 'debit', amount: usdc('10'), counterparty: OUTSIDE }),
      movement({ externalId: 'trade-1:bought', amount: Money.parse('40', NATIVE), counterparty: OUTSIDE }),
    )
    await legacyException(store, sold!, 'UNEXPECTED_DEBIT')
    await legacyException(store, bought!, 'UNEXPECTED_CREDIT')

    const report = await reconcile({ store, tenantId: T })
    expect(report).toMatchObject({ processed: 2, ignored: 2, journalEntries: 2, errors: [] })
    for (const [m, side] of [[sold!, 'sold'], [bought!, 'bought']] as const) {
      const now = (await store.getMovement(T, m.id))!
      expect(now.disposition).toBe('ignored')
      expect(now.ignoredReason).toBe(`Horizon trade trade-1 (${side} leg) recorded as a conversion.`)
      const [x] = await store.listExceptions({ tenantId: T, movementId: m.id })
      expect(x).toMatchObject({ status: 'dismissed', resolutionNote: now.ignoredReason })
      expect(await store.listJournalEntries({ tenantId: T, movementId: m.id })).toHaveLength(1)
    }
    // Nothing is left to do.
    expect(await reconcile({ store, tenantId: T })).toMatchObject({ processed: 0, ignored: 0, journalEntries: 0 })
  })

  it('takes at most `limit` legs per call and leaves other exceptions alone', async () => {
    const store = new MemoryStore({ now: () => day(6) })
    const [first, second, plain, ambiguous] = await insert(
      store,
      movement({ externalId: 'trade-2:sold', direction: 'debit', counterparty: OUTSIDE }),
      movement({ externalId: 'trade-3:sold', direction: 'debit', counterparty: OUTSIDE }),
      movement({ direction: 'debit', counterparty: OUTSIDE }),
      movement({ externalId: 'trade-4:paid', direction: 'debit', counterparty: OUTSIDE }),
    )
    await legacyException(store, first!, 'UNEXPECTED_DEBIT')
    await legacyException(store, second!, 'UNEXPECTED_DEBIT')
    // A plain payment out with the same code is not a trade.
    await legacyException(store, plain!, 'UNEXPECTED_DEBIT')
    // A trade leg held for another reason is not reclassified.
    await legacyException(store, ambiguous!, 'AMBIGUOUS_MATCH')

    expect(await reconcile({ store, tenantId: T, limit: 1 })).toMatchObject({ processed: 1, ignored: 1 })
    expect(await reconcile({ store, tenantId: T, limit: 1 })).toMatchObject({ processed: 1, ignored: 1 })
    expect(await reconcile({ store, tenantId: T, limit: 1 })).toMatchObject({ processed: 0, ignored: 0 })
    const dispositions = await Promise.all([first, second, plain, ambiguous].map(async (m) => (await store.getMovement(T, m!.id))!.disposition))
    expect(dispositions).toEqual(['ignored', 'ignored', 'exception', 'exception'])
  })
})

describe('internal transfer pairing leaves legs a person acted on', () => {
  it('neither pairs a new partner with such a leg nor pairs the leg from the queue', async () => {
    const store = new MemoryStore({ now: () => day(6) })
    const hash = 'ef'.repeat(32)
    const [out] = await insert(store, movement({ direction: 'debit', counterparty: B, txHash: hash }))
    await reconcile({ store, tenantId: T })
    expect((await store.getMovement(T, out!.id))!.disposition).toBe('exception')
    // A person dealt with one exception on the leg, keeping another open.
    const extra = await store.transaction((tx) => tx.openException({ tenantId: T, code: 'MEMO_MISSING', movementId: out!.id, account: A, detail: 'second look' }))
    await closeException({ store, tenantId: T, exceptionId: extra.id, status: 'resolved', note: 'checked by hand' })

    // Its partner arrives; it is decided on its own instead of being paired.
    const [inbound] = await insert(store, movement({ account: B, direction: 'credit', counterparty: A, txHash: hash }))
    const report = await reconcile({ store, tenantId: T })
    expect(report.ignored).toBe(0)
    expect((await store.getMovement(T, inbound!.id))!.disposition).toBe('exception')
    expect(await store.listInternalTransferLinks({ tenantId: T })).toEqual([])

    // Pairing from the queue skips the leg a person acted on, and its partner finds no free partner.
    const paired = await pairInternalTransfers({ store, tenantId: T })
    expect(paired).toMatchObject({ examined: 2, paired: 0, skipped: 2, errors: [] })
    expect(await store.listInternalTransferLinks({ tenantId: T })).toEqual([])
  })
})

describe('rematch', () => {
  it('refuses a limit that is not a positive integer', async () => {
    const store = new MemoryStore()
    await expect(rematch({ store, tenantId: T, limit: 0 })).rejects.toThrow(new RangeError('limit must be positive'))
    await expect(rematch({ store, tenantId: T, limit: 1.5 })).rejects.toThrow('limit must be positive')
  })

  it('allocates a waiting receipt once a new invoice explains it, then has nothing more to do', async () => {
    const store = new MemoryStore({ now: () => day(6) })
    // The first pass only records where it got to.
    expect(await rematch({ store, tenantId: T })).toEqual({ scanned: 0, allocated: 0, partial: 0 })
    const [receipt] = await insert(store, movement({ memo: { type: 'text', value: 'INV-9' } }))
    await reconcile({ store, tenantId: T })
    const [waiting] = await store.listExceptions({ tenantId: T, movementId: receipt!.id, status: 'open' })
    expect(waiting).toBeDefined()

    const inv = await invoice(store, 'INV-9')
    const report = await rematch({ store, tenantId: T })
    expect(report).toEqual({ scanned: 1, allocated: 1, partial: 0 })
    expect((await store.getMovement(T, receipt!.id))!.disposition).toBe('allocated')
    expect((await store.listAllocations({ tenantId: T, movementId: receipt!.id })).map((a) => [a.expectationId, a.amount])).toEqual([[inv.id, usdc('10')]])
    const [closed] = await store.listExceptions({ tenantId: T, movementId: receipt!.id })
    expect(closed!.status).toBe('resolved')
    expect(closed!.resolutionNote).toMatch(/^Rematched by /)
    expect(await store.listJournalEntries({ tenantId: T, movementId: receipt!.id })).toHaveLength(2)

    // No invoice has changed since: it returns at once.
    expect(await rematch({ store, tenantId: T })).toEqual({ scanned: 0, allocated: 0, partial: 0 })
  })

  it('leaves the remainder of an overpayment open as a partial allocation', async () => {
    const store = new MemoryStore({ now: () => day(6) })
    await rematch({ store, tenantId: T })
    const [receipt] = await insert(store, movement({ amount: usdc('12'), memo: { type: 'text', value: 'INV-12' } }))
    await reconcile({ store, tenantId: T })
    await invoice(store, 'INV-12')
    expect(await rematch({ store, tenantId: T })).toEqual({ scanned: 1, allocated: 0, partial: 1 })
    expect((await store.getMovement(T, receipt!.id))!.disposition).toBe('partial')
    expect((await store.listExceptions({ tenantId: T, movementId: receipt!.id, status: 'open' })).map((x) => x.code)).toEqual(['OVERPAYMENT'])
  })

  it('only acts for invoices that changed since its last pass, unless asked for all', async () => {
    const store = new MemoryStore({ now: () => day(6) })
    await rematch({ store, tenantId: T })
    await invoice(store, 'INV-A')
    await rematch({ store, tenantId: T })
    // Decided without the memo strategies, so INV-A did not match at the time.
    const [receipt] = await insert(store, movement({ memo: { type: 'text', value: 'INV-A' } }))
    await reconcile({ store, tenantId: T, strategies: [] })
    expect((await store.getMovement(T, receipt!.id))!.disposition).toBe('exception')

    // A different invoice changes: INV-A did not, so the receipt waits.
    await invoice(store, 'INV-B')
    expect(await rematch({ store, tenantId: T })).toEqual({ scanned: 1, allocated: 0, partial: 0 })
    expect((await store.getMovement(T, receipt!.id))!.disposition).toBe('exception')

    // A full pass rematches it.
    expect(await rematch({ store, tenantId: T, all: true })).toEqual({ scanned: 1, allocated: 1, partial: 0 })
    expect((await store.getMovement(T, receipt!.id))!.disposition).toBe('allocated')
  })

  it('skips exceptions it must not retry: no movement, a code it never retries, or a movement with several open', async () => {
    const store = new MemoryStore({ now: () => day(6) })
    await rematch({ store, tenantId: T })
    const [twice, overpaid] = await insert(
      store,
      movement({ memo: { type: 'text', value: 'INV-T' } }),
      movement({ amount: usdc('15'), memo: { type: 'text', value: 'INV-O' } }),
    )
    await invoice(store, 'INV-O')
    await reconcile({ store, tenantId: T })
    // A second open exception on the waiting receipt, and one about no movement at all.
    await store.transaction(async (tx) => {
      await tx.openException({ tenantId: T, code: 'MEMO_MISSING', movementId: twice!.id, account: A, detail: 'second' })
      await tx.openException({ tenantId: T, code: 'UNMATCHED_NO_CANDIDATE', account: A, detail: 'about the account' })
    })
    await invoice(store, 'INV-T')
    // Both exceptions of the first receipt are retryable but neither is its only one; the overpayment and
    // the account-level exception are never retried.
    expect(await rematch({ store, tenantId: T, all: true })).toEqual({ scanned: 2, allocated: 0, partial: 0 })
    expect((await store.getMovement(T, twice!.id))!.disposition).toBe('exception')
    expect((await store.getMovement(T, overpaid!.id))!.disposition).toBe('partial')
  })
})
