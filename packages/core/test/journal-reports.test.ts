/**
 * The journal reports (issues #56, #57, #210, #217, #218, #219): trial balance
 * by dimension and with consolidation edge cases, the account ledger, the
 * balance sheet, the income statement for a period, and report changes.
 */
import { describe, expect, it } from 'vitest'
import type { JournalEntry, LineRole, NewJournalLine } from '../src/index.js'
import {
  MemoryStore,
  Money,
  NATIVE,
  UnclassifiedAccountError,
  ValidationError,
  accountLedger,
  accountLedgerJson,
  asset,
  balanceSheet,
  balanceSheetJson,
  classifyAccounts,
  incomeStatement,
  incomeStatementJson,
  reportChanges,
  reportChangesJson,
  trialBalance,
  trialBalanceJson,
} from '../src/index.js'

const T = 'reports'
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)
const xlm = (v: string) => Money.parse(v, NATIVE)
const day = (d: number) => new Date(Date.UTC(2026, 9, d))

function line(account: string, side: 'debit' | 'credit', amount: Money, over: Partial<NewJournalLine> = {}): NewJournalLine {
  return { account, role: 'other', side, amount, expectationId: null, exceptionId: null, ...over }
}

/** A store whose clock can be moved, so entries get distinct `postedAt` times. */
function books() {
  let clock = day(1)
  const store = new MemoryStore({ now: () => clock })
  const post = (effectiveAt: Date, lines: readonly NewJournalLine[], description = 'manual', movementId: string | null = null): Promise<JournalEntry> =>
    store.transaction((tx) => tx.postJournalEntry({
      tenantId: T, kind: movementId === null ? 'manual' : 'initial', effectiveAt, description, lines,
      ...(movementId === null ? {} : { movementId, postingNo: 1 }),
    }))
  return { store, post, setClock: (d: Date) => { clock = d } }
}

async function entities(store: MemoryStore, ...ids: string[]) {
  await store.transaction(async (tx) => {
    for (const id of ids) await tx.insertEntity({ tenantId: T, id, name: id })
  })
}

describe('trialBalance by dimension', () => {
  it('splits each account by the dimension value, with lines that have none in their own row', async () => {
    const { store, post } = books()
    await post(day(5), [
      line('assets:bank', 'debit', usdc('5'), { dimensions: { project: 'apollo' } }),
      line('income:sales', 'credit', usdc('5'), { dimensions: { project: 'apollo' } }),
    ])
    await post(day(6), [
      line('assets:bank', 'debit', usdc('3'), { dimensions: { project: 'zeus', region: 'eu' } }),
      line('income:sales', 'credit', usdc('3')),
    ])
    await post(day(7), [
      line('assets:bank', 'debit', usdc('1'), { dimensions: { project: 'apollo' } }),
      line('income:sales', 'credit', usdc('1'), { dimensions: { project: 'apollo' } }),
    ])
    const report = await trialBalance({ store, tenantId: T, by: 'project' })
    expect(report.lines.map((l) => [l.account, l.dimension, l.totalDebits, l.totalCredits, l.netBalance])).toEqual([
      ['assets:bank', 'apollo', 60_000_000n, 0n, 60_000_000n],
      ['assets:bank', 'zeus', 30_000_000n, 0n, 30_000_000n],
      ['income:sales', null, 0n, 30_000_000n, -30_000_000n],
      ['income:sales', 'apollo', 0n, 60_000_000n, -60_000_000n],
    ])
    expect(report.balanced).toBe(true)
    expect(trialBalanceJson(report, { by: 'project' }).lines).toEqual([
      { account: 'assets:bank', dimension: 'apollo', asset: USDC, totalDebits: '6.0000000', totalCredits: '0.0000000', netBalance: '6.0000000' },
      { account: 'assets:bank', dimension: 'zeus', asset: USDC, totalDebits: '3.0000000', totalCredits: '0.0000000', netBalance: '3.0000000' },
      { account: 'income:sales', dimension: '', asset: USDC, totalDebits: '0.0000000', totalCredits: '3.0000000', netBalance: '-3.0000000' },
      { account: 'income:sales', dimension: 'apollo', asset: USDC, totalDebits: '0.0000000', totalCredits: '6.0000000', netBalance: '-6.0000000' },
    ])
    // Without `by`, the rows have no dimension at all.
    const plain = await trialBalance({ store, tenantId: T })
    expect(plain.lines.map((l) => [l.account, l.netBalance, 'dimension' in l])).toEqual([
      ['assets:bank', 90_000_000n, false],
      ['income:sales', -90_000_000n, false],
    ])
    expect(trialBalanceJson(plain).lines.every((l) => !('dimension' in l))).toBe(true)
  })

  it('refuses a consolidated report split by a dimension', async () => {
    const { store } = books()
    await expect(trialBalance({ store, tenantId: T, by: 'project', consolidated: true })).rejects.toThrow(
      'a consolidated report cannot also be split by a dimension.',
    )
    await expect(trialBalance({ store, tenantId: T, by: 'project', consolidated: true })).rejects.toBeInstanceOf(ValidationError)
  })
})

describe('trialBalance consolidation', () => {
  const due = (account: string, role: LineRole, side: 'debit' | 'credit', v: string) => line(account, side, usdc(v), { role })
  let m = 0
  /** Due roles belong to a movement's entry, so each entry gets a USDC movement of its own. */
  async function movementEntry(b: ReturnType<typeof books>, lines: readonly NewJournalLine[]) {
    m += 1
    const { inserted } = await b.store.transaction((tx) => tx.insertMovements([{
      tenantId: T, network: 'testnet', source: 'horizon', externalId: `due-${m}`, account: `G${'A'.repeat(55)}`,
      direction: 'credit', kind: 'transfer', amount: usdc('1'), ledger: m, occurredAt: day(5),
    }]))
    return b.post(day(5), lines, `due ${m}`, inserted[0]!.id)
  }

  it('removes only what both sides state when the due-to side is larger', async () => {
    const b = books()
    const { store } = b
    await movementEntry(b, [due('assets:due-from-b', 'due_from', 'debit', '6'), line('assets:cash-a', 'credit', usdc('6'))])
    await movementEntry(b, [line('assets:cash-b', 'debit', usdc('10')), due('liabilities:due-to-a', 'due_to', 'credit', '10')])
    const report = await trialBalance({ store, tenantId: T, consolidated: true })
    expect(report.eliminations).toEqual([
      { account: 'assets:due-from-b', asset: USDC, role: 'due_from', decimals: 7, removed: 60_000_000n },
      { account: 'liabilities:due-to-a', asset: USDC, role: 'due_to', decimals: 7, removed: 60_000_000n },
    ])
    const net = new Map(report.lines.map((l) => [l.account, l.netBalance]))
    expect(net.get('assets:due-from-b')).toBe(0n)
    expect(net.get('liabilities:due-to-a')).toBe(-40_000_000n)
  })

  it('skips slots on the wrong side and stops once the matched amount is used up', async () => {
    const b = books()
    const { store } = b
    await movementEntry(b, [due('assets:due-from-a', 'due_from', 'credit', '2'), line('assets:cash', 'debit', usdc('2'))])
    await movementEntry(b, [due('assets:due-from-b', 'due_from', 'debit', '5'), line('assets:cash', 'credit', usdc('5'))])
    await movementEntry(b, [due('assets:due-from-c', 'due_from', 'debit', '5'), line('assets:cash', 'credit', usdc('5'))])
    await movementEntry(b, [line('assets:cash', 'debit', usdc('4')), due('liabilities:due-to-x', 'due_to', 'credit', '4')])
    await movementEntry(b, [due('liabilities:due-to-w', 'due_to', 'debit', '1'), line('assets:cash', 'credit', usdc('1'))])
    // due_from states 8, due_to states 3: 3 is removed from each side.
    const report = await trialBalance({ store, tenantId: T, consolidated: true })
    expect(report.eliminations.map((e) => [e.account, e.role, e.removed])).toEqual([
      ['assets:due-from-b', 'due_from', 30_000_000n],
      ['liabilities:due-to-x', 'due_to', 30_000_000n],
    ])
    expect(report.balanced).toBe(true)
  })

  it('removes nothing when only one side states an amount', async () => {
    const b = books()
    const { store } = b
    await movementEntry(b, [due('assets:due-from-b', 'due_from', 'debit', '6'), line('assets:cash', 'credit', usdc('6'))])
    const report = await trialBalance({ store, tenantId: T, consolidated: true })
    expect(report.consolidated).toBe(true)
    expect(report.eliminations).toEqual([])
    expect(report.lines.find((l) => l.account === 'assets:due-from-b')!.netBalance).toBe(60_000_000n)
  })
})

describe('trialBalance and reportChanges over many entries', () => {
  it('read every page of a journal longer than one page', async () => {
    const { store, setClock } = books()
    await store.transaction(async (tx) => {
      for (let i = 0; i < 501; i += 1) {
        await tx.postJournalEntry({
          tenantId: T, kind: 'manual', effectiveAt: day(5), description: `fee ${i}`,
          lines: [line('expenses:fees', 'debit', xlm('1')), line('assets:wallet', 'credit', xlm('1'))],
        })
      }
    })
    const tb = await trialBalance({ store, tenantId: T })
    expect(tb.lines.map((l) => [l.account, l.netBalance])).toEqual([
      ['assets:wallet', -5_010_000_000n],
      ['expenses:fees', 5_010_000_000n],
    ])
    setClock(day(2))
    const changes = await reportChanges({ store, tenantId: T, knownAt: day(1) })
    expect(changes.entries).toHaveLength(501)
    expect(changes.entries.at(-1)!.description).toBe('fee 500')
  })
})

describe('accountLedger', () => {
  it('opens with the balance before `from`, ignoring other accounts and assets, and runs to `to`', async () => {
    const { store, post } = books()
    await post(day(2), [line('assets:bank', 'debit', usdc('10')), line('equity:capital', 'credit', usdc('10'))], 'capital')
    await post(day(3), [line('assets:bank', 'debit', xlm('7')), line('equity:capital', 'credit', xlm('7'))], 'capital in XLM')
    await post(day(5), [line('expenses:rent', 'debit', usdc('4')), line('assets:bank', 'credit', usdc('4'))], 'rent')
    await post(day(6), [line('assets:bank', 'debit', usdc('1')), line('income:sales', 'credit', usdc('1'))], 'sale')
    await post(day(9), [line('assets:bank', 'debit', usdc('100')), line('income:sales', 'credit', usdc('100'))], 'after')

    const ledger = await accountLedger({ store, tenantId: T, account: 'assets:bank', asset: USDC, from: day(4), to: day(9) })
    expect(ledger).toMatchObject({ account: 'assets:bank', asset: USDC, decimals: 7, openingBalance: 100_000_000n, closingBalance: 70_000_000n })
    expect(ledger.lines.map((l) => [l.description, l.side, l.amount, l.runningBalance, l.movementId, l.txHash])).toEqual([
      ['rent', 'credit', usdc('4'), 60_000_000n, null, null],
      ['sale', 'debit', usdc('1'), 70_000_000n, null, null],
    ])
    const json = accountLedgerJson(ledger)
    expect(json).toMatchObject({ openingBalance: '10.0000000', closingBalance: '7.0000000' })
    expect(json.lines.map((l) => [l.description, l.side, l.amount, l.asset, l.runningBalance, l.effectiveAt])).toEqual([
      ['rent', 'credit', '4.0000000', USDC, '6.0000000', day(5).toISOString()],
      ['sale', 'debit', '1.0000000', USDC, '7.0000000', day(6).toISOString()],
    ])
  })

  it('takes decimals from the opening lines and reports Stellar decimals for an account with no lines', async () => {
    const { store, post } = books()
    await post(day(2), [line('assets:bank', 'debit', Money.fromRaw(1234n, USDC, 2)), line('equity:capital', 'credit', Money.fromRaw(1234n, USDC, 2))])
    const opened = await accountLedger({ store, tenantId: T, account: 'assets:bank', asset: USDC, from: day(4) })
    expect(opened).toMatchObject({ decimals: 2, openingBalance: 1234n, closingBalance: 1234n, lines: [] })
    expect(accountLedgerJson(opened)).toMatchObject({ openingBalance: '12.34', closingBalance: '12.34', lines: [] })
    const empty = await accountLedger({ store, tenantId: T, account: 'assets:nothing', asset: USDC })
    expect(empty).toEqual({ account: 'assets:nothing', asset: USDC, decimals: 7, openingBalance: 0n, lines: [], closingBalance: 0n })
  })

  it("shows only the entity's lines, as known at an instant", async () => {
    const { store, post, setClock } = books()
    await entities(store, 'east', 'west')
    await post(day(2), [
      line('assets:bank', 'debit', usdc('10'), { entityId: 'east' }),
      line('assets:bank', 'debit', usdc('99'), { entityId: 'west' }),
      line('equity:capital', 'credit', usdc('109')),
    ], 'shared')
    setClock(day(10))
    await post(day(3), [line('assets:bank', 'debit', usdc('5'), { entityId: 'east' }), line('equity:capital', 'credit', usdc('5'), { entityId: 'east' })], 'late')

    const east = await accountLedger({ store, tenantId: T, entityId: 'east', account: 'assets:bank', asset: USDC, from: day(3) })
    expect(east.openingBalance).toBe(100_000_000n)
    expect(east.lines.map((l) => [l.description, l.runningBalance])).toEqual([['late', 150_000_000n]])

    const knownEarly = await accountLedger({ store, tenantId: T, entityId: 'east', account: 'assets:bank', asset: USDC, knownAt: day(5) })
    expect(knownEarly.lines.map((l) => [l.description, l.amount])).toEqual([['shared', usdc('10')]])
    expect(knownEarly.closingBalance).toBe(100_000_000n)
  })

  it("gives a movement's entries the movement's transaction hash, or null when it has none", async () => {
    const { store, post } = books()
    const { inserted } = await store.transaction((tx) => tx.insertMovements([
      { tenantId: T, network: 'testnet', source: 'horizon', externalId: 'with-hash', account: `G${'A'.repeat(55)}`, direction: 'credit', kind: 'transfer', amount: usdc('2'), ledger: 1, occurredAt: day(5), txHash: 'ab'.repeat(32) },
      { tenantId: T, network: 'testnet', source: 'horizon', externalId: 'no-hash', account: `G${'A'.repeat(55)}`, direction: 'credit', kind: 'transfer', amount: usdc('3'), ledger: 2, occurredAt: day(6) },
    ]))
    await post(day(5), [line('assets:wallet', 'debit', usdc('2')), line('liabilities:unapplied', 'credit', usdc('2'))], 'hashed', inserted[0]!.id)
    await post(day(6), [line('assets:wallet', 'debit', usdc('3')), line('liabilities:unapplied', 'credit', usdc('3'))], 'unhashed', inserted[1]!.id)
    const ledger = await accountLedger({ store, tenantId: T, account: 'assets:wallet', asset: USDC })
    expect(ledger.lines.map((l) => [l.description, l.movementId, l.txHash])).toEqual([
      ['hashed', inserted[0]!.id, 'ab'.repeat(32)],
      ['unhashed', inserted[1]!.id, null],
    ])
  })
})

describe('balanceSheet', () => {
  it('keeps the payable account apart and still balances it on the liability side', async () => {
    const { store, post } = books()
    await post(day(2), [line('assets:bank', 'debit', usdc('50')), line('equity:capital', 'credit', usdc('50'))])
    // A supplier was paid 20 against a bill: the payable shows the payment made (a debit balance).
    await post(day(3), [line('liabilities:payable', 'debit', usdc('20'), { role: 'payable' }), line('assets:bank', 'credit', usdc('20'))])
    await post(day(4), [line('assets:receivable', 'debit', usdc('8')), line('income:sales', 'credit', usdc('8'))])
    const bs = await balanceSheet({ store, tenantId: T })
    expect(bs.paymentsApplied).toEqual([
      { account: 'assets:receivable', role: 'receivable', kind: 'asset', asset: USDC, balance: 80_000_000n, decimals: 7 },
      { account: 'liabilities:payable', role: 'payable', kind: 'liability', asset: USDC, balance: 200_000_000n, decimals: 7 },
    ])
    expect(bs.sections.map((s) => [s.kind, s.accounts.map((a) => [a.account, a.balance])])).toEqual([
      ['asset', [['assets:bank', 300_000_000n]]],
      ['liability', []],
      ['equity', [['equity:capital', -500_000_000n]]],
    ])
    expect(bs.currentEarnings).toEqual([{ asset: USDC, amount: 80_000_000n, decimals: 7 }])
    expect(bs.balanced).toBe(true)
    expect(balanceSheetJson(bs).paymentsApplied.accounts).toEqual([
      { account: 'assets:receivable', role: 'receivable', kind: 'asset', asset: USDC, balance: '8.0000000' },
      { account: 'liabilities:payable', role: 'payable', kind: 'liability', asset: USDC, balance: '20.0000000' },
    ])
  })

  it('uses the chart and kinds given, folding a payable classified as an expense into earnings', async () => {
    const { store, post } = books()
    await post(day(2), [line('2000-bills', 'debit', usdc('20')), line('1000-bank', 'credit', usdc('20'))])
    const bs = await balanceSheet({
      store,
      tenantId: T,
      chart: { receivable: '1100-ar', payable: '2000-bills' },
      kindMap: { '2000-bills': 'expense', '1000-bank': 'asset' },
    })
    expect(bs.paymentsApplied).toEqual([])
    expect(bs.currentEarnings).toEqual([{ asset: USDC, amount: -200_000_000n, decimals: 7 }])
    expect(bs.sections[0]!.accounts.map((a) => [a.account, a.balance])).toEqual([['1000-bank', -200_000_000n]])
    expect(bs.balanced).toBe(true)
  })

  it('reports as of a date and as known at an instant', async () => {
    const { store, post, setClock } = books()
    await post(day(2), [line('assets:bank', 'debit', usdc('50')), line('equity:capital', 'credit', usdc('50'))])
    setClock(day(10))
    await post(day(3), [line('assets:bank', 'debit', usdc('5')), line('equity:capital', 'credit', usdc('5'))])
    await post(day(8), [line('assets:bank', 'debit', usdc('1')), line('equity:capital', 'credit', usdc('1'))])
    const bank = async (o: { asOf?: Date; knownAt?: Date }) =>
      (await balanceSheet({ store, tenantId: T, ...o })).sections[0]!.accounts[0]!.balance
    expect(await bank({})).toBe(560_000_000n)
    expect(await bank({ asOf: day(5) })).toBe(550_000_000n)
    expect(await bank({ knownAt: day(5) })).toBe(500_000_000n)
    const json = balanceSheetJson(await balanceSheet({ store, tenantId: T, asOf: day(5) }))
    expect(json.asOf).toBe(day(5).toISOString())
  })
})

describe('incomeStatement', () => {
  async function trading() {
    const b = books()
    await entities(b.store, 'east')
    await b.post(day(2), [line('assets:bank', 'debit', usdc('10'), { entityId: 'east' }), line('income:sales', 'credit', usdc('10'), { entityId: 'east' })], 'old sale')
    await b.post(day(5), [line('assets:bank', 'debit', usdc('7')), line('income:sales', 'credit', usdc('7'))], 'sale')
    await b.post(day(6), [line('assets:bank', 'debit', usdc('3'), { entityId: 'east' }), line('income:services', 'credit', usdc('3'), { entityId: 'east' })], 'service')
    await b.post(day(6), [line('expenses:rent', 'debit', usdc('4'), { entityId: 'east' }), line('assets:bank', 'credit', usdc('4'), { entityId: 'east' })], 'rent')
    await b.post(day(7), [line('assets:bank', 'debit', xlm('2')), line('income:sales', 'credit', xlm('2'))], 'xlm sale')
    return b
  }

  it('nets income and expenses over the period only, per asset', async () => {
    const { store } = await trading()
    const stmt = await incomeStatement({ store, tenantId: T, from: day(4), to: day(7) })
    expect(stmt.from).toEqual(day(4))
    expect(stmt.to).toEqual(day(7))
    expect(stmt.lines.map((l) => [l.kind, l.account, l.asset, l.amount])).toEqual([
      ['expense', 'expenses:rent', USDC, 40_000_000n],
      ['income', 'income:sales', USDC, 70_000_000n],
      ['income', 'income:services', USDC, 30_000_000n],
    ])
    expect(stmt.netResult).toEqual([{ asset: USDC, amount: 60_000_000n, decimals: 7 }])
    expect(incomeStatementJson(stmt)).toEqual({
      from: day(4).toISOString(),
      to: day(7).toISOString(),
      netResult: [{ asset: USDC, amount: '6.0000000' }],
      lines: [
        { account: 'expenses:rent', kind: 'expense', asset: USDC, amount: '4.0000000' },
        { account: 'income:sales', kind: 'income', asset: USDC, amount: '7.0000000' },
        { account: 'income:services', kind: 'income', asset: USDC, amount: '3.0000000' },
      ],
    })
  })

  it('sorts accounts in several assets and keeps one net result per asset', async () => {
    const { store } = await trading()
    const stmt = await incomeStatement({ store, tenantId: T })
    expect(stmt.lines.filter((l) => l.account === 'income:sales').map((l) => [l.asset, l.amount])).toEqual(
      [[NATIVE, 20_000_000n], [USDC, 170_000_000n]].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    )
    expect(stmt.netResult.map((r) => [r.asset, r.amount])).toEqual(
      [[NATIVE, 20_000_000n], [USDC, 160_000_000n]].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    )
    expect(incomeStatementJson(stmt)).toMatchObject({ from: null, to: null })
  })

  it('limits a period to one entity and to what was known at an instant', async () => {
    const { store, post, setClock } = await trading()
    setClock(day(20))
    await post(day(6), [line('assets:bank', 'debit', usdc('50'), { entityId: 'east' }), line('income:sales', 'credit', usdc('50'), { entityId: 'east' })], 'late')
    const east = await incomeStatement({ store, tenantId: T, entityId: 'east', from: day(4) })
    expect(east.lines.map((l) => [l.account, l.amount])).toEqual([
      ['expenses:rent', 40_000_000n],
      ['income:sales', 500_000_000n],
      ['income:services', 30_000_000n],
    ])
    const known = await incomeStatement({ store, tenantId: T, entityId: 'east', from: day(4), knownAt: day(10) })
    // The old sale before `from` is netted out to zero for the period.
    expect(known.lines.map((l) => [l.account, l.amount])).toEqual([
      ['expenses:rent', 40_000_000n],
      ['income:sales', 0n],
      ['income:services', 30_000_000n],
    ])
    expect(known.netResult).toEqual([{ asset: USDC, amount: -10_000_000n, decimals: 7 }])
  })
})

describe('reportChanges', () => {
  it("lists only the entity's effects of entries posted between two instants, netting lines on one account", async () => {
    const { store, post, setClock } = books()
    await entities(store, 'east', 'west')
    await post(day(2), [line('assets:bank', 'debit', usdc('1'), { entityId: 'east' }), line('equity:capital', 'credit', usdc('1'), { entityId: 'east' })], 'before')
    setClock(day(10))
    const late = await post(day(3), [
      line('assets:bank', 'debit', usdc('2'), { entityId: 'east' }),
      line('assets:bank', 'debit', usdc('3'), { entityId: 'east' }),
      line('equity:capital', 'credit', usdc('5'), { entityId: 'east' }),
      line('assets:bank', 'debit', usdc('9'), { entityId: 'west' }),
      line('equity:capital', 'credit', usdc('9'), { entityId: 'west' }),
    ], 'late')
    await post(day(4), [line('assets:bank', 'debit', usdc('4'), { entityId: 'west' }), line('equity:capital', 'credit', usdc('4'), { entityId: 'west' })], 'west only')

    const changes = await reportChanges({ store, tenantId: T, entityId: 'east', knownAtBefore: day(5), knownAt: day(10) })
    expect(changes.knownAtBefore).toEqual(day(5))
    expect(changes.entries.map((e) => [e.id, e.description, e.effects])).toEqual([
      [late.id, 'late', [
        { account: 'assets:bank', asset: USDC, decimals: 7, amount: 50_000_000n },
        { account: 'equity:capital', asset: USDC, decimals: 7, amount: -50_000_000n },
      ]],
    ])
    expect(changes.entries[0]!.accountEffects).toEqual({ [`assets:bank\0${USDC}`]: 50_000_000n, [`equity:capital\0${USDC}`]: -50_000_000n })
    expect(reportChangesJson(changes).entries[0]!.effects).toEqual([
      { account: 'assets:bank', asset: USDC, amount: '5.0000000' },
      { account: 'equity:capital', asset: USDC, amount: '-5.0000000' },
    ])
    // Everyone's entries up to an effective date.
    const all = await reportChanges({ store, tenantId: T, knownAt: day(10), asOf: day(4) })
    expect(all.entries.map((e) => e.description)).toEqual(['before', 'late'])
    expect(all.entries[1]!.effects.find((e) => e.account === 'assets:bank')!.amount).toBe(140_000_000n)
  })
})

describe('classifyAccounts', () => {
  it('names a single unclassified code in the singular, and every one in the plural', () => {
    expect(() => classifyAccounts(['assets:bank', '9999-odd'])).toThrow(/^Account code "9999-odd" cannot be classified/)
    let caught: unknown
    try {
      classifyAccounts(['zz', 'aa', 'zz', 'assets:bank'])
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(UnclassifiedAccountError)
    expect((caught as UnclassifiedAccountError).codes).toEqual(['aa', 'zz'])
    expect((caught as Error).message).toMatch(/^Account codes "aa", "zz" cannot be classified/)
  })
})
