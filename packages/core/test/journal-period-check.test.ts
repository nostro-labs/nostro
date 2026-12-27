/**
 * The pre-close check and period close/reopen arguments: what blocks a close
 * (pending movements, open exceptions, watched accounts behind, decided
 * movements never posted) and the money left in unapplied/unexplained.
 */
import { describe, expect, it } from 'vitest'
import type { NewMovement, PeriodCheckReport } from '../src/index.js'
import {
  ConstraintError,
  MemoryStore,
  Money,
  NATIVE,
  ValidationError,
  applyMovement,
  asset,
  blockerCounts,
  blockerMessage,
  checkPeriod,
  closePeriod,
  ignoreMovement,
  postJournal,
  reconcile,
  reopenPeriod,
} from '../src/index.js'

const T = 'closing'
const A = `G${'A'.repeat(55)}`
const B = `G${'B'.repeat(55)}`
const C = `G${'C'.repeat(55)}`
const D = `G${'D'.repeat(55)}`
const OUTSIDE = `G${'E'.repeat(55)}`
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)
const day = (d: number) => new Date(Date.UTC(2026, 9, d))
const THROUGH = day(15)

let n = 0
function movement(over: Partial<NewMovement> = {}): NewMovement {
  n += 1
  return {
    tenantId: T,
    network: 'testnet',
    source: 'horizon',
    externalId: `close-${n}`,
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

function books(at: Date = day(1)) {
  let clock = at
  const store = new MemoryStore({ now: () => clock })
  return { store, setClock: (d: Date) => { clock = d } }
}

describe('closePeriod, reopenPeriod and checkPeriod arguments', () => {
  it('refuses a blank tenant, an invalid date, and a blank note, reason or acceptance', async () => {
    const { store } = books()
    const cases: readonly [() => Promise<unknown>, string, RegExp][] = [
      [() => closePeriod({ store, tenantId: ' ', through: THROUGH }), 'tenantId', /non-empty string/],
      [() => closePeriod({ store, tenantId: T, through: new Date(Number.NaN) }), 'through', /valid date/],
      [() => closePeriod({ store, tenantId: T, through: '2026-10-15' as unknown as Date }), 'through', /valid date/],
      [() => closePeriod({ store, tenantId: T, through: THROUGH, note: '  ' }), 'note', /non-empty string when provided/],
      [() => closePeriod({ store, tenantId: T, through: THROUGH, acceptOpen: '' }), 'acceptOpen', /non-empty string when provided/],
      [() => reopenPeriod({ store, tenantId: T, reason: ' ' }), 'reason', /non-empty string/],
      [() => reopenPeriod({ store, tenantId: '', reason: 'fix' }), 'tenantId', /non-empty string/],
      [() => checkPeriod({ store, tenantId: T, through: new Date('nope') }), 'through', /valid date/],
    ]
    for (const [run, field, message] of cases) {
      const error = await run().then(() => null, (err: unknown) => err)
      expect(error, field).toBeInstanceOf(ValidationError)
      expect((error as ValidationError).field, field).toBe(field)
      expect((error as Error).message, field).toMatch(message)
    }
    // Nothing was closed by any of them.
    expect(await store.transaction((tx) => tx.lockJournalPeriod(T))).toBeNull()
  })

  it('closes with a note and refuses to close at or before the active close', async () => {
    const { store } = books()
    await closePeriod({ store, tenantId: T, through: THROUGH, note: 'October' })
    const period = await store.transaction((tx) => tx.lockJournalPeriod(T))
    expect(period!.through).toEqual(THROUGH)
    const again = await closePeriod({ store, tenantId: T, through: THROUGH }).then(() => null, (err: unknown) => err)
    expect(again).toBeInstanceOf(ConstraintError)
    expect((again as Error).message).toMatch(/already closed through 2026-10-15T00:00:00.000Z/)
    await reopenPeriod({ store, tenantId: T, reason: 'late invoice' })
    expect(await store.transaction((tx) => tx.lockJournalPeriod(T))).toBeNull()
  })
})

describe('checkPeriod', () => {
  it('is ok for empty books', async () => {
    const { store } = books()
    expect(await checkPeriod({ store, tenantId: T, through: THROUGH })).toEqual({
      tenantId: T,
      through: THROUGH,
      ok: true,
      pendingMovements: { count: 0, ids: [] },
      openExceptions: { count: 0, ids: [] },
      syncBehind: { count: 0, accounts: [] },
      unpostedMovements: { count: 0, ids: [] },
      openMoney: [],
    })
  })

  it('counts only pending movements that occurred by the close, naming at most twenty, across pages', async () => {
    const { store } = books()
    await store.transaction((tx) => tx.insertMovements([
      ...Array.from({ length: 501 }, () => movement({ occurredAt: day(5) })),
      movement({ occurredAt: day(20) }),
    ]))
    const report = await checkPeriod({ store, tenantId: T, through: THROUGH })
    expect(report.ok).toBe(false)
    expect(report.pendingMovements.count).toBe(501)
    expect(report.pendingMovements.ids).toHaveLength(20)
    expect(report.unpostedMovements).toEqual({ count: 0, ids: [] })
    expect(blockerMessage(report)).toBe('Cannot close through 2026-10-15T00:00:00.000Z: 501 pending movement(s).')
    expect(blockerCounts(report)).toEqual({ pendingMovements: 501, openExceptions: 0, syncBehindAccounts: 0, unpostedMovements: 0 })
  })

  it('counts an open exception when its money moved by the close, even if it was opened later', async () => {
    const { store, setClock } = books()
    // Occurred in the period, reconciled (and its exception opened) after the close date.
    const { inserted } = await store.transaction((tx) => tx.insertMovements([movement({ occurredAt: day(5) })]))
    setClock(day(20))
    await reconcile({ store, tenantId: T })
    // Occurred after the close and reconciled after it: not this period's problem.
    await store.transaction((tx) => tx.insertMovements([movement({ occurredAt: day(18) })]))
    await reconcile({ store, tenantId: T })
    const exceptions = await store.listExceptions({ tenantId: T, status: 'open' })
    expect(exceptions).toHaveLength(2)
    const inPeriod = exceptions.find((e) => e.movementId === inserted[0]!.id)!
    expect((await checkPeriod({ store, tenantId: T, through: THROUGH })).openExceptions).toEqual({ count: 1, ids: [inPeriod.id] })
    // Checked through a later date, both are in the period.
    const latest = await checkPeriod({ store, tenantId: T, through: day(21) })
    expect(latest.openExceptions.count).toBe(2)
    expect(blockerMessage(latest)).toBe('Cannot close through 2026-10-21T00:00:00.000Z: 2 open exception(s).')
  })

  it('counts an exception opened by the close over money that moved after it', async () => {
    const { store } = books(day(10))
    await store.transaction((tx) => tx.insertMovements([movement({ occurredAt: day(18) })]))
    await reconcile({ store, tenantId: T })
    const report = await checkPeriod({ store, tenantId: T, through: THROUGH })
    expect(report.openExceptions.count).toBe(1)
    expect(report.openExceptions.ids).toEqual((await store.listExceptions({ tenantId: T, status: 'open' })).map((e) => e.id))
  })

  it('names each watched account whose sync does not cover the close, sorted', async () => {
    const { store } = books()
    const sync = (account: string, over: { lastSuccessAt: Date | null; caughtUp: boolean; source?: string }) =>
      store.transaction((tx) => tx.recordSyncState({
        tenantId: T, network: 'testnet', source: over.source ?? 'horizon', account, cursor: null, lastAttemptAt: day(16),
        lastSuccessAt: over.lastSuccessAt, caughtUp: over.caughtUp, lastError: null, lastErrorAt: null,
      }))
    await store.transaction(async (tx) => {
      for (const account of [D, C, B, A, OUTSIDE]) await tx.addWatchedAccount({ tenantId: T, account, source: 'api', addedAt: day(1) })
    })
    // A: synced after the close and caught up. B: never succeeded. C: last success before the close.
    // D: synced after the close but not caught up. OUTSIDE: no sync state at all.
    await sync(A, { lastSuccessAt: day(16), caughtUp: true })
    await sync(A, { lastSuccessAt: day(14), caughtUp: false, source: 'rpc' })
    await sync(B, { lastSuccessAt: null, caughtUp: false })
    await sync(C, { lastSuccessAt: day(10), caughtUp: true })
    await sync(C, { lastSuccessAt: day(12), caughtUp: true, source: 'rpc' })
    await sync(D, { lastSuccessAt: day(16), caughtUp: false })
    const report = await checkPeriod({ store, tenantId: T, through: THROUGH })
    expect(report.syncBehind).toEqual({
      count: 4,
      accounts: [
        { account: B, reason: 'never_synced' },
        { account: C, reason: 'last_success_before' },
        { account: D, reason: 'not_caught_up' },
        { account: OUTSIDE, reason: 'never_synced' },
      ],
    })
    expect(blockerMessage(report)).toBe('Cannot close through 2026-10-15T00:00:00.000Z: 4 watched account(s) not synced through the close.')
  })

  it('counts decided movements of the period with no journal entry', async () => {
    const { store } = books()
    const { inserted } = await store.transaction((tx) => tx.insertMovements([
      movement({ occurredAt: day(5) }),
      movement({ occurredAt: day(6) }),
      movement({ occurredAt: day(20) }),
    ]))
    await store.transaction(async (tx) => {
      for (const m of inserted) await tx.setDisposition(T, m.id, 'ignored', 'test')
    })
    const report = await checkPeriod({ store, tenantId: T, through: THROUGH })
    expect(report.unpostedMovements).toEqual({ count: 2, ids: [inserted[0]!.id, inserted[1]!.id] })
    expect(report.pendingMovements.count).toBe(0)
    expect(blockerMessage(report)).toBe('Cannot close through 2026-10-15T00:00:00.000Z: 2 decided movement(s) with no journal entry.')
    // Once posted, they no longer block.
    await postJournal({ store, tenantId: T })
    expect((await checkPeriod({ store, tenantId: T, through: THROUGH })).unpostedMovements.count).toBe(0)
  })

  it('warns of money sitting in unapplied and unexplained accounts by the close, per asset and role', async () => {
    const { store } = books()
    await store.transaction((tx) => tx.insertMovements([
      movement({ amount: usdc('10'), occurredAt: day(5) }),
      movement({ amount: usdc('2.5'), occurredAt: day(6) }),
      movement({ direction: 'debit', amount: usdc('4'), counterparty: OUTSIDE, occurredAt: day(7) }),
      movement({ amount: Money.parse('3', NATIVE), occurredAt: day(7) }),
      movement({ direction: 'debit', amount: Money.parse('1', NATIVE), counterparty: OUTSIDE, occurredAt: day(7) }),
      // After the close: not counted.
      movement({ amount: usdc('100'), occurredAt: day(20) }),
    ]))
    await reconcile({ store, tenantId: T })
    const report = await checkPeriod({ store, tenantId: T, through: THROUGH })
    const expected = [
      { role: 'unapplied', asset: USDC, amount: '12.5000000' },
      { role: 'unexplained', asset: USDC, amount: '4.0000000' },
      { role: 'unapplied', asset: NATIVE, amount: '3.0000000' },
      { role: 'unexplained', asset: NATIVE, amount: '1.0000000' },
    ].sort((a, b) => (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : a.role < b.role ? -1 : 1))
    expect(report.openMoney).toEqual(expected)
  })

  it('nets open money by side, so money applied or explained later is no longer open', async () => {
    const { store, setClock } = books()
    const { inserted } = await store.transaction((tx) => tx.insertMovements([
      movement({ amount: usdc('7'), occurredAt: day(5) }),
      movement({ amount: usdc('5'), occurredAt: day(5) }),
      movement({ direction: 'debit', amount: usdc('4'), counterparty: OUTSIDE, occurredAt: day(6) }),
      movement({ direction: 'debit', amount: Money.parse('1', NATIVE), counterparty: OUTSIDE, occurredAt: day(7) }),
    ]))
    await reconcile({ store, tenantId: T })
    const invoice = await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'INV-3', account: A, amount: usdc('7') }))

    // Later, inside the period, a person applies the 7 and explains the 4.
    setClock(day(10))
    await applyMovement({ store, tenantId: T, movementId: inserted[0]!.id, allocations: [{ expectationId: invoice.id }], note: 'paid INV-3' })
    await ignoreMovement({ store, tenantId: T, movementId: inserted[2]!.id, reason: 'bank charge' })
    const unapplied = (await store.listJournalEntries({ tenantId: T })).flatMap((e) => e.lines.filter((l) => l.role === 'unapplied'))
    expect(unapplied.map((l) => `${l.side} ${l.amount.toString()}`).sort()).toEqual(['credit 5.0000000', 'credit 7.0000000', 'debit 7.0000000'])

    const report = await checkPeriod({ store, tenantId: T, through: THROUGH })
    expect(report.openMoney).toEqual([
      { role: 'unapplied', asset: USDC, amount: '5.0000000' },
      { role: 'unexplained', asset: NATIVE, amount: '1.0000000' },
    ])
  })

  it('reads every page of a long journal for posted movements and open money', async () => {
    const { store } = books()
    await store.transaction(async (tx) => {
      for (let i = 0; i < 501; i += 1) {
        await tx.postJournalEntry({
          tenantId: T, kind: 'manual', effectiveAt: day(5), description: `adjustment ${i}`,
          lines: [
            { account: 'expenses:misc', role: 'other', side: 'debit', amount: usdc('1') },
            { account: 'liabilities:accrued', role: 'other', side: 'credit', amount: usdc('1') },
          ],
        })
      }
      await tx.insertMovements([movement({ occurredAt: day(5) })])
    })
    await reconcile({ store, tenantId: T })
    const report = await checkPeriod({ store, tenantId: T, through: THROUGH })
    expect(report.unpostedMovements.count).toBe(0)
    expect(report.openMoney).toEqual([{ role: 'unapplied', asset: USDC, amount: '10.0000000' }])
  })

  it('formats open money in an asset with no decimals', async () => {
    const { store } = books()
    await store.transaction((tx) => tx.insertMovements([movement({ amount: Money.fromRaw(42n, USDC, 0) })]))
    await reconcile({ store, tenantId: T })
    expect((await checkPeriod({ store, tenantId: T, through: THROUGH })).openMoney).toEqual([{ role: 'unapplied', asset: USDC, amount: '42' }])
  })
})

describe('blockerMessage', () => {
  it('lists every kind of blocker in order', () => {
    const report: PeriodCheckReport = {
      tenantId: T,
      through: THROUGH,
      ok: false,
      pendingMovements: { count: 1, ids: ['m1'] },
      openExceptions: { count: 2, ids: ['x1', 'x2'] },
      syncBehind: { count: 3, accounts: [] },
      unpostedMovements: { count: 4, ids: [] },
      openMoney: [],
    }
    expect(blockerMessage(report)).toBe(
      'Cannot close through 2026-10-15T00:00:00.000Z: 1 pending movement(s); 2 open exception(s); ' +
        '3 watched account(s) not synced through the close; 4 decided movement(s) with no journal entry.',
    )
    expect(blockerCounts(report)).toEqual({ pendingMovements: 1, openExceptions: 2, syncBehindAccounts: 3, unpostedMovements: 4 })
  })
})
