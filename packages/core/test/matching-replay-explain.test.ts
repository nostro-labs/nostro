/**
 * `explainMovement()` and `replayDecisions()`: re-running recorded decisions
 * with today's engine or other strategies, without writing anything.
 */
import { describe, expect, it } from 'vitest'
import type { MatchStrategy, NewMovement } from '../src/index.js'
import { MemoryStore, Money, NATIVE, applyMovement, asset, explainMovement, reconcile, replayDecisions } from '../src/index.js'

const T = 'replaying'
const ACCOUNT = `G${'A'.repeat(55)}`
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)
const day = (d: number) => new Date(Date.UTC(2026, 9, d))

let n = 0
function payment(over: Partial<NewMovement> = {}): NewMovement {
  n += 1
  return {
    tenantId: T,
    network: 'testnet',
    source: 'horizon',
    externalId: `rp-${n}`,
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

/** A custom strategy that scores each reference from a table, and says nothing for the rest. */
function scoring(table: Readonly<Record<string, number>>): MatchStrategy {
  return {
    name: 'pick_reference',
    family: 'identifier',
    evaluate(_movement, { expectation }) {
      const score = table[expectation.reference]
      if (score === undefined) return null
      return { strategy: 'pick_reference', family: 'identifier', score, reason: `scored ${expectation.reference}` }
    },
  }
}
/** Strongly INV-1 (the recorded answer) or strongly INV-2; both stay recorded candidates. */
const FIRST = scoring({ 'INV-1': 0.95, 'INV-2': 0.1 })
const SECOND = scoring({ 'INV-1': 0.1, 'INV-2': 0.95 })
const NEITHER = scoring({})

/** Two equal invoices and one payment decided by the custom strategy, which picked INV-1. */
async function picked() {
  let clock = day(6)
  const store = new MemoryStore({ now: () => clock })
  const [inv1, inv2] = await store.transaction(async (tx) => [
    await tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('10') }),
    await tx.insertExpectation({ tenantId: T, reference: 'INV-2', account: ACCOUNT, amount: usdc('10') }),
  ])
  const [m] = (await store.transaction((tx) => tx.insertMovements([payment()]))).inserted
  await reconcile({ store, tenantId: T, strategies: [FIRST] })
  return { store, inv1: inv1!, inv2: inv2!, movement: m!, setClock: (d: Date) => { clock = d } }
}

describe('explainMovement', () => {
  it('cannot replay a movement that was never decided', async () => {
    const store = new MemoryStore()
    expect(await explainMovement({ store, tenantId: T, movementId: 'nope' })).toEqual({
      movementId: 'nope',
      status: 'unreplayable',
      engineVersion: expect.any(String),
      recordedEngineVersion: 'unknown',
      recorded: null,
      current: null,
      reason: 'no recorded decision for this movement',
    })
  })

  it('agrees on an ignored network fee', async () => {
    const store = new MemoryStore({ now: () => day(6) })
    const [fee] = (await store.transaction((tx) => tx.insertMovements([payment({ kind: 'fee', direction: 'debit', amount: Money.fromRaw(100n, NATIVE) })]))).inserted
    await reconcile({ store, tenantId: T })
    const report = await explainMovement({ store, tenantId: T, movementId: fee!.id })
    expect(report.status).toBe('agree')
    expect(report.reason).toBeNull()
    expect(report.recorded).toMatchObject({ outcome: 'ignore', reason: 'network fee: posted to expense, never matched' })
    expect(report.current).toEqual(report.recorded)
  })

  it('needs the custom strategies a decision used', async () => {
    const { store, inv1, movement } = await picked()
    expect((await store.getMovement(T, movement.id))!.disposition).toBe('allocated')
    const without = await explainMovement({ store, tenantId: T, movementId: movement.id })
    expect(without).toMatchObject({ status: 'unreplayable', current: null, reason: 'the strategies used for this decision are not available' })
    expect(without.recorded).toMatchObject({ outcome: 'allocate', expectationId: inv1.id })

    const same = await explainMovement({ store, tenantId: T, movementId: movement.id, strategies: [FIRST] })
    expect(same).toMatchObject({ status: 'agree', reason: null })
  })

  it('says when the strategy now decides differently', async () => {
    const { store, inv2, movement } = await picked()
    const other = await explainMovement({ store, tenantId: T, movementId: movement.id, strategies: [SECOND] })
    expect(other.status).toBe('disagree')
    expect(other.reason).toBe('the current engine would decide this movement differently')
    expect(other.current).toMatchObject({ outcome: 'allocate', expectationId: inv2.id })
  })
})

describe('replayDecisions', () => {
  it('replays nothing when there are no decisions in the range', async () => {
    const { store } = await picked()
    const empty = await replayDecisions({ store, tenantId: T, from: new Date(Date.UTC(2030, 0, 1)), strategies: [FIRST] })
    expect(empty).toMatchObject({ replayed: 0, unchanged: 0, truncated: false, rows: [] })
  })

  it('selects decisions by when they were made', async () => {
    const { store, movement } = await picked()
    // Recorded decisions carry the real decision time, so a window around now finds it and one before does not.
    const now = Date.now()
    const around = await replayDecisions({
      store, tenantId: T, strategies: [FIRST], from: new Date(now - 3_600_000), to: new Date(now + 3_600_000),
    })
    expect(around.rows.map((r) => [r.movementId, r.change])).toEqual([[movement.id, 'none']])
    expect(around.unchanged).toBe(1)
    const before = await replayDecisions({ store, tenantId: T, strategies: [FIRST], to: new Date(now - 3_600_000) })
    expect(before.replayed).toBe(0)
  })

  it('reports a different expectation, and a payment that would go to a person', async () => {
    const { store, inv2 } = await picked()
    const elsewhere = await replayDecisions({ store, tenantId: T, strategies: [SECOND] })
    expect(elsewhere).toMatchObject({ replayed: 1, wouldChangeExpectation: 1, unchanged: 0 })
    expect(elsewhere.rows[0]).toMatchObject({ change: 'would_change_expectation', proposed: { outcome: 'allocate', expectationId: inv2.id }, laterManual: null })

    const nowhere = await replayDecisions({ store, tenantId: T, strategies: [NEITHER] })
    expect(nowhere).toMatchObject({ replayed: 1, wouldGoToPerson: 1 })
    expect(nowhere.rows[0]!.change).toBe('would_go_to_person')
  })

  it("compares with a person's later manual answer, taking the first manual allocation", async () => {
    // Decisions are stamped with the wall clock, so the store keeps the wall clock too.
    const store = new MemoryStore()
    const [inv1, inv2] = await store.transaction(async (tx) => [
      await tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('5') }),
      await tx.insertExpectation({ tenantId: T, reference: 'INV-2', account: ACCOUNT, amount: usdc('5') }),
    ])
    // Both score too low to settle, so it waits for a person, who splits it over both invoices.
    const [m] = (await store.transaction((tx) => tx.insertMovements([payment()]))).inserted
    await reconcile({ store, tenantId: T, strategies: [scoring({ 'INV-1': 0.3, 'INV-2': 0.3 })] })
    expect((await store.getMovement(T, m!.id))!.disposition).toBe('exception')
    await applyMovement({ store, tenantId: T, movementId: m!.id, allocations: [{ expectationId: inv1!.id }, { expectationId: inv2!.id }], note: 'split by hand' })
    expect((await store.listAllocations({ tenantId: T, movementId: m!.id })).map((a) => a.strategy)).toEqual(['manual', 'manual'])

    const report = await replayDecisions({ store, tenantId: T, strategies: [SECOND] })
    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({ change: 'would_settle', laterManual: { expectationId: inv1!.id, agrees: false } })
    const agreeing = await replayDecisions({ store, tenantId: T, strategies: [FIRST] })
    expect(agreeing.rows[0]!.laterManual).toEqual({ expectationId: inv1!.id, agrees: true })
  })
})
