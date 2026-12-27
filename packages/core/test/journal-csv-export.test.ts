/**
 * Journal CSV export details: dimension columns, the selection of a rounded
 * export, and reporting-currency conversion for each way an entry can be
 * priced (stored valuation in the same or another currency, at par, or from
 * manual prices).
 */
import { describe, expect, it } from 'vitest'
import type { AssetId, JournalEntry, Movement, NewJournalLine } from '../src/index.js'
import {
  MemoryStore,
  Money,
  NATIVE,
  ReportingPriceError,
  asset,
  assertDimensionColumns,
  journalCsv,
  journalEntries,
  journalExportEntries,
  reconcile,
} from '../src/index.js'

const T = 'csvx'
const ACCOUNT = `G${'A'.repeat(55)}`
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', ISSUER)
const EURC = asset('EURC', ISSUER)
const USD = 'USD' as AssetId
const usdc = (v: string) => Money.parse(v, USDC)
const xlm = (v: string) => Money.parse(v, NATIVE)
const day = (d: number) => new Date(Date.UTC(2026, 9, d, 12))

/** Minimal RFC 4180 parser into records keyed by the header. */
function records(csv: string): Record<string, string>[] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i]!
    if (quoted) {
      if (c === '"' && csv[i + 1] === '"') { cell += '"'; i++ } else if (c === '"') quoted = false
      else cell += c
    } else if (c === '"') quoted = true
    else if (c === ',') { row.push(cell); cell = '' } else if (c === '\r' && csv[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++ } else cell += c
  }
  const [header, ...body] = rows
  return body.map((r) => Object.fromEntries(header!.map((h, i) => [h, r[i] ?? ''])))
}

function line(account: string, side: 'debit' | 'credit', amount: Money, over: Partial<NewJournalLine> = {}): NewJournalLine {
  return { account, role: 'other', side, amount, expectationId: null, exceptionId: null, ...over }
}

async function manual(store: MemoryStore, lines: readonly NewJournalLine[], effectiveAt = day(5), description = 'manual'): Promise<JournalEntry> {
  return store.transaction((tx) => tx.postJournalEntry({ tenantId: T, kind: 'manual', effectiveAt, description, lines }))
}

let n = 0
/** A receipt with no memo, reconciled: one entry, cash debit and unapplied credit of the same amount. */
async function receipt(store: MemoryStore, amount: Money): Promise<Movement> {
  n += 1
  const [m] = (await store.transaction((tx) => tx.insertMovements([{
    tenantId: T, network: 'testnet', source: 'horizon', externalId: `csvx-${n}`, account: ACCOUNT,
    direction: 'credit', kind: 'transfer', amount, ledger: 100 + n, occurredAt: day(5), txHash: n.toString(16).padStart(64, '0'),
  }]))).inserted
  await reconcile({ store, tenantId: T })
  return m!
}

async function value(store: MemoryStore, m: Movement, worth: Money, priceNumerator = 1n, priceDenominator = 1n): Promise<void> {
  await store.transaction((tx) => tx.insertValuations([{
    movementId: m.id, tenantId: T, reportingAsset: worth.asset, priceNumerator, priceDenominator,
    priceSource: 'feed', priceTimestamp: m.occurredAt, value: worth,
  }]))
}

const reporting = (r: Record<string, string>) => [r.role, r.reporting_asset, r.reporting_debit, r.reporting_credit, r.price, r.price_source]

describe('assertDimensionColumns', () => {
  it('accepts distinct identifier names and refuses empty, fixed, invalid or repeated ones', () => {
    expect(() => assertDimensionColumns(['project', 'cost_centre', '_x'])).not.toThrow()
    expect(() => assertDimensionColumns([' '])).toThrow('Dimension names must be non-empty strings.')
    expect(() => assertDimensionColumns([7 as unknown as string])).toThrow('Dimension names must be non-empty strings.')
    expect(() => assertDimensionColumns(['account'])).toThrow('Dimension "account" is already a CSV column.')
    expect(() => assertDimensionColumns(['cost-centre'])).toThrow('Dimension "cost-centre" is not a valid column name.')
    expect(() => assertDimensionColumns(['1st'])).toThrow('Dimension "1st" is not a valid column name.')
    expect(() => assertDimensionColumns(['project', 'project'])).toThrow('Dimension names must be unique.')
  })

  it('stops journalCsv before the header', async () => {
    const store = new MemoryStore()
    await expect(journalCsv({ store, tenantId: T, dimensions: ['debit'] })).rejects.toThrow('is already a CSV column')
  })
})

describe('journal CSV dimensions', () => {
  it('writes each line its own dimension values, empty where it has none', async () => {
    const store = new MemoryStore()
    const invoice = await store.transaction((tx) => tx.insertExpectation({
      tenantId: T, reference: 'INV-7', account: ACCOUNT, amount: usdc('3'), metadata: { project: 'apollo', team: 'ops' },
    }))
    await manual(store, [
      line('assets:receivable', 'debit', usdc('3'), { expectationId: invoice.id }),
      line('income:sales', 'credit', usdc('3'), { dimensions: { project: 'zeus' } }),
    ])
    await manual(store, [line('assets:bank', 'debit', usdc('1')), line('income:other', 'credit', usdc('1'))])
    const rows = records(await journalCsv({ store, tenantId: T, dimensions: ['project', 'team'] }))
    expect(rows.map((r) => [r.account, r.expectation_reference, r.project, r.team])).toEqual([
      ['assets:receivable', 'INV-7', 'apollo', 'ops'],
      ['income:sales', '', 'zeus', ''],
      ['assets:bank', '', '', ''],
      ['income:other', '', '', ''],
    ])
  })
})

describe('journal export selection', () => {
  async function three() {
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      await tx.insertEntity({ tenantId: T, id: 'east', name: 'East' })
      await tx.insertEntity({ tenantId: T, id: 'west', name: 'West' })
    })
    const a = await manual(store, [line('assets:a', 'debit', usdc('1.005'), { entityId: 'east' }), line('income:a', 'credit', usdc('1.005'), { entityId: 'east' })], day(3), 'A')
    const b = await manual(store, [line('assets:b', 'debit', usdc('2.005'), { entityId: 'west' }), line('income:b', 'credit', usdc('2.005'), { entityId: 'west' })], day(4), 'B')
    const c = await manual(store, [line('assets:c', 'debit', usdc('3.005'), { entityId: 'east' }), line('income:c', 'credit', usdc('3.005'), { entityId: 'east' })], day(5), 'C')
    return { store, a, b, c }
  }
  const descriptions = async (entries: AsyncIterable<JournalEntry>) => {
    const out: string[] = []
    for await (const e of entries) out.push(e.description)
    return out
  }

  it('reads up to throughSeq, after afterSeq and from the start when asked to include entries before from', async () => {
    const { store, a, b } = await three()
    expect(await descriptions(journalEntries({ store, tenantId: T, throughSeq: b.seq }))).toEqual(['A', 'B'])
    expect(await descriptions(journalEntries({ store, tenantId: T, afterSeq: a.seq }))).toEqual(['B', 'C'])
    expect(await descriptions(journalEntries({ store, tenantId: T, from: day(4), afterSeq: a.seq }, true))).toEqual(['A', 'B', 'C'])
    expect(await descriptions(journalEntries({ store, tenantId: T, from: day(4), pageSize: 1 }))).toEqual(['B', 'C'])
  })

  it('rounds every entry in seq order but writes only the selected ones', async () => {
    const { store, a, b } = await three()
    const rounded = async (o: object) => {
      const out: [string, string[]][] = []
      for await (const e of journalExportEntries({ store, tenantId: T, decimals: 2, pageSize: 2, ...o })) {
        out.push([e.description, e.lines.map((l) => `${l.account} ${l.side} ${l.amount.toString()}`)])
      }
      return out
    }
    const all = await rounded({})
    expect(all.map(([d]) => d)).toEqual(['A', 'B', 'C'])
    expect(all[0]![1].slice(0, 2)).toEqual(['assets:a debit 1.01', 'income:a credit 1.01'])
    expect((await rounded({ afterSeq: a.seq })).map(([d]) => d)).toEqual(['B', 'C'])
    expect((await rounded({ throughSeq: b.seq })).map(([d]) => d)).toEqual(['A', 'B'])
    expect((await rounded({ from: day(4), to: day(5) })).map(([d]) => d)).toEqual(['B'])
    expect((await rounded({ entityId: 'east' })).map(([d]) => d)).toEqual(['A', 'C'])
  })
})

describe('journal CSV in a reporting currency', () => {
  it('requires the reporting asset', async () => {
    const store = new MemoryStore()
    await expect(journalCsv({ store, tenantId: T, inReportingCurrency: true })).rejects.toThrow(
      'inReportingCurrency requires reportingAsset to be set.',
    )
  })

  it('rescales a stored valuation in the reporting asset to the reporting decimals, both ways', async () => {
    const store = new MemoryStore()
    const m = await receipt(store, xlm('10'))
    await value(store, m, Money.fromRaw(12_345_678n, USD, 7), 12_345_678n, 100_000_000n)
    const at2 = records(await journalCsv({ store, tenantId: T, inReportingCurrency: true, reportingAsset: USD }))
    expect(at2.map(reporting)).toEqual([
      ['cash', USD, '1.23', '', '12345678/100000000', 'feed'],
      ['unapplied', USD, '', '1.23', '12345678/100000000', 'feed'],
    ])
    // The value column keeps the stored valuation's own precision.
    expect(at2.map((r) => [r.value, r.value_asset])).toEqual([['1.2345678', USD], ['1.2345678', USD]])
    const at9 = records(await journalCsv({ store, tenantId: T, inReportingCurrency: true, reportingAsset: USD, reportingDecimals: 9 }))
    expect(at9.map((r) => [r.reporting_debit, r.reporting_credit])).toEqual([['1.234567800', ''], ['', '1.234567800']])
    const at7 = records(await journalCsv({ store, tenantId: T, inReportingCurrency: true, reportingAsset: USD, reportingDecimals: 7 }))
    expect(at7.map((r) => [r.reporting_debit, r.reporting_credit])).toEqual([['1.2345678', ''], ['', '1.2345678']])
  })

  it('reprices from the stored price when the valuation is in another currency', async () => {
    const store = new MemoryStore()
    const m = await receipt(store, xlm('10'))
    // Valued in EUR, exported in USD: 10 XLM at 1/8 is 1.25.
    await value(store, m, Money.fromRaw(125n, 'EUR' as AssetId, 2), 1n, 8n)
    const rows = records(await journalCsv({ store, tenantId: T, inReportingCurrency: true, reportingAsset: USD }))
    expect(rows.map(reporting)).toEqual([
      ['cash', USD, '1.25', '', '1/8', 'feed'],
      ['unapplied', USD, '', '1.25', '1/8', 'feed'],
    ])
    expect(rows.map((r) => [r.value, r.value_asset])).toEqual([['1.25', 'EUR'], ['1.25', 'EUR']])
  })

  it('refuses a stored price with a zero denominator', async () => {
    const store = new MemoryStore()
    const m = await receipt(store, xlm('10'))
    await value(store, m, Money.fromRaw(1n, 'EUR' as AssetId, 0), 1n, 0n)
    await expect(journalCsv({ store, tenantId: T, inReportingCurrency: true, reportingAsset: USD })).rejects.toThrow(
      'Price denominator cannot be zero',
    )
  })

  it('writes the value of a valuation with no decimals as a whole number', async () => {
    const store = new MemoryStore()
    const m = await receipt(store, xlm('10'))
    await value(store, m, Money.fromRaw(3n, 'JPYX' as AssetId, 0))
    expect(records(await journalCsv({ store, tenantId: T })).map((r) => [r.value, r.value_asset])).toEqual([['3', 'JPYX'], ['3', 'JPYX']])
  })

  it('stops when a movement in the reporting asset has no valuation', async () => {
    const store = new MemoryStore()
    const m = await receipt(store, usdc('5'))
    await expect(journalCsv({ store, tenantId: T, inReportingCurrency: true, reportingAsset: USDC })).rejects.toThrow(
      `1 movement(s) have no valuation; run valueMovements() first. First 1: ${m.id}`,
    )
  })

  it('stops when a movement in another asset has no valuation and no manual price', async () => {
    const store = new MemoryStore()
    const m = await receipt(store, xlm('5'))
    const entry = (await store.listJournalEntries({ tenantId: T }))[0]!
    await expect(journalCsv({ store, tenantId: T, inReportingCurrency: true, reportingAsset: USD })).rejects.toThrow(
      `Movement ${m.id} has no valuation; run nostro value or valueMovements() first. Entry: ${entry.id}`,
    )
  })

  it('converts a manual entry in the reporting asset at par, rescaled both ways', async () => {
    const store = new MemoryStore()
    await manual(store, [line('assets:bank', 'debit', Money.fromRaw(1234n, USD, 3)), line('equity:capital', 'credit', Money.fromRaw(1234n, USD, 3))])
    const at2 = records(await journalCsv({ store, tenantId: T, inReportingCurrency: true, reportingAsset: USD }))
    expect(at2.map(reporting)).toEqual([
      ['other', USD, '1.23', '', '1/1', 'identity'],
      ['other', USD, '', '1.23', '1/1', 'identity'],
    ])
    const at5 = records(await journalCsv({ store, tenantId: T, inReportingCurrency: true, reportingAsset: USD, reportingDecimals: 5 }))
    expect(at5.map((r) => [r.reporting_debit, r.reporting_credit])).toEqual([['1.23400', ''], ['', '1.23400']])
  })

  it('converts a manual entry mixing the reporting asset with priced assets, and names the price', async () => {
    const store = new MemoryStore()
    // A conversion: 3.450 USD (3 decimals) paid out at par for 20 XLM at 0.25, in one entry.
    await manual(store, [
      line('assets:xlm', 'debit', xlm('20')),
      line('equity:conversion', 'credit', xlm('20')),
      line('equity:conversion', 'debit', Money.fromRaw(3450n, USD, 3)),
      line('assets:usd', 'credit', Money.fromRaw(3450n, USD, 3)),
    ])
    const at2 = records(await journalCsv({ store, tenantId: T, inReportingCurrency: true, reportingAsset: USD, manualPrices: [{ asset: NATIVE, price: '0.25' }] }))
    expect(at2.map((r) => [r.account, r.reporting_debit, r.reporting_credit, r.price, r.price_source])).toEqual([
      ['assets:xlm', '5.00', '', '25/100', 'manual'],
      ['equity:conversion', '', '5.00', '25/100', 'manual'],
      ['equity:conversion', '3.45', '', '25/100', 'manual'],
      ['assets:usd', '', '3.45', '25/100', 'manual'],
    ])
    const at4 = records(await journalCsv({ store, tenantId: T, inReportingCurrency: true, reportingAsset: USD, reportingDecimals: 4, manualPrices: [{ asset: NATIVE, price: '0.25' }] }))
    expect(at4.map((r) => [r.reporting_debit, r.reporting_credit])).toEqual([['5.0000', ''], ['', '5.0000'], ['3.4500', ''], ['', '3.4500']])
  })

  it('marks the price of a manual entry in two priced assets as mixed', async () => {
    const store = new MemoryStore()
    await manual(store, [
      line('assets:xlm', 'debit', xlm('8')),
      line('equity:swap', 'credit', xlm('8')),
      line('equity:swap', 'debit', Money.parse('2', EURC)),
      line('assets:eurc', 'credit', Money.parse('2', EURC)),
    ])
    const rows = records(await journalCsv({
      store, tenantId: T, inReportingCurrency: true, reportingAsset: USD,
      manualPrices: [{ asset: NATIVE, price: '0.25' }, { asset: EURC, price: '1.10' }],
    }))
    expect(rows.map((r) => [r.account, r.reporting_debit, r.reporting_credit, r.price, r.price_source])).toEqual([
      ['assets:xlm', '2.00', '', 'mixed', 'manual'],
      ['equity:swap', '', '2.00', 'mixed', 'manual'],
      ['equity:swap', '2.20', '', 'mixed', 'manual'],
      ['assets:eurc', '', '2.20', 'mixed', 'manual'],
    ])
  })

  it('throws ReportingPriceError for every entry it has no usable price for', async () => {
    const unvalued = new MemoryStore()
    await receipt(unvalued, usdc('5'))
    await expect(journalCsv({ store: unvalued, tenantId: T, inReportingCurrency: true, reportingAsset: USDC })).rejects.toBeInstanceOf(ReportingPriceError)
    await expect(journalCsv({ store: unvalued, tenantId: T, inReportingCurrency: true, reportingAsset: USD })).rejects.toBeInstanceOf(ReportingPriceError)
    const zero = new MemoryStore()
    await value(zero, await receipt(zero, xlm('10')), Money.fromRaw(1n, 'EUR' as AssetId, 0), 1n, 0n)
    await expect(journalCsv({ store: zero, tenantId: T, inReportingCurrency: true, reportingAsset: USD })).rejects.toBeInstanceOf(ReportingPriceError)
    const unpriced = new MemoryStore()
    await manual(unpriced, [line('assets:xlm', 'debit', xlm('8')), line('equity:swap', 'credit', xlm('8'))])
    await expect(journalCsv({ store: unpriced, tenantId: T, inReportingCurrency: true, reportingAsset: USD })).rejects.toBeInstanceOf(ReportingPriceError)
    await expect(journalCsv({ store: unpriced, tenantId: T, inReportingCurrency: true })).rejects.not.toBeInstanceOf(ReportingPriceError)
  })

  it('names every unpriced asset of a manual entry', async () => {
    const store = new MemoryStore()
    const entry = await manual(store, [
      line('assets:xlm', 'debit', xlm('8')),
      line('equity:swap', 'credit', xlm('8')),
      line('equity:swap', 'debit', Money.parse('2', EURC)),
      line('assets:eurc', 'credit', Money.parse('2', EURC)),
    ])
    await expect(journalCsv({ store, tenantId: T, inReportingCurrency: true, reportingAsset: USD, manualPrices: [{ asset: USDC, price: '1' }] })).rejects.toThrow(
      `Entry ${entry.id} has no movement and no manual price for asset(s) ${[EURC, NATIVE].sort().join(', ')}; pass --price <ASSET>=<decimal> for each.`,
    )
  })
})
