/**
 * Beancount export checks and the shared ledger-export helpers used by the
 * QuickBooks and Xero exports: which lines go out, reporting-currency
 * amounts, and splitting an export into files.
 */
import { describe, expect, it } from 'vitest'
import type { AssetId, JournalEntry, JournalLine, MovementValuation, NewJournalLine } from '../src/index.js'
import {
  MemoryStore,
  Money,
  NATIVE,
  asset,
  computeLineReportingAmounts,
  formatReportingAmount,
  journalBeancountRows,
  journalQuickBooksEntries,
  splitByEntry,
  validateLedgerExport,
  visibleLines,
} from '../src/index.js'

const T = 'formats'
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', ISSUER)
const usdc = (v: string) => Money.parse(v, USDC)
const xlm = (v: string) => Money.parse(v, NATIVE)
const USD = 'USD' as AssetId
const day = (d: number) => new Date(Date.UTC(2026, 9, d, 12))

async function collect(rows: AsyncIterable<string>): Promise<string> {
  let out = ''
  for await (const row of rows) out += row
  return out
}

function line(account: string, side: 'debit' | 'credit', amount: Money, over: Partial<NewJournalLine> = {}): NewJournalLine {
  return { account, role: 'other', side, amount, expectationId: null, exceptionId: null, ...over }
}

async function post(store: MemoryStore, effectiveAt: Date, lines: readonly NewJournalLine[], description = 'manual'): Promise<JournalEntry> {
  return store.transaction((tx) => tx.postJournalEntry({ tenantId: T, kind: 'manual', effectiveAt, description, lines }))
}

const MAP = { [USDC]: 'USDC', [NATIVE]: 'XLM' }

describe('journalBeancountRows', () => {
  it('refuses account codes Beancount cannot hold, before writing anything', async () => {
    for (const [code, message] of [
      ['assets:bank account', 'Account "assets:bank account" cannot be converted to a Beancount account.'],
      ['assets::bank', 'Account "assets::bank" cannot be converted to a Beancount account.'],
      ['revenue:sales', 'Account "revenue:sales" must start with Assets, Liabilities, Equity, Income or Expenses.'],
    ] as const) {
      const store = new MemoryStore()
      await post(store, day(5), [line('assets:bank', 'debit', usdc('1')), line(code, 'credit', usdc('1'))])
      const written: string[] = []
      const run = async () => {
        for await (const row of journalBeancountRows({ store, tenantId: T, commodityMap: MAP })) written.push(row)
      }
      await expect(run(), code).rejects.toThrow(message)
      expect(written).toEqual([])
    }
  })

  it('refuses two codes that become the same Beancount account', async () => {
    const store = new MemoryStore()
    await post(store, day(5), [line('assets:bank', 'debit', usdc('1')), line('assets:Bank', 'credit', usdc('1'))])
    await expect(collect(journalBeancountRows({ store, tenantId: T, commodityMap: MAP }))).rejects.toThrow(
      'Accounts "assets:bank" and "assets:Bank" map to the same Beancount account.',
    )
  })

  it('refuses a missing, lowercase or inherited commodity mapping', async () => {
    const store = new MemoryStore()
    await post(store, day(5), [line('assets:bank', 'debit', usdc('1')), line('income:sales', 'credit', usdc('1'))])
    const message = `No valid Beancount commodity mapping for asset ${JSON.stringify(USDC)}.`
    await expect(collect(journalBeancountRows({ store, tenantId: T, commodityMap: {} }))).rejects.toThrow(message)
    await expect(collect(journalBeancountRows({ store, tenantId: T, commodityMap: { [USDC]: 'usdc' } }))).rejects.toThrow(message)
    const inherited = Object.create({ [USDC]: 'USDC' }) as Record<string, string>
    await expect(collect(journalBeancountRows({ store, tenantId: T, commodityMap: inherited }))).rejects.toThrow(message)
  })

  it('refuses a dimension that is not a valid metadata key', async () => {
    const store = new MemoryStore()
    await expect(
      collect(journalBeancountRows({ store, tenantId: T, commodityMap: MAP, dimensions: ['Cost Centre'] })),
    ).rejects.toThrow('Dimension "Cost Centre" cannot be used as a Beancount metadata key.')
  })

  it('writes opens at the earliest date, signed amounts and non-empty dimensions, with no movement metadata for a manual entry', async () => {
    const store = new MemoryStore()
    await post(store, day(9), [
      line('assets:bank', 'debit', usdc('5'), { dimensions: { project: 'apollo' } }),
      line('income:sales', 'credit', usdc('5')),
    ], 'Later sale')
    await post(store, day(3), [line('assets:bank', 'debit', xlm('2')), line('equity:opening', 'credit', xlm('2'))], 'Opening "XLM"')
    const text = await collect(journalBeancountRows({ store, tenantId: T, commodityMap: MAP, dimensions: ['project', 'team'] }))
    expect(text).toBe(
      '2026-10-03 open Assets:Bank\n' +
        '2026-10-03 open Equity:Opening\n' +
        '2026-10-09 open Income:Sales\n' +
        '\n' +
        '2026-10-09 * "Later sale"\n' +
        '  Assets:Bank  5.0000000 USDC\n' +
        '    project: "apollo"\n' +
        '  Income:Sales  -5.0000000 USDC\n' +
        '\n' +
        '2026-10-03 * "Opening \\"XLM\\""\n' +
        '  Assets:Bank  2.0000000 XLM\n' +
        '  Equity:Opening  -2.0000000 XLM\n' +
        '\n',
    )
  })

  it('writes only the lines of the selected entity and skips entries with none', async () => {
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      await tx.insertEntity({ tenantId: T, id: 'east', name: 'East' })
      await tx.insertEntity({ tenantId: T, id: 'west', name: 'West' })
    })
    await post(store, day(5), [
      line('assets:due-from-west', 'debit', usdc('3'), { entityId: 'east' }),
      line('assets:cash', 'credit', usdc('3'), { entityId: 'east' }),
    ], 'East pays')
    // An unmapped commodity or an invalid code on another entity's lines does not matter.
    await post(store, day(6), [
      line('assets:cash', 'debit', xlm('3'), { entityId: 'west' }),
      line('liabilities:due-to-east', 'credit', xlm('3'), { entityId: 'west' }),
    ], 'West receives')
    await post(store, day(7), [
      line('expenses:fees', 'debit', usdc('1'), { entityId: 'east' }),
      line('assets:cash', 'credit', usdc('1'), { entityId: 'east' }),
      line('west ledger', 'debit', xlm('1'), { entityId: 'west' }),
      line('liabilities:west', 'credit', xlm('1'), { entityId: 'west' }),
    ], 'Shared')
    const text = await collect(journalBeancountRows({ store, tenantId: T, entityId: 'east', commodityMap: { [USDC]: 'USDC' } }))
    expect(text).toBe(
      '2026-10-05 open Assets:Cash\n' +
        '2026-10-05 open Assets:Due-from-west\n' +
        '2026-10-07 open Expenses:Fees\n' +
        '\n' +
        '2026-10-05 * "East pays"\n' +
        '  Assets:Due-from-west  3.0000000 USDC\n' +
        '  Assets:Cash  -3.0000000 USDC\n' +
        '\n' +
        '2026-10-07 * "Shared"\n' +
        '  Expenses:Fees  1.0000000 USDC\n' +
        '  Assets:Cash  -1.0000000 USDC\n' +
        '\n',
    )
  })

  it('in a later batch opens only accounts no earlier batch opened', async () => {
    const store = new MemoryStore()
    const first = await post(store, day(3), [line('assets:bank', 'debit', usdc('1')), line('income:sales', 'credit', usdc('1'))], 'First')
    await post(store, day(4), [line('assets:bank', 'debit', usdc('2')), line('income:fees', 'credit', usdc('2'))], 'Second')
    await post(store, day(5), [line('assets:bank', 'debit', usdc('3')), line('income:sales', 'credit', usdc('3'))], 'Third')

    const batch = await collect(journalBeancountRows({ store, tenantId: T, commodityMap: MAP, afterSeq: first.seq }))
    expect(batch).toBe(
      '2026-10-04 open Income:Fees\n' +
        '\n' +
        '2026-10-04 * "Second"\n' +
        '  Assets:Bank  2.0000000 USDC\n' +
        '  Income:Fees  -2.0000000 USDC\n' +
        '\n' +
        '2026-10-05 * "Third"\n' +
        '  Assets:Bank  3.0000000 USDC\n' +
        '  Income:Sales  -3.0000000 USDC\n' +
        '\n',
    )
    // A batch whose accounts were all opened earlier writes no open directives and no blank line.
    const last = await collect(journalBeancountRows({ store, tenantId: T, commodityMap: MAP, afterSeq: first.seq + 1 }))
    expect(last.startsWith('2026-10-05 * "Third"\n')).toBe(true)
  })

  it('refuses a later batch with an entry dated before an earlier batch opened its account', async () => {
    const store = new MemoryStore()
    const first = await post(store, day(10), [line('assets:bank', 'debit', usdc('1')), line('income:sales', 'credit', usdc('1'))], 'Late')
    await post(store, day(2), [line('assets:bank', 'debit', usdc('1')), line('income:other', 'credit', usdc('1'))], 'Backdated')
    await expect(collect(journalBeancountRows({ store, tenantId: T, commodityMap: MAP, afterSeq: first.seq }))).rejects.toThrow(
      'An entry on 2026-10-02 posts to Assets:Bank, which an earlier batch opened on 2026-10-10; Beancount would refuse it.',
    )
  })

  it('with an entity, opens only that entity’s accounts from earlier batches', async () => {
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      await tx.insertEntity({ tenantId: T, id: 'east', name: 'East' })
      await tx.insertEntity({ tenantId: T, id: 'west', name: 'West' })
    })
    const first = await post(store, day(3), [
      line('assets:bank', 'debit', usdc('1'), { entityId: 'west' }),
      line('income:sales', 'credit', usdc('1'), { entityId: 'west' }),
      line('assets:bank', 'debit', usdc('1'), { entityId: 'east' }),
      line('income:fees', 'credit', usdc('1'), { entityId: 'east' }),
    ])
    await post(store, day(4), [
      line('assets:bank', 'debit', usdc('1'), { entityId: 'east' }),
      line('income:sales', 'credit', usdc('1'), { entityId: 'east' }),
    ])
    // East opened its bank account in the first batch; only West posted to sales there.
    const batch = await collect(journalBeancountRows({ store, tenantId: T, entityId: 'east', commodityMap: MAP, afterSeq: first.seq }))
    expect(batch.split('\n').filter((l) => l.includes(' open '))).toEqual(['2026-10-04 open Income:Sales'])
  })

  it('reads each expectation reference once and writes it, with the copied metadata, under every line that names it', async () => {
    const store = new MemoryStore()
    const invoice = await store.transaction((tx) => tx.insertExpectation({
      tenantId: T, reference: 'INV-9', account: `G${'A'.repeat(55)}`, amount: usdc('2'), metadata: { project: 'apollo', region: '' },
    }))
    await post(store, day(5), [
      line('assets:receivable', 'debit', usdc('1'), { expectationId: invoice.id }),
      line('assets:receivable', 'debit', usdc('1'), { expectationId: invoice.id }),
      line('income:sales', 'credit', usdc('2')),
    ], 'Two halves')
    const text = await collect(journalBeancountRows({ store, tenantId: T, commodityMap: MAP, dimensions: ['project', 'region'] }))
    // An empty metadata value is left out.
    expect(text.split('\n\n')[1]).toBe(
      '2026-10-05 * "Two halves"\n' +
        '  Assets:Receivable  1.0000000 USDC\n' +
        '    project: "apollo"\n' +
        '    expectation_reference: "INV-9"\n' +
        '  Assets:Receivable  1.0000000 USDC\n' +
        '    project: "apollo"\n' +
        '    expectation_reference: "INV-9"\n' +
        '  Income:Sales  -2.0000000 USDC',
    )
  })
})

describe('journalBeancountRows for movements', () => {
  it('writes the movement id on every entry of a movement, and its hash only when it has one', async () => {
    const store = new MemoryStore()
    const { inserted } = await store.transaction((tx) => tx.insertMovements([{
      tenantId: T, network: 'testnet', source: 'horizon', externalId: 'no-hash', account: `G${'A'.repeat(55)}`,
      direction: 'credit', kind: 'transfer', amount: usdc('4'), ledger: 7, occurredAt: day(5),
    }]))
    const m = inserted[0]!
    for (const d of [5, 6]) {
      await store.transaction((tx) => tx.postJournalEntry({
        tenantId: T, movementId: m.id, postingNo: d - 4, kind: d === 5 ? 'initial' : 'reclass', effectiveAt: day(d), description: `posting ${d - 4}`,
        lines: [line('assets:wallet', 'debit', usdc('4')), line('liabilities:unapplied', 'credit', usdc('4'))],
      }))
    }
    const text = await collect(journalBeancountRows({ store, tenantId: T, commodityMap: MAP }))
    expect(text.split('\n').filter((l) => l.startsWith('  movement_id') || l.startsWith('  tx_hash'))).toEqual([
      `  movement_id: "${m.id}"`,
      `  movement_id: "${m.id}"`,
    ])
  })
})

describe('visibleLines and validateLedgerExport', () => {
  it('keeps the lines of the entity and asset asked for', async () => {
    const store = new MemoryStore()
    await store.transaction((tx) => tx.insertEntity({ tenantId: T, id: 'east', name: 'East' }))
    const entry = await post(store, day(5), [
      line('assets:a', 'debit', usdc('1'), { entityId: 'east' }),
      line('assets:b', 'credit', usdc('1')),
      line('assets:c', 'debit', xlm('1'), { entityId: 'east' }),
      line('assets:d', 'credit', xlm('1'), { entityId: 'east' }),
    ])
    const accounts = (o: object) => visibleLines(entry, { store, tenantId: T, accountMap: {}, ...o }).map((l) => l.account)
    expect(accounts({})).toEqual(['assets:a', 'assets:b', 'assets:c', 'assets:d'])
    expect(accounts({ entityId: 'east' })).toEqual(['assets:a', 'assets:c', 'assets:d'])
    expect(accounts({ asset: NATIVE })).toEqual(['assets:c', 'assets:d'])
    expect(accounts({ entityId: 'east', asset: USDC })).toEqual(['assets:a'])
  })

  it('returns the last seq of the snapshot, or the one given, and refuses blank mappings', async () => {
    const store = new MemoryStore()
    await post(store, day(5), [line('assets:a', 'debit', usdc('1')), line('assets:b', 'credit', usdc('1'))])
    const second = await post(store, day(6), [line('assets:a', 'debit', usdc('1')), line('assets:b', 'credit', usdc('1'))])
    const accountMap = { 'assets:a': 'Bank', 'assets:b': 'Sales' }
    expect(await validateLedgerExport({ store, tenantId: T, accountMap }, 'Test')).toBe(second.seq)
    expect(await validateLedgerExport({ store, tenantId: T, accountMap, throughSeq: 1 }, 'Test')).toBe(1)
    await expect(validateLedgerExport({ store, tenantId: T, accountMap: { ...accountMap, 'assets:b': '  ' } }, 'Test')).rejects.toThrow(
      'No Test account mapping for "assets:b".',
    )
    // Several assets are fine when amounts are converted to the reporting currency.
    await post(store, day(7), [line('assets:a', 'debit', xlm('1')), line('assets:b', 'credit', xlm('1'))])
    await expect(validateLedgerExport({ store, tenantId: T, accountMap }, 'Test')).rejects.toThrow(
      `Test export contains multiple assets (${[NATIVE, USDC].sort().join(', ')}); pass --asset with one of them to export one asset at a time.`,
    )
    expect(await validateLedgerExport({ store, tenantId: T, accountMap, inReportingCurrency: true }, 'Test')).toBe(second.seq + 1)
  })
})

describe('formatReportingAmount', () => {
  it('formats signed raw amounts at the given decimals', () => {
    expect(formatReportingAmount(12345n, 2)).toBe('123.45')
    expect(formatReportingAmount(-5n, 2)).toBe('-0.05')
    expect(formatReportingAmount(0n, 2)).toBe('0.00')
    expect(formatReportingAmount(42n, 0)).toBe('42')
    expect(formatReportingAmount(-42n, 0)).toBe('-42')
  })
})

describe('computeLineReportingAmounts', () => {
  const store = new MemoryStore()
  const base = { store, tenantId: T, accountMap: {}, inReportingCurrency: true, reportingAsset: USD } as const

  function entry(lines: readonly JournalLine[], movementId: string | null = 'mov-1'): JournalEntry {
    return {
      id: 'entry-1', tenantId: T, seq: 1, movementId, expectationId: null, reversesEntryId: null,
      postingNo: movementId === null ? null : 1, kind: movementId === null ? 'manual' : 'initial',
      effectiveAt: day(5), postedAt: day(5), description: 'x', lines,
    }
  }
  const jl = (account: string, side: 'debit' | 'credit', amount: Money, entityId: string | null = null): JournalLine => ({
    account, entityId, role: 'other', side, amount, expectationId: null, exceptionId: null,
  })
  function valuation(value: Money, n = 1n, d = 1n, reportingAsset: AssetId = value.asset): MovementValuation {
    return {
      movementId: 'mov-1', tenantId: T, reportingAsset, priceNumerator: n, priceDenominator: d,
      priceSource: 'test', priceTimestamp: day(5), value, valuedAt: day(5),
    }
  }

  it('is null outside reporting-currency mode and empty when no line is visible', () => {
    const e = entry([jl('assets:a', 'debit', xlm('1')), jl('assets:b', 'credit', xlm('1'))])
    expect(computeLineReportingAmounts(e, { store, tenantId: T, accountMap: {} }, null)).toBeNull()
    expect(computeLineReportingAmounts(e, { ...base, asset: USDC }, null)).toEqual([])
  })

  it('gives each side of a one-to-one entry the stored valuation, rescaled to the reporting decimals', () => {
    const e = entry([jl('assets:cash', 'debit', xlm('3')), jl('income:a', 'credit', xlm('3'))])
    const value = Money.fromRaw(10005n, USD, 3)
    // Default 2 decimals: 10.005 USD truncates to 10.00.
    expect(computeLineReportingAmounts(e, base, valuation(value))!.map((r) => [r.raw, r.decimals, r.asset, r.originalStr, r.originalAsset])).toEqual([
      [1000n, 2, USD, '3.0000000', NATIVE],
      [1000n, 2, USD, '3.0000000', NATIVE],
    ])
    // At 5 decimals the value is scaled up exactly.
    expect(computeLineReportingAmounts(e, { ...base, reportingDecimals: 5 }, valuation(value))!.map((r) => r.raw)).toEqual([1_000_500n, 1_000_500n])
  })

  it('shares a valuation over the visible lines of one side by size, the leftover cents to the largest remainders', () => {
    // 6 XLM paid in by West and split 1 + 2 + 3 over East's income; only East's lines are exported.
    const e = entry([
      jl('assets:cash', 'debit', xlm('6'), 'west'),
      jl('income:a', 'credit', xlm('1'), 'east'),
      jl('income:b', 'credit', xlm('2'), 'east'),
      jl('income:c', 'credit', xlm('3'), 'east'),
    ])
    // 10.01 over 1/6, 2/6, 3/6: 166 r5, 333 r4, 500 r3 (in sixths) → the two leftover cents go to the first two.
    const shares = computeLineReportingAmounts(e, { ...base, entityId: 'east' }, valuation(Money.fromRaw(1001n, USD, 2)))!.map((r) => r.raw)
    expect(shares).toEqual([167n, 334n, 500n])
    expect(shares.reduce((a, b) => a + b, 0n)).toBe(1001n)
    // The other order of remainders sends the cent elsewhere.
    const reversed = entry([
      jl('assets:cash', 'debit', xlm('6'), 'west'),
      jl('income:c', 'credit', xlm('3'), 'east'),
      jl('income:b', 'credit', xlm('2'), 'east'),
      jl('income:a', 'credit', xlm('1'), 'east'),
    ])
    expect(computeLineReportingAmounts(reversed, { ...base, entityId: 'east' }, valuation(Money.fromRaw(1001n, USD, 2)))!.map((r) => r.raw)).toEqual([500n, 334n, 167n])
  })

  it('converts at the stored price when the valuation is in another reporting asset', () => {
    const e = entry([jl('assets:cash', 'debit', xlm('3')), jl('income:a', 'credit', xlm('3'))])
    // Valued in EUR at 0.125 per XLM, exported in USD: 3 × 0.125 = 0.375 → 0.38 at 2 decimals (half up).
    const eur = valuation(Money.fromRaw(375n, 'EUR' as AssetId, 3), 1n, 8n)
    expect(computeLineReportingAmounts(e, base, eur)!.map((r) => [r.raw, r.asset])).toEqual([[38n, USD], [38n, USD]])
  })

  it('falls back to the visible lines when the entry has no debit, and gives zero for a zero-sized movement', () => {
    const credits = entry([jl('income:a', 'credit', xlm('1')), jl('income:b', 'credit', xlm('1'))])
    expect(computeLineReportingAmounts(credits, base, valuation(Money.fromRaw(101n, USD, 2)))!.map((r) => r.raw)).toEqual([51n, 50n])
    const zero = entry([jl('assets:a', 'debit', xlm('0')), jl('assets:b', 'credit', xlm('0'))])
    expect(computeLineReportingAmounts(zero, base, valuation(Money.fromRaw(500n, USD, 2)))!.map((r) => r.raw)).toEqual([0n, 0n])
  })

  it('without a valuation, uses the reporting asset at par and manual prices for the rest', () => {
    const e = entry([
      jl('assets:usd', 'debit', Money.fromRaw(1234n, USD, 3)),
      jl('assets:usd', 'debit', Money.fromRaw(5n, USD, 1)),
      jl('assets:xlm', 'credit', xlm('7')),
    ], null)
    const result = computeLineReportingAmounts(e, { ...base, manualPrices: [{ asset: NATIVE, price: '0.25' }] }, null)!
    // 1.234 truncates to 1.23; 0.5 scales to 0.50; 7 × 0.25 = 1.75.
    expect(result.map((r) => [r.raw, r.originalStr, r.originalAsset])).toEqual([
      [123n, '1.234', USD],
      [50n, '0.5', USD],
      [175n, '7.0000000', NATIVE],
    ])
  })

  it('stops when an asset has neither a valuation nor a manual price, naming the movement or the entry', () => {
    const manual = entry([jl('assets:xlm', 'debit', xlm('1')), jl('equity:x', 'credit', xlm('1'))], null)
    expect(() => computeLineReportingAmounts(manual, base, null)).toThrow(
      'No reporting price for asset native on entry entry-1 (no movement); pass --price native=<decimal> or run valueMovements() first.',
    )
    const fromMovement = entry([jl('assets:xlm', 'debit', xlm('1')), jl('equity:x', 'credit', xlm('1'))])
    expect(() => computeLineReportingAmounts(fromMovement, { ...base, manualPrices: [{ asset: USDC, price: '1' }] }, null)).toThrow(
      'No reporting price for asset native on movement mov-1;',
    )
  })
})

describe('splitByEntry', () => {
  async function* source(sizes: readonly number[]) {
    let i = 0
    for (const size of sizes) {
      i += 1
      yield { id: `e${i}`, rows: Array.from({ length: size }, (_, r) => `e${i}-r${r + 1}`) }
    }
  }
  async function files(sizes: readonly number[], limit: number) {
    const out: [number, readonly string[]][] = []
    for await (const part of splitByEntry(source(sizes), limit)) out.push([part.file, part.rows])
    return out
  }

  it('starts a new file when the next entry would not fit, never cutting an entry, and skips empty entries', async () => {
    expect(await files([2, 0, 1, 2, 3], 3)).toEqual([
      [1, ['e1-r1', 'e1-r2']],
      [1, ['e3-r1']],
      [2, ['e4-r1', 'e4-r2']],
      [3, ['e5-r1', 'e5-r2', 'e5-r3']],
    ])
    expect(await files([], 3)).toEqual([])
  })

  it('refuses an entry longer than a whole file', async () => {
    await expect(files([1, 4], 3)).rejects.toThrow('Journal entry e2 has 4 lines; one file holds at most 3.')
  })

  it('splits a real QuickBooks export by entry', async () => {
    const store = new MemoryStore()
    for (const d of [3, 4, 5]) await post(store, day(d), [line('assets:a', 'debit', usdc('1')), line('assets:b', 'credit', usdc('1'))])
    const parts: number[] = []
    for await (const part of splitByEntry(journalQuickBooksEntries({ store, tenantId: T, accountMap: { 'assets:a': 'Bank', 'assets:b': 'Sales' } }), 5)) {
      parts.push(part.file)
      expect(part.rows).toHaveLength(2)
    }
    expect(parts).toEqual([1, 1, 2])
  })
})
