/**
 * A reporting-currency export must still balance: each converted entry's
 * debits equal its credits, in the CSV, QuickBooks and Xero forms alike.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  MemoryStore,
  Money,
  NATIVE,
  asset,
  journalCsv,
  journalQuickBooksRows,
  journalXeroRows,
  reconcile,
} from '../src/index.js'
import type { NewJournalLine } from '../src/index.js'

const T = 'acme'
const ACCOUNT = `G${'A'.repeat(55)}`
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', ISSUER)
const xlm = (v: string) => Money.parse(v, NATIVE)
const usdc = (v: string) => Money.parse(v, USDC)

function parseCsv(csv: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i]!
    if (quoted) {
      if (c === '"' && csv[i + 1] === '"') { cell += '"'; i++ }
      else if (c === '"') quoted = false
      else cell += c
    } else if (c === '"') quoted = true
    else if (c === ',') { row.push(cell); cell = '' }
    else if (c === '\r' && csv[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++ }
    else cell += c
  }
  return rows
}

function records(csv: string): Record<string, string>[] {
  const [header, ...rows] = parseCsv(csv)
  return rows.map((r) => Object.fromEntries(header!.map((h, i) => [h, r[i] ?? ''])))
}

async function collect(gen: AsyncGenerator<string>): Promise<string> {
  let out = ''
  for await (const row of gen) out += row
  return out
}

/** Exact cents of a 2-decimal string, or 0 for an empty cell. */
const cents = (v: string | undefined) => (v === undefined || v === '' ? 0n : Money.parse(v, USDC, 2).raw)

/** Debit minus credit, per entry key, in exact cents. */
function imbalance(rows: Record<string, string>[], key: string, debit: string, credit: string): Map<string, bigint> {
  const out = new Map<string, bigint>()
  for (const r of rows) out.set(r[key]!, (out.get(r[key]!) ?? 0n) + cents(r[debit]) - cents(r[credit]))
  return out
}

const balanced = (m: Map<string, bigint>) => [...m.values()].every((v) => v === 0n)

async function exports(store: MemoryStore, accountMap: Record<string, string>, manualPrices?: { asset: typeof NATIVE; price: string }[]) {
  const opts = { store, tenantId: T, inReportingCurrency: true as const, reportingAsset: USDC, reportingDecimals: 2, ...(manualPrices === undefined ? {} : { manualPrices }) }
  return {
    csv: records(await journalCsv(opts)),
    quickbooks: records(await collect(journalQuickBooksRows({ ...opts, accountMap }))),
    xero: records(await collect(journalXeroRows({ ...opts, accountMap }))),
  }
}

async function manual(store: MemoryStore, lines: NewJournalLine[]) {
  await store.transaction((tx) => tx.postJournalEntry({ tenantId: T, kind: 'manual', effectiveAt: new Date('2026-10-05T12:00:00Z'), description: 'split', lines }))
}

function expectBalanced(out: Awaited<ReturnType<typeof exports>>) {
  expect(imbalance(out.csv, 'entry_id', 'reporting_debit', 'reporting_credit')).toSatisfy(balanced)
  expect(imbalance(out.quickbooks, 'Journal No.', 'Debits', 'Credits')).toSatisfy(balanced)
  expect(imbalance(out.xero, 'Narration', 'Debit', 'Credit')).toSatisfy(balanced)
}

describe('reporting-currency exports balance', () => {
  it('a valued receipt split over several lines', async () => {
    const store = new MemoryStore()
    await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'INV-3', account: ACCOUNT, amount: xlm('0.3333333') }))
    const [mv] = (await store.transaction((tx) => tx.insertMovements([{
      tenantId: T, network: 'testnet', source: 'horizon', externalId: 'e1', account: ACCOUNT, direction: 'credit', kind: 'transfer',
      amount: xlm('1'), ledger: 1000, txHash: 'aa'.repeat(32), occurredAt: new Date('2026-10-05T12:00:00Z'), memo: { type: 'text', value: 'INV-3' },
    }]))).inserted
    await reconcile({ store, tenantId: T })
    // 1 XLM valued at 1.0000000 USDC.
    await store.transaction((tx) => tx.insertValuations([{
      movementId: mv!.id, tenantId: T, reportingAsset: USDC, priceNumerator: 1n, priceDenominator: 1n,
      priceSource: 'test', priceTimestamp: new Date('2026-10-05T00:00:00Z'), value: usdc('1'),
    }]))
    const entries = await store.listJournalEntries({ tenantId: T })
    expect(entries.flatMap((e) => e.lines.filter((l) => l.side === 'credit'))).toHaveLength(2)

    const accountMap = Object.fromEntries(entries.flatMap((e) => e.lines.map((l) => [l.account, l.account.slice(0, 30)])))
    const out = await exports(store, accountMap)
    expect(out.csv.find((r) => r.role === 'cash')!.reporting_debit).toBe('1.00')
    expectBalanced(out)
    // The value column, at the valuation's own scale, adds up on each side too.
    const value = (side: 'debit' | 'credit') => out.csv.filter((r) => r[side] !== '').reduce((s, r) => s + Money.parse(r.value!, USDC).raw, 0n)
    expect(value('credit')).toBe(value('debit'))
  })

  it('a manual entry converted at a manual price', async () => {
    const store = new MemoryStore()
    await manual(store, [
      { account: 'assets:wallet', role: 'other', side: 'debit', amount: xlm('1.05') },
      { account: 'income:a', role: 'other', side: 'credit', amount: xlm('0.525') },
      { account: 'income:b', role: 'other', side: 'credit', amount: xlm('0.525') },
    ])
    const out = await exports(store, { 'assets:wallet': 'Wallet', 'income:a': 'A', 'income:b': 'B' }, [{ asset: NATIVE, price: '0.10' }])
    expect(out.csv.map((r) => r.reporting_debit || r.reporting_credit)).toEqual(['0.11', '0.06', '0.05'])
    expectBalanced(out)
  })

  it('an entry already in the reporting asset, finer than the reporting scale', async () => {
    const store = new MemoryStore()
    await manual(store, [
      { account: 'assets:wallet', role: 'other', side: 'debit', amount: usdc('0.01') },
      { account: 'income:a', role: 'other', side: 'credit', amount: usdc('0.005') },
      { account: 'income:b', role: 'other', side: 'credit', amount: usdc('0.005') },
    ])
    const out = await exports(store, { 'assets:wallet': 'Wallet', 'income:a': 'A', 'income:b': 'B' })
    expect(out.csv.map((r) => r.reporting_debit || r.reporting_credit)).toEqual(['0.01', '0.01', '0.00'])
    expectBalanced(out)
  })

  it('keeps each entity\'s balanced lines balanced on their own', async () => {
    const store = new MemoryStore()
    await manual(store, [
      { account: 'assets:x', entityId: 'x', role: 'other', side: 'debit', amount: usdc('0.005') },
      { account: 'assets:y', entityId: 'y', role: 'other', side: 'debit', amount: usdc('0.005') },
      { account: 'liabilities:y', entityId: 'y', role: 'other', side: 'credit', amount: usdc('0.005') },
      { account: 'liabilities:x', entityId: 'x', role: 'other', side: 'credit', amount: usdc('0.005') },
    ])
    const accountMap = { 'assets:x': 'AX', 'assets:y': 'AY', 'liabilities:x': 'LX', 'liabilities:y': 'LY' }
    for (const entityId of ['x', 'y']) {
      const opts = { store, tenantId: T, entityId, inReportingCurrency: true as const, reportingAsset: USDC, reportingDecimals: 2 }
      expect(imbalance(records(await journalCsv(opts)), 'entry_id', 'reporting_debit', 'reporting_credit')).toSatisfy(balanced)
      expect(imbalance(records(await collect(journalQuickBooksRows({ ...opts, accountMap }))), 'Journal No.', 'Debits', 'Credits')).toSatisfy(balanced)
    }
  })

  it('balances for any split and price', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.bigInt({ min: 1n, max: 10_000_000_000n }), { minLength: 1, maxLength: 4 }),
        fc.array(fc.bigInt({ min: 1n, max: 10_000_000_000n }), { minLength: 1, maxLength: 4 }),
        fc.bigInt({ min: 1n, max: 99_999n }),
        async (debits, credits, priceCents) => {
          // Scale the credits so both sides hold the same total.
          const total = debits.reduce((s, x) => s + x, 0n)
          const weight = credits.reduce((s, x) => s + x, 0n)
          const scaled = credits.map((c) => (c * total) / weight)
          scaled[0]! += total - scaled.reduce((s, x) => s + x, 0n)
          fc.pre(scaled.every((c) => c > 0n))
          const store = new MemoryStore()
          const accountMap: Record<string, string> = {}
          const lines: NewJournalLine[] = [
            ...debits.map((raw, i) => ({ account: `assets:d${i}`, role: 'other' as const, side: 'debit' as const, amount: Money.fromRaw(raw, NATIVE, 7) })),
            ...scaled.map((raw, i) => ({ account: `income:c${i}`, role: 'other' as const, side: 'credit' as const, amount: Money.fromRaw(raw, NATIVE, 7) })),
          ]
          for (const l of lines) accountMap[l.account] = l.account
          await manual(store, lines)
          const price = Money.fromRaw(priceCents, USDC, 2).toString()
          expectBalanced(await exports(store, accountMap, [{ asset: NATIVE, price }]))
        },
      ),
      { numRuns: 100 },
    )
  })
})
