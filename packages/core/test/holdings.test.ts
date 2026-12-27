/**
 * Holdings report (issue #222): quantity from the journal's cash lines, cost
 * from the open lots of `costBasis()`, value from closing prices given by the
 * accountant, and every gap reported in `incompleteReasons`.
 */
import { describe, expect, it } from 'vitest'
import type { AssetId, Movement, NewMovement, Store } from '../src/index.js'
import {
  DEFAULT_STORED_CHART,
  MemoryStore,
  Money,
  NATIVE,
  ValidationError,
  asset,
  holdings,
  holdingsJson,
  openAccount,
  parseHoldingsPrices,
  reconcile,
  setTenantChart,
} from '../src/index.js'

const T = 'hold'
const A = `G${'A'.repeat(55)}`
const B = `G${'B'.repeat(55)}`
const OUTSIDE = `G${'D'.repeat(55)}`
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', ISSUER)
const EURC = asset('EURC', ISSUER)
const USD = 'USD' as AssetId
const xlm = (v: string) => Money.parse(v, NATIVE)
const usd = (v: string) => Money.parse(v, USD)
const usdc = (v: string) => Money.parse(v, USDC)
const day = (d: number) => new Date(Date.UTC(2026, 9, d))

let counter = 0

function books(clock: () => Date = () => day(1)) {
  return new MemoryStore({ now: clock })
}

/** Record a movement and, when given, its value (in USD unless `valueIn` says otherwise). */
async function move(
  store: Store,
  over: Partial<NewMovement> & { value?: string; valueIn?: Money },
): Promise<Movement> {
  counter += 1
  const { value, valueIn, ...rest } = over
  const [m] = (await store.transaction((tx) =>
    tx.insertMovements([{
      tenantId: T,
      network: 'testnet',
      source: 'horizon',
      externalId: `hold-${counter}`,
      account: A,
      direction: 'credit',
      kind: 'transfer',
      amount: xlm('100'),
      ledger: 1000 + counter,
      occurredAt: day(1),
      txHash: counter.toString(16).padStart(64, '0'),
      ...rest,
    }]),
  )).inserted
  const valued = valueIn ?? (value === undefined ? undefined : usd(value))
  if (valued !== undefined) {
    await store.transaction((tx) => tx.insertValuations([{
      movementId: m!.id, tenantId: T, reportingAsset: valued.asset, priceNumerator: 1n, priceDenominator: 1n,
      priceSource: 'test', priceTimestamp: m!.occurredAt, value: valued,
    }]))
  }
  return m!
}

/** Bought 100 XLM for 10 and 50 XLM for 20, sold 30 for 15, all in wallet A; journal posted. */
async function traded() {
  const store = books()
  await move(store, { amount: xlm('100'), occurredAt: day(1), value: '10' })
  await move(store, { amount: xlm('50'), occurredAt: day(2), value: '20' })
  await move(store, { direction: 'debit', amount: xlm('30'), occurredAt: day(3), counterparty: OUTSIDE, value: '15' })
  await reconcile({ store, tenantId: T })
  return store
}

describe('parseHoldingsPrices', () => {
  it('reads decimal prices, with or without a fraction, from repeated and comma-separated entries', () => {
    const prices = parseHoldingsPrices(['native=0.2512', ` ${USDC} = 1 , ${EURC}=1.10`], USD)
    expect([...prices.entries()]).toEqual([
      [NATIVE, { n: 2512n, d: 10000n }],
      [USDC, { n: 1n, d: 1n }],
      [EURC, { n: 110n, d: 100n }],
    ])
    expect(parseHoldingsPrices([], USD).size).toBe(0)
  })

  it('refuses malformed, duplicate and reporting-asset prices with a ValidationError naming the field', () => {
    const cases: readonly (readonly [readonly string[], RegExp])[] = [
      [['native=1,'], /an empty price/],
      [['native'], /"native" must be <asset>=<decimal>/],
      [['=0.5'], /"=0.5" must be <asset>=<decimal>/],
      [['XLM=0.5'], /Invalid asset id "XLM"/],
      [['USD=1'], /the reporting asset USD is worth 1/],
      [['native=1', 'native=2'], /duplicate price for native/],
      [['native=-1'], /"-1" is not a non-negative decimal price/],
      [['native=1e3'], /"1e3" is not a non-negative decimal price/],
      [['native=.5'], /".5" is not a non-negative decimal price/],
    ]
    for (const [entries, message] of cases) {
      let caught: unknown
      try {
        parseHoldingsPrices(entries, USD)
      } catch (err) {
        caught = err
      }
      expect(caught, entries.join(' ')).toBeInstanceOf(ValidationError)
      expect((caught as ValidationError).field, entries.join(' ')).toBe('price')
      expect((caught as Error).message, entries.join(' ')).toMatch(message)
    }
  })

  it('treats the reporting asset by its own id even when it is a Stellar asset', () => {
    expect(() => parseHoldingsPrices([`${USDC}=1`], USDC)).toThrow(/reporting asset USDC:.* is worth 1/)
    expect([...parseHoldingsPrices(['native=0.5'], USDC).keys()]).toEqual([NATIVE])
  })
})

describe('holdings', () => {
  it('values the journal balance at the closing price against the FIFO cost of the open lots', async () => {
    const store = await traded()
    const report = await holdings({ store, tenantId: T, prices: ['native=0.5'] })
    expect(report).toMatchObject({ asOf: null, knownAt: null, reportingAsset: USD, reportingDecimals: 7, method: 'fifo', all: false })
    expect(report.rows).toEqual([{
      entity: null,
      account: A,
      asset: NATIVE,
      decimals: 7,
      quantity: 1_200_000_000n,
      // FIFO: 70 left of the first lot (cost 7) and all 50 of the second (cost 20).
      cost: 270_000_000n,
      price: { n: 5n, d: 10n },
      marketValue: 600_000_000n,
      unrealisedGain: 330_000_000n,
      unknownCostUnits: 0n,
      lotQuantity: 1_200_000_000n,
      lotMismatch: false,
    }])
    expect(report.assetTotals).toEqual([{
      asset: NATIVE,
      decimals: 7,
      quantity: 1_200_000_000n,
      cost: 270_000_000n,
      price: { n: 5n, d: 10n },
      marketValue: 600_000_000n,
      unrealisedGain: 330_000_000n,
      unknownCostUnits: 0n,
      lotQuantity: 1_200_000_000n,
      lotMismatch: false,
    }])
    expect(report.grandTotal).toEqual({
      reportingAsset: USD,
      decimals: 7,
      cost: 270_000_000n,
      marketValue: 600_000_000n,
      unrealisedGain: 330_000_000n,
      complete: true,
      incompleteReasons: [],
    })
  })

  it('takes cost from the newest lots under LIFO', async () => {
    const store = await traded()
    const report = await holdings({ store, tenantId: T, method: 'lifo', prices: ['native=0.5'] })
    expect(report.method).toBe('lifo')
    // LIFO: the sale took 30 of the 50 bought at 0.40, leaving 20 (cost 8) and the 100 at 0.10 (cost 10).
    expect(report.rows.map((r) => [r.cost, r.unrealisedGain])).toEqual([[180_000_000n, 420_000_000n]])
  })

  it('refuses an unknown cost basis method', async () => {
    const store = books()
    await expect(holdings({ store, tenantId: T, method: 'avg' as never })).rejects.toThrow(
      /unknown cost basis method "avg"; use fifo or lifo/,
    )
    await expect(holdings({ store, tenantId: T, method: 'avg' as never })).rejects.toBeInstanceOf(ValidationError)
  })

  it('leaves an unpriced asset without market value or gain and says why the total is incomplete', async () => {
    const store = await traded()
    const report = await holdings({ store, tenantId: T })
    expect(report.rows.map((r) => [r.price, r.marketValue, r.unrealisedGain, r.cost])).toEqual([[null, null, null, 270_000_000n]])
    expect(report.assetTotals.map((t) => [t.price, t.marketValue, t.unrealisedGain])).toEqual([[null, null, null]])
    expect(report.grandTotal).toEqual({
      reportingAsset: USD,
      decimals: 7,
      cost: 270_000_000n,
      marketValue: null,
      unrealisedGain: null,
      complete: false,
      incompleteReasons: ['no price for native'],
    })
  })

  it('values a holding at zero for a zero price', async () => {
    const store = await traded()
    const report = await holdings({ store, tenantId: T, prices: ['native=0'] })
    expect(report.rows.map((r) => [r.price, r.marketValue, r.unrealisedGain])).toEqual([[{ n: 0n, d: 1n }, 0n, -270_000_000n]])
    expect(report.grandTotal.complete).toBe(true)
  })

  it('stops at the exclusive asOf date for both the journal and the lots', async () => {
    const store = await traded()
    const asOf = day(3)
    const report = await holdings({ store, tenantId: T, asOf, prices: ['native=0.5'] })
    expect(report.asOf).toEqual(asOf)
    expect(report.rows.map((r) => [r.quantity, r.cost, r.lotQuantity, r.lotMismatch])).toEqual([[1_500_000_000n, 300_000_000n, 1_500_000_000n, false]])
    const before = await holdings({ store, tenantId: T, asOf: day(1) })
    expect(before.rows).toEqual([])
    expect(before.assetTotals).toEqual([])
    expect(before.grandTotal).toMatchObject({ cost: 0n, marketValue: null, unrealisedGain: 0n, complete: true, incompleteReasons: [] })
  })

  it('reproduces the journal as known at an instant', async () => {
    let clock = day(10)
    const store = books(() => clock)
    await move(store, { amount: xlm('100'), occurredAt: day(1), value: '10' })
    await reconcile({ store, tenantId: T })
    clock = day(20)
    await move(store, { amount: xlm('40'), occurredAt: day(2), value: '4' })
    await reconcile({ store, tenantId: T })

    const now = await holdings({ store, tenantId: T, prices: ['native=1'] })
    expect(now.rows.map((r) => [r.quantity, r.lotMismatch])).toEqual([[1_400_000_000n, false]])

    const knownAt = day(15)
    const then = await holdings({ store, tenantId: T, knownAt, prices: ['native=1'] })
    expect(then.knownAt).toEqual(knownAt)
    // The journal is as it was on day 15, but the lots come from every movement now stored.
    expect(then.rows.map((r) => [r.quantity, r.lotQuantity, r.lotMismatch, r.unrealisedGain])).toEqual([
      [1_000_000_000n, 1_400_000_000n, true, null],
    ])
    expect(then.assetTotals.map((t) => t.lotMismatch)).toEqual([true])
    expect(then.grandTotal.incompleteReasons).toEqual([`open lots for native in ${A} differ from the journal balance`])
    expect(then.grandTotal.unrealisedGain).toBeNull()
    expect(then.grandTotal.marketValue).toBe(1_000_000_000n)
  })

  it('hides wallets with a zero balance unless all is set', async () => {
    const store = books()
    await move(store, { amount: xlm('100'), occurredAt: day(1), value: '10' })
    await move(store, { direction: 'debit', amount: xlm('100'), occurredAt: day(2), counterparty: OUTSIDE, value: '30' })
    await move(store, { account: B, amount: xlm('5'), occurredAt: day(2), value: '1' })
    await reconcile({ store, tenantId: T })

    const shown = await holdings({ store, tenantId: T, prices: ['native=0.2'] })
    expect(shown.all).toBe(false)
    expect(shown.rows.map((r) => [r.account, r.quantity])).toEqual([[B, 50_000_000n]])

    const all = await holdings({ store, tenantId: T, all: true, prices: ['native=0.2'] })
    expect(all.all).toBe(true)
    expect(all.rows.map((r) => [r.account, r.quantity, r.cost, r.marketValue, r.unrealisedGain])).toEqual([
      [A, 0n, 0n, 0n, 0n],
      [B, 50_000_000n, 10_000_000n, 10_000_000n, 0n],
    ])
    expect(all.assetTotals.map((t) => [t.asset, t.quantity, t.cost, t.marketValue, t.unrealisedGain])).toEqual([
      [NATIVE, 50_000_000n, 10_000_000n, 10_000_000n, 0n],
    ])
  })

  it('values the reporting asset itself at one, and other assets at their price', async () => {
    const store = books()
    await move(store, { amount: usdc('25'), occurredAt: day(1), valueIn: usdc('25') })
    await move(store, { amount: xlm('100'), occurredAt: day(1), valueIn: usdc('10') })
    await reconcile({ store, tenantId: T })

    const report = await holdings({ store, tenantId: T, reportingAsset: USDC, prices: ['native=0.25'] })
    expect(report.reportingAsset).toBe(USDC)
    expect(report.rows.map((r) => [r.asset, r.quantity, r.cost, r.price, r.marketValue, r.unrealisedGain])).toEqual([
      [USDC, 250_000_000n, 250_000_000n, { n: 10_000_000n, d: 10_000_000n }, 250_000_000n, 0n],
      [NATIVE, 1_000_000_000n, 100_000_000n, { n: 25n, d: 100n }, 250_000_000n, 150_000_000n],
    ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
    expect(report.assetTotals.map((t) => t.asset)).toEqual([USDC, NATIVE].sort())
    expect(report.grandTotal).toMatchObject({ reportingAsset: USDC, cost: 350_000_000n, marketValue: 500_000_000n, unrealisedGain: 150_000_000n, complete: true })

    // The reporting asset is taken from the stored valuations when none is given.
    expect((await holdings({ store, tenantId: T, prices: ['native=0.25'] })).reportingAsset).toBe(USDC)
  })

  it('sums only the priced rows into the grand total market value', async () => {
    const store = books()
    await move(store, { amount: usdc('25'), occurredAt: day(1), value: '25' })
    await move(store, { amount: xlm('100'), occurredAt: day(1), value: '10' })
    await reconcile({ store, tenantId: T })

    const report = await holdings({ store, tenantId: T, prices: ['native=0.3'] })
    const byAsset = new Map(report.rows.map((r) => [r.asset, r]))
    expect(byAsset.get(NATIVE)).toMatchObject({ marketValue: 300_000_000n, unrealisedGain: 200_000_000n })
    expect(byAsset.get(USDC)).toMatchObject({ price: null, marketValue: null, unrealisedGain: null, cost: 250_000_000n })
    expect(report.grandTotal).toMatchObject({
      cost: 350_000_000n,
      marketValue: 300_000_000n,
      unrealisedGain: null,
      complete: false,
      incompleteReasons: [`no price for ${USDC}`],
    })
  })

  it('counts units of unknown cost from an opening balance and suppresses their gain', async () => {
    const store = books()
    await openAccount(store, { tenantId: T, network: 'testnet', account: A, ledger: 10, occurredAt: day(1), balances: [{ amount: xlm('100'), lastModifiedLedger: 9 }] })
    await move(store, { amount: xlm('20'), occurredAt: day(2), value: '4' })
    await reconcile({ store, tenantId: T })

    const unknown = await holdings({ store, tenantId: T, prices: ['native=0.5'] })
    expect(unknown.rows.map((r) => [r.quantity, r.cost, r.unknownCostUnits, r.lotQuantity, r.marketValue, r.unrealisedGain])).toEqual([
      [1_200_000_000n, 40_000_000n, 1_000_000_000n, 1_200_000_000n, 600_000_000n, null],
    ])
    expect(unknown.assetTotals[0]).toMatchObject({ unknownCostUnits: 1_000_000_000n, unrealisedGain: null, marketValue: 600_000_000n })
    expect(unknown.grandTotal.incompleteReasons).toEqual([`unknown cost for 100.0000000 native in ${A}`])
    expect(unknown.grandTotal.complete).toBe(false)

    const known = await holdings({ store, tenantId: T, prices: ['native=0.5'], openingCosts: { [A]: { native: usd('30') } } })
    expect(known.rows.map((r) => [r.cost, r.unknownCostUnits, r.unrealisedGain])).toEqual([[340_000_000n, 0n, 260_000_000n]])
    expect(known.grandTotal).toMatchObject({ complete: true, unrealisedGain: 260_000_000n })
  })

  it('refuses opening costs in another asset or with other decimals than the reporting asset', async () => {
    const store = books()
    await expect(holdings({ store, tenantId: T, openingCosts: { [A]: { native: usdc('30') } } })).rejects.toThrow(
      `opening cost is in ${USDC}; expected the reporting asset USD`,
    )
    await expect(
      holdings({ store, tenantId: T, openingCosts: { [A]: { native: Money.fromRaw(30n, USD, 2) } } }),
    ).rejects.toThrow('opening cost has 2 decimals; expected 7 for USD')
  })

  it('refuses stored valuations it cannot report in one currency', async () => {
    const mixed = books()
    await move(mixed, { amount: xlm('1'), value: '1' })
    await move(mixed, { amount: xlm('1'), valueIn: usdc('1') })
    await expect(holdings({ store: mixed, tenantId: T })).rejects.toThrow(
      `stored valuations use mixed reporting assets (${[USD, USDC].sort().join(', ')}); cannot mix currencies in one report`,
    )

    const inUsd = books()
    await move(inUsd, { amount: xlm('1'), value: '1' })
    await expect(holdings({ store: inUsd, tenantId: T, reportingAsset: USDC })).rejects.toThrow(
      `stored valuations use USD; cannot report in ${USDC}`,
    )
    // Confirming the stored reporting asset is fine.
    expect((await holdings({ store: inUsd, tenantId: T, reportingAsset: USD })).reportingAsset).toBe(USD)

    const mismatched = books()
    const m = await move(mismatched, { amount: xlm('1') })
    await mismatched.transaction((tx) => tx.insertValuations([{
      movementId: m.id, tenantId: T, reportingAsset: USD, priceNumerator: 1n, priceDenominator: 1n,
      priceSource: 'test', priceTimestamp: m.occurredAt, value: usdc('1'),
    }]))
    await expect(holdings({ store: mismatched, tenantId: T })).rejects.toThrow(
      `stored valuation ${m.id} is in ${USDC}, not USD`,
    )

    const decimals = books()
    await move(decimals, { amount: xlm('1'), valueIn: Money.fromRaw(100n, USD, 2) })
    await expect(holdings({ store: decimals, tenantId: T })).rejects.toThrow(
      'stored valuations of USD use mixed decimals (7 and 2)',
    )
  })

  it('reports in the decimals of the stored valuations', async () => {
    const store = books()
    await move(store, { amount: xlm('100'), valueIn: Money.fromRaw(1234n, USD, 7) })
    await reconcile({ store, tenantId: T })
    const report = await holdings({ store, tenantId: T, prices: ['native=0.01'] })
    expect(report.reportingDecimals).toBe(7)
    expect(report.rows.map((r) => [r.cost, r.marketValue, r.unrealisedGain])).toEqual([[1234n, 10_000_000n, 10_000_000n - 1234n]])
  })

  it('attributes rows to entities and filters by entity, sorting unassigned wallets first', async () => {
    const store = books()
    await store.transaction(async (tx) => {
      await tx.insertEntity({ tenantId: T, id: 'beta', name: 'Beta' })
      await tx.assignAccountEntity({ tenantId: T, network: 'testnet', account: B, entityId: 'beta' })
    })
    await move(store, { account: B, amount: xlm('10'), value: '1' })
    await move(store, { account: A, amount: xlm('20'), value: '2' })
    await reconcile({ store, tenantId: T })

    const everyone = await holdings({ store, tenantId: T, prices: ['native=1'] })
    expect(everyone.rows.map((r) => [r.entity, r.account, r.quantity])).toEqual([
      [null, A, 200_000_000n],
      ['beta', B, 100_000_000n],
    ])
    expect(everyone.assetTotals.map((t) => [t.quantity, t.cost, t.marketValue])).toEqual([[300_000_000n, 30_000_000n, 300_000_000n]])

    const beta = await holdings({ store, tenantId: T, entityId: 'beta', prices: ['native=1'] })
    expect(beta.rows.map((r) => [r.entity, r.account, r.quantity, r.cost])).toEqual([['beta', B, 100_000_000n, 10_000_000n]])
    expect(beta.grandTotal).toMatchObject({ cost: 10_000_000n, marketValue: 100_000_000n, unrealisedGain: 90_000_000n })

    const nobody = await holdings({ store, tenantId: T, entityId: 'gamma' })
    expect(nobody.rows).toEqual([])
  })

  it("takes a row's entity from the first line of the wallet that has one", async () => {
    const store = books()
    await store.transaction((tx) => tx.insertEntity({ tenantId: T, id: 'alpha', name: 'Alpha' }))
    // An unassigned wallet: the first movement has no entity, the second was tagged with one.
    await move(store, { amount: xlm('10'), occurredAt: day(1), value: '1' })
    await move(store, { amount: xlm('5'), occurredAt: day(2), value: '1', entityId: 'alpha' })
    await reconcile({ store, tenantId: T })
    const report = await holdings({ store, tenantId: T, prices: ['native=1'] })
    expect(report.rows.map((r) => [r.entity, r.account, r.quantity])).toEqual([['alpha', A, 150_000_000n]])
    // Filtering by entity keeps only the tagged line.
    const alpha = await holdings({ store, tenantId: T, entityId: 'alpha', prices: ['native=1'] })
    expect(alpha.rows.map((r) => [r.entity, r.quantity, r.lotQuantity, r.lotMismatch])).toEqual([['alpha', 50_000_000n, 150_000_000n, true]])
  })

  it('reads wallets back from a custom cash template and keeps lines posted under an older chart', async () => {
    const store = books()
    // Posted under the default chart.
    await move(store, { amount: xlm('10'), value: '1' })
    await reconcile({ store, tenantId: T })
    // Then the chart moves wallets to a custom code without the network.
    await setTenantChart({ store, tenantId: T, chart: { ...DEFAULT_STORED_CHART, cash: '1000-wallet.{account}' } })
    await move(store, { amount: xlm('5'), value: '1' })
    await reconcile({ store, tenantId: T })
    // The wallet is given an entity only after both lines were posted, so the lines carry none.
    await store.transaction(async (tx) => {
      await tx.insertEntity({ tenantId: T, id: 'alpha', name: 'Alpha' })
      await tx.assignAccountEntity({ tenantId: T, network: 'testnet', account: A, entityId: 'alpha' })
    })

    const report = await holdings({ store, tenantId: T, prices: ['native=1'] })
    // The line under the custom template maps back to the wallet, so its lots are found and its
    // entity comes from the wallet alone (the template has no network). The old default-chart
    // code no longer parses, so it is a row of its own with no wallet, entity or lots.
    expect(report.rows.map((r) => [r.entity, r.account, r.quantity, r.lotQuantity, r.lotMismatch])).toEqual([
      [null, `assets:stellar:testnet:${A}`, 100_000_000n, 0n, true],
      ['alpha', A, 50_000_000n, 150_000_000n, true],
    ])
    expect(report.grandTotal.incompleteReasons).toEqual([
      `open lots for native in assets:stellar:testnet:${A} differ from the journal balance`,
      `open lots for native in ${A} differ from the journal balance`,
    ])
  })

  it('reads the network back from a custom template that keeps it', async () => {
    const store = books()
    await setTenantChart({ store, tenantId: T, chart: { ...DEFAULT_STORED_CHART, cash: '1000 (wallet) {network}/{account}' } })
    await move(store, { amount: xlm('10'), value: '1' })
    await reconcile({ store, tenantId: T })
    // The same address is a wallet of two entities on two networks; the line's network picks one.
    await store.transaction(async (tx) => {
      await tx.insertEntity({ tenantId: T, id: 'alpha', name: 'Alpha' })
      await tx.insertEntity({ tenantId: T, id: 'other', name: 'Other' })
      await tx.assignAccountEntity({ tenantId: T, network: 'pubnet', account: A, entityId: 'other' })
      await tx.assignAccountEntity({ tenantId: T, network: 'testnet', account: A, entityId: 'alpha' })
    })
    const report = await holdings({ store, tenantId: T, prices: ['native=1'] })
    expect(report.rows.map((r) => [r.entity, r.account, r.quantity, r.lotMismatch])).toEqual([['alpha', A, 100_000_000n, false]])
  })
})

describe('holdingsJson', () => {
  it('renders amounts as decimal strings in the reporting decimals and prices in their own places', async () => {
    const store = await traded()
    const asOf = day(30)
    const knownAt = day(28)
    const json = holdingsJson(await holdings({ store, tenantId: T, asOf, knownAt, prices: ['native=0.50'] }))
    expect(json).toEqual({
      asOf: asOf.toISOString(),
      knownAt: knownAt.toISOString(),
      reportingAsset: 'USD',
      reportingDecimals: 7,
      method: 'fifo',
      all: false,
      rows: [{
        entity: null,
        account: A,
        asset: 'native',
        quantity: '120.0000000',
        cost: '27.0000000',
        price: '0.50',
        marketValue: '60.0000000',
        unrealisedGain: '33.0000000',
        unknownCostUnits: '0.0000000',
        lotQuantity: '120.0000000',
        lotMismatch: false,
      }],
      assetTotals: [{
        asset: 'native',
        quantity: '120.0000000',
        cost: '27.0000000',
        price: '0.50',
        marketValue: '60.0000000',
        unrealisedGain: '33.0000000',
        unknownCostUnits: '0.0000000',
        lotQuantity: '120.0000000',
        lotMismatch: false,
      }],
      grandTotal: {
        reportingAsset: 'USD',
        cost: '27.0000000',
        marketValue: '60.0000000',
        unrealisedGain: '33.0000000',
        complete: true,
        incompleteReasons: [],
      },
    })
    expect(JSON.parse(JSON.stringify(json))).toEqual(json)
  })

  it('renders missing prices, values and gains as null, and a whole price without a fraction', async () => {
    const store = books()
    await move(store, { amount: xlm('100'), value: '10' })
    await move(store, { amount: usdc('3'), value: '3' })
    await reconcile({ store, tenantId: T })
    const unpriced = holdingsJson(await holdings({ store, tenantId: T }))
    expect(unpriced.asOf).toBeNull()
    expect(unpriced.knownAt).toBeNull()
    expect(unpriced.rows.map((r) => [r.asset, r.price, r.marketValue, r.unrealisedGain])).toEqual(
      [[NATIVE, null, null, null], [USDC, null, null, null]].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    )
    expect(unpriced.assetTotals.every((t) => t.price === null && t.marketValue === null && t.unrealisedGain === null)).toBe(true)
    expect(unpriced.grandTotal).toEqual({
      reportingAsset: 'USD',
      cost: '13.0000000',
      marketValue: null,
      unrealisedGain: null,
      complete: false,
      incompleteReasons: [`no price for ${[NATIVE, USDC].sort()[0]}`, `no price for ${[NATIVE, USDC].sort()[1]}`],
    })

    const whole = holdingsJson(await holdings({ store, tenantId: T, prices: [`native=2,${USDC}=1`] }))
    expect(whole.rows.map((r) => [r.asset, r.price, r.marketValue, r.unrealisedGain])).toEqual(
      [[NATIVE, '2', '200.0000000', '190.0000000'], [USDC, '1', '3.0000000', '0.0000000']].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    )
  })
})
