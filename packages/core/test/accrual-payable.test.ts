import { describe, expect, it } from 'vitest'
import { DEFAULT_CHART, MemoryStore, Money, NATIVE, ValidationError } from '../src/index.js'

const T = 't'
const A = `G${'A'.repeat(55)}`

async function accrued(store: MemoryStore, expectationId: string) {
  return store.listJournalEntries({ tenantId: T, expectationId })
}

/** Signed balance of one role on an expectation's accrual lines: debit positive. */
async function roleBalance(store: MemoryStore, expectationId: string, role: string) {
  return (await accrued(store, expectationId))
    .flatMap((entry) => entry.lines)
    .filter((line) => line.role === role)
    .reduce((sum, line) => sum + (line.side === 'debit' ? line.amount.raw : -line.amount.raw), 0n)
}

describe('accruals for money we owe', () => {
  it('books a payable against uncategorised expense, follows an amendment down and a cancellation to zero', async () => {
    const store = new MemoryStore()
    await store.transaction((tx) => tx.accrualSetMode(T, true))
    const bill = await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'BILL-1', account: A, direction: 'debit', amount: Money.parse('10', NATIVE) }),
    )

    const [first] = await accrued(store, bill.id)
    expect(first!.kind).toBe('accrual')
    expect(first!.description).toBe('Accrual for BILL-1')
    expect(first!.lines.map((l) => [l.role, l.account, l.side, l.amount.toString()])).toEqual([
      ['uncategorized_expense', DEFAULT_CHART.uncategorized_expense, 'debit', '10.0000000'],
      ['payable', DEFAULT_CHART.payable, 'credit', '10.0000000'],
    ])
    expect(await roleBalance(store, bill.id, 'payable')).toBe(-100_000_000n)

    await store.transaction((tx) => tx.amendExpectation(T, bill.id, { amount: Money.parse('4', NATIVE) }, 'discount'))
    const [, second] = await accrued(store, bill.id)
    expect(second!.lines.map((l) => [l.role, l.side, l.amount.toString()])).toEqual([
      ['uncategorized_expense', 'credit', '6.0000000'],
      ['payable', 'debit', '6.0000000'],
    ])
    expect(await roleBalance(store, bill.id, 'payable')).toBe(-40_000_000n)

    await store.transaction((tx) => tx.cancelExpectation(T, bill.id, 'withdrawn'))
    expect(await roleBalance(store, bill.id, 'payable')).toBe(0n)
    expect((await accrued(store, bill.id)).map((e) => e.postingNo)).toEqual([1, 2, 3])
  })

  it('posts nothing more when the accrual already matches the face amount', async () => {
    const store = new MemoryStore()
    await store.transaction((tx) => tx.accrualSetMode(T, true))
    const bill = await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'BILL-2', account: A, direction: 'debit', amount: Money.parse('3', NATIVE) }),
    )
    await store.postAccrualExpectation(bill.id, T, 'debit', Money.parse('3', NATIVE), 'BILL-2')
    expect(await accrued(store, bill.id)).toHaveLength(1)
  })

  it('refuses an accrual that does not describe the stored expectation', async () => {
    const store = new MemoryStore()
    const bill = await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'BILL-3', account: A, direction: 'debit', amount: Money.parse('3', NATIVE) }),
    )
    const attempts = [
      store.postAccrualExpectation('missing', T, 'debit', Money.parse('3', NATIVE), 'BILL-3'),
      store.postAccrualExpectation(bill.id, T, 'credit', Money.parse('3', NATIVE), 'BILL-3'),
      store.postAccrualExpectation(bill.id, T, 'debit', Money.parse('4', NATIVE), 'BILL-3'),
      store.postAccrualExpectation(bill.id, T, 'debit', Money.parse('3', NATIVE), 'BILL-4'),
    ]
    for (const attempt of attempts) {
      await expect(attempt).rejects.toThrow(ValidationError)
    }
    await expect(store.postAccrualExpectation(bill.id, T, 'debit', Money.parse('4', NATIVE), 'BILL-3')).rejects.toThrow(
      'accrual must match the stored expectation',
    )
    expect(await accrued(store, bill.id)).toHaveLength(0)
  })

  it('dates an accrual that falls in a closed period on the first open instant', async () => {
    const created = new Date('2026-10-01T00:00:00Z')
    const through = new Date('2026-10-31T23:59:59.999Z')
    const store = new MemoryStore({ now: () => created })
    const bill = await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'BILL-5', account: A, direction: 'debit', amount: Money.parse('2', NATIVE) }),
    )
    await store.transaction((tx) => tx.closeJournalPeriod(T, through, 'October'))
    await store.postAccrualExpectation(bill.id, T, 'debit', Money.parse('2', NATIVE), 'BILL-5')
    const [entry] = await accrued(store, bill.id)
    expect(entry!.effectiveAt.toISOString()).toBe('2026-11-01T00:00:00.000Z')
  })
})
