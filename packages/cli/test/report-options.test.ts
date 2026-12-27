/**
 * nostro report: dimensions, entities and as-of/known-at filters on every
 * report, assets without decimals, books that do not balance, receivables
 * without a due date, a partly disagreeing intercompany report, and the lots
 * behind gains and holdings (openings, unvalued credits, own transfers).
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { beforeAll, describe, expect, it } from 'vitest'
import type { AssetId, NewMovement } from '@nostro-labs/nostro'
import { MapPriceSource, Money, NATIVE, asset, contractAsset, openAccount, reconcile, valueMovements } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { A, B, migrated, nostro } from './helpers.js'

const T = 'default'
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
/** A SEP-41 token with no decimals. */
const TOKEN = contractAsset(`C${'A'.repeat(55)}`)
const USD = 'USD' as AssetId
const C = `G${'C'.repeat(55)}`

async function withStore<R>(cwd: string, fn: (store: SqliteStore) => Promise<R>): Promise<R> {
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  try {
    return await fn(store)
  } finally {
    await store.close()
  }
}

/** Alpha's USDC sale tagged project=apollo, a token entry with no decimals, and an expectation with no due date. */
async function taggedBooks(): Promise<string> {
  const cwd = await migrated()
  await withStore(cwd, (store) => store.transaction(async (tx) => {
    await tx.insertEntity({ tenantId: T, id: 'alpha', name: 'Alpha' })
    await tx.postJournalEntry({
      tenantId: T, kind: 'manual', effectiveAt: new Date('2026-10-05T12:00:00Z'), description: 'Sale',
      lines: [
        { account: 'assets:bank', role: 'other', side: 'debit', amount: Money.parse('10', USDC), entityId: 'alpha', dimensions: { project: 'apollo' } },
        { account: 'income:sales', role: 'other', side: 'credit', amount: Money.parse('10', USDC), entityId: 'alpha' },
      ],
    })
    await tx.postJournalEntry({
      tenantId: T, kind: 'manual', effectiveAt: new Date('2026-10-06T12:00:00Z'), description: 'Tokens',
      lines: [
        { account: 'assets:tokens', role: 'other', side: 'debit', amount: Money.fromRaw(5n, TOKEN, 0) },
        { account: 'income:tokens', role: 'other', side: 'credit', amount: Money.fromRaw(5n, TOKEN, 0) },
      ],
    })
    await tx.insertExpectation({ tenantId: T, reference: 'NO-DUE', account: A, amount: Money.parse('4', NATIVE) })
  }))
  return cwd
}

describe('reports over tagged books', () => {
  let cwd: string
  beforeAll(async () => {
    cwd = await taggedBooks()
  }, 30_000)

  it('splits the trial balance by a dimension, as text and JSON, and prints amounts with no decimals', async () => {
    const text = await nostro(cwd, ['report', 'trial-balance', '--by', 'project'])
    expect(text).toMatchObject({ code: 0, stderr: '' })
    expect(text.stdout).toBe(
      'Account        Dimension  Asset                 Debits      Credits     Net\n' +
        'assets:bank    apollo     USDC:GA5Z...KZVN      10.0000000  0.0000000   10.0000000\n' +
        'assets:tokens             contract:CAAA...AAAA  5           0           5\n' +
        'income:sales              USDC:GA5Z...KZVN      0.0000000   10.0000000  -10.0000000\n' +
        'income:tokens             contract:CAAA...AAAA  0           5           -5\n' +
        '\nBalanced: yes\n',
    )
    const json = JSON.parse((await nostro(cwd, ['report', 'trial-balance', '--by', 'project', '--json'])).stdout)
    expect(json.lines.map((l: { account: string; dimension: string }) => [l.account, l.dimension])).toEqual([
      ['assets:bank', 'apollo'], ['assets:tokens', ''], ['income:sales', ''], ['income:tokens', ''],
    ])
    expect(json.assetTotals).toContainEqual({ asset: TOKEN, net: '0' })
  })

  it('keeps to one entity in the trial balance, balance sheet and ledger', async () => {
    const tb = await nostro(cwd, ['report', 'trial-balance', '--entity', 'alpha'])
    expect(tb.code).toBe(0)
    expect(tb.stdout).not.toContain('tokens')
    expect(tb.stdout).toMatch(/^income:sales +USDC:GA5Z\.\.\.KZVN +0\.0000000 +10\.0000000 +-10\.0000000$/m)

    const bs = await nostro(cwd, ['report', 'balance-sheet', '--as-of', '2030-01-01', '--known-at', '2030-01-01', '--entity', 'alpha'])
    expect(bs).toMatchObject({ code: 0, stderr: '' })
    expect(bs.stdout).toBe(
      '\n=== ASSET ===\nassets:bank  USDC:GA5Z...KZVN  10.0000000\n' +
        '\n=== CURRENT EARNINGS ===\n(net income)  USDC:GA5Z...KZVN  10.0000000\n' +
        '\nBalanced: yes\n',
    )
    const before = JSON.parse((await nostro(cwd, ['report', 'balance-sheet', '--as-of', '2026-10-01', '--json'])).stdout)
    expect(before).toMatchObject({ asOf: '2026-10-01T00:00:00.000Z', balanced: true, currentEarnings: [] })

    const ledger = await nostro(cwd, ['report', 'ledger', '--account', 'assets:bank', '--asset', USDC, '--to', '2026-10-05T12:00:00Z', '--entity', 'alpha'])
    expect(ledger.code).toBe(0)
    expect(ledger.stdout).toContain('Opening balance: 0.0000000\n')
    expect(ledger.stdout).not.toContain('Sale')
    expect(ledger.stdout).toContain('Closing balance: 0.0000000\n')
  })

  it('takes --from and --known-at for the income statement', async () => {
    const run = await nostro(cwd, ['report', 'income', '--from', '2026-10-06', '--known-at', '2030-01-01'])
    expect(run).toMatchObject({ code: 0, stderr: '' })
    expect(run.stdout).toBe(
      '\n=== INCOME ===\nincome:sales   USDC:GA5Z...KZVN      0.0000000\nincome:tokens  contract:CAAA...AAAA  5\n' +
        '\n=== EXPENSES ===\n' +
        '\n=== NET RESULT ===\ncontract:CAAA...AAAA  5\nUSDC:GA5Z...KZVN      0.0000000\n',
    )
    const unknown = JSON.parse((await nostro(cwd, ['report', 'income', '--known-at', '2000-01-01', '--json'])).stdout)
    expect(unknown).toMatchObject({ lines: [], netResult: [] })
  })

  it('lists a receivable with no due date in JSON and CSV', async () => {
    const json = JSON.parse((await nostro(cwd, ['report', 'aging', '--json'])).stdout)
    expect(json.receivables.items).toEqual([expect.objectContaining({
      reference: 'NO-DUE', direction: 'credit', remainingAmount: '4.0000000', dueAt: null, daysPastDue: null, bucket: 'no_due_date',
    })])
    expect(json.payables).toEqual({ items: [], byAsset: [] })
    const csv = (await nostro(cwd, ['report', 'aging', '--csv'])).stdout.split('\r\n')
    expect(csv[1]).toMatch(new RegExp(`^receivable,[0-9a-f-]{36},NO-DUE,,${A},credit,native,4\\.0000000,4\\.0000000,,,no_due_date,$`))
    expect(csv).toHaveLength(3)
  })
})

describe('reports over books that do not balance', () => {
  it('says so, and exits 1, in the trial balance and the balance sheet', async () => {
    const cwd = await taggedBooks()
    const db = new Database(join(cwd, 'nostro.db'))
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'journal_lines'").all() as { name: string }[]) {
      db.exec(`DROP TRIGGER ${name}`)
    }
    // Double the sale's credit behind the store's back.
    db.prepare("UPDATE journal_lines SET amount = '200000000' WHERE account = 'income:sales'").run()
    db.close()

    const tb = await nostro(cwd, ['report', 'trial-balance'])
    expect(tb.code).toBe(1)
    expect(tb.stdout).toMatch(/^income:sales +USDC:GA5Z\.\.\.KZVN +0\.0000000 +20\.0000000 +-20\.0000000$/m)
    expect(tb.stdout.endsWith('\nBalanced: NO — entries do not balance\n')).toBe(true)
    expect(JSON.parse((await nostro(cwd, ['report', 'trial-balance', '--json'])).stdout)).toMatchObject({ balanced: false })

    const bs = await nostro(cwd, ['report', 'balance-sheet'])
    expect(bs.code).toBe(1)
    expect(bs.stdout.endsWith('\nBalanced: NO\n')).toBe(true)
  })
})

describe('reports over empty books', () => {
  it('prints the income statement headings with nothing under them', async () => {
    const run = await nostro(await migrated(), ['report', 'income'])
    expect(run).toMatchObject({ code: 0, stdout: '\n=== INCOME ===\n\n=== EXPENSES ===\n\n=== NET RESULT ===\n' })
  })
})

describe('intercompany pairs that partly disagree', () => {
  it('marks only the asset whose second leg is not yet posted', async () => {
    const cwd = await migrated()
    await withStore(cwd, async (store) => {
      await store.transaction(async (tx) => {
        await tx.insertEntity({ tenantId: T, id: 'alpha', name: 'Alpha' })
        await tx.insertEntity({ tenantId: T, id: 'beta', name: 'Beta' })
        await tx.assignAccountEntity({ tenantId: T, network: 'testnet', account: A, entityId: 'alpha' })
        await tx.assignAccountEntity({ tenantId: T, network: 'testnet', account: B, entityId: 'beta' })
        const leg = (account: string, counterparty: string, direction: 'debit' | 'credit', externalId: string, hash: string, amount: Money, at: string): NewMovement => ({
          tenantId: T, account, network: 'testnet', source: 'fixture', externalId, direction, kind: 'transfer',
          amount, counterparty, txHash: hash, occurredAt: new Date(at), ledger: 3,
        })
        await tx.insertMovements([
          leg(A, B, 'debit', 'xlm-out', 'a'.repeat(64), Money.parse('5', NATIVE), '2026-10-07'),
          leg(B, A, 'credit', 'xlm-in', 'a'.repeat(64), Money.parse('5', NATIVE), '2026-10-07'),
          leg(A, B, 'debit', 'usdc-out', 'b'.repeat(64), Money.parse('2', USDC), '2026-10-07'),
          leg(B, A, 'credit', 'usdc-in', 'b'.repeat(64), Money.parse('2', USDC), '2026-10-20'),
        ])
      })
      await reconcile({ store, tenantId: T })
    })
    const run = await nostro(cwd, ['report', 'intercompany', '--as-of', '2026-10-10'])
    expect(run.code, run.stderr).toBe(1)
    const [, agreement] = run.stdout.split('DISAGREEMENT')
    expect(agreement).toMatch(/\nalpha \(Alpha\) +beta \(Beta\) +XLM +yes\n/)
    expect(agreement).toMatch(/\nalpha \(Alpha\) +beta \(Beta\) +USDC:GA5Z\.\.\.KZVN +NO\n/)
  })
})

/**
 * A opens with 100 XLM on 2026-09-01; is paid 25 (valued at 0.10 USD) on 10-05; pays 5 out on
 * 10-06 and 3 to its own wallet B on 10-07, then is paid 2 on 10-08, none of these valued; the
 * last is not reconciled, so A's lots hold 2 XLM more than its journal.
 */
async function lotBooks(): Promise<string> {
  const cwd = await migrated()
  const mv = (account: string, counterparty: string, direction: 'debit' | 'credit', id: string, value: string, day: string, hash: string, ledger: number): NewMovement => ({
    tenantId: T, account, network: 'testnet', source: 'fixture', externalId: id, direction, kind: 'transfer',
    amount: Money.parse(value, NATIVE), counterparty, txHash: hash, occurredAt: new Date(`${day}T12:00:00Z`), ledger,
  })
  await withStore(cwd, async (store) => {
    await openAccount(store, {
      tenantId: T, network: 'testnet', account: A, ledger: 1, occurredAt: new Date('2026-09-01T00:00:00Z'),
      balances: [{ amount: Money.parse('100', NATIVE), lastModifiedLedger: 1 }],
    })
    await store.transaction((tx) => tx.insertMovements([mv(A, C, 'credit', 'in', '25', '2026-10-05', 'a'.repeat(64), 10)]))
    await reconcile({ store, tenantId: T })
    await valueMovements({
      store, tenantId: T, reportingAsset: USD,
      priceSource: new MapPriceSource([{ base: NATIVE, quote: USD, price: { n: 1n, d: 10n }, source: 'test', timestamp: new Date('2026-10-05') }]),
    })
    await store.transaction((tx) => tx.insertMovements([
      mv(A, C, 'debit', 'out', '5', '2026-10-06', 'b'.repeat(64), 11),
      mv(A, B, 'debit', 'own-out', '3', '2026-10-07', 'c'.repeat(64), 12),
      mv(B, A, 'credit', 'own-in', '3', '2026-10-07', 'c'.repeat(64), 12),
    ]))
    await reconcile({ store, tenantId: T })
    // Not reconciled yet: a lot, but not in the journal.
    await store.transaction((tx) => tx.insertMovements([mv(A, C, 'credit', 'in2', '2', '2026-10-08', 'd'.repeat(64), 13)]))
  })
  writeFileSync(join(cwd, 'costs.json'), JSON.stringify({ [A]: { native: '10' } }))
  return cwd
}

describe('gains and holdings over lots', () => {
  let cwd: string
  beforeAll(async () => {
    cwd = await lotBooks()
  }, 30_000)

  it('shows unpriced disposals, own transfers, opening lots of unknown cost, and says what is missing', async () => {
    const run = await nostro(cwd, ['report', 'gains', '--asset', 'native'])
    expect(run).toMatchObject({ code: 0, stderr: '' })
    const out = run.stdout
    expect(out).toContain('\nRealised gains: XLM (FIFO) → USD\n\n=== DISPOSALS ===\n')
    expect(out).not.toContain('Period:')
    expect(out).toMatch(/\n2026-10-06  [0-9a-f]{8}  5\.0000000  —         0\.0000000  —\n/)
    expect(out).toContain('\nTotal proceeds: —\nTotal cost:     0.0000000\nRealised gain:  —\n')
    expect(out).toContain(
      '\n=== TRANSFERS BETWEEN OWN WALLETS (no gain) ===\n' +
        'Date        From         To           Amount     Cost carried\n' +
        '2026-10-07  GAAA...AWHF  GAAQ...DZ7H  3.0000000  0.0000000\n',
    )
    expect(out).toContain('\n2026-09-01  opening   GAAA...AWHF  92.0000000  unknown\n')
    expect(out).toMatch(/\n2026-10-05  [0-9a-f]{8}  GAAA\.\.\.AWHF  25\.0000000  2\.5000000\n/)
    expect(out).toContain('\n2026-09-01  opening   GAAQ...DZ7H  3.0000000   unknown\n')
    expect(out).toMatch(/\n2026-10-08  [0-9a-f]{8}  GAAA\.\.\.AWHF  2\.0000000   unknown\n/)
    expect(out).toContain('\nNote: 1 credit(s) had no valuation; their lots have an unknown cost.\nRun "nostro value" to fetch prices, then re-run this report.\n')
    expect(out).toContain('\nNote: 1 opening balance(s) have no cost; their lots have an unknown cost.\n')
  })

  it('prints the period it was given, open at either end', async () => {
    const from = await nostro(cwd, ['report', 'gains', '--asset', 'native', '--from', '2026-10-06'])
    expect(from.code).toBe(0)
    expect(from.stdout).toContain('\nPeriod: 2026-10-06 – (present)\n')
    const to = await nostro(cwd, ['report', 'gains', '--asset', 'native', '--to', '2026-10-06'])
    expect(to.code).toBe(0)
    expect(to.stdout).toContain('\nPeriod: (all) – 2026-10-06\n')
    expect(to.stdout).toContain('\nNo disposals in period.\n')
    expect(to.stdout).not.toContain('TRANSFERS')
  })

  it('costs the opening lots from --opening-costs', async () => {
    const run = await nostro(cwd, ['report', 'gains', '--asset', 'native', '--opening-costs', 'costs.json'])
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('\nTotal proceeds: —\nTotal cost:     0.5000000\n')
    expect(run.stdout).toContain('\n2026-09-01  opening   GAAA...AWHF  92.0000000  9.2000000\n')
    expect(run.stdout).toContain('2026-10-07  GAAA...AWHF  GAAQ...DZ7H  3.0000000  0.3000000\n')
    expect(run.stdout).not.toContain('opening balance(s) have no cost')
    const json = JSON.parse((await nostro(cwd, ['report', 'gains', '--asset', 'native', '--opening-costs', 'costs.json', '--reporting-asset', 'USD', '--json'])).stdout)
    expect(json).toMatchObject({ reportingAsset: 'USD', unvaluedOpenings: [], totalCost: '0.5000000', realizedGain: null })
  })

  it('refuses a reporting asset other than the one the movements were valued in', async () => {
    for (const reporting of ['native', USDC]) {
      expect(await nostro(cwd, ['report', 'gains', '--asset', 'native', '--reporting-asset', reporting]), reporting).toMatchObject({
        code: 1, stdout: '', stderr: 'nostro: Mixed reporting currencies in cost basis\n',
      })
      expect(await nostro(cwd, ['report', 'holdings', '--reporting-asset', reporting]), reporting).toMatchObject({
        code: 1, stdout: '', stderr: `nostro: reportingAsset: stored valuations use USD; cannot report in ${reporting}\n`,
      })
    }
  })

  it('flags holdings whose lots differ from the journal, with opening costs and as known at a date', async () => {
    const run = await nostro(cwd, ['report', 'holdings', '--price', 'native=0.2', '--opening-costs', 'costs.json', '--known-at', '2030-01-01'])
    expect(run).toMatchObject({ code: 0, stderr: '' })
    expect(run.stdout).toMatch(/\n— +GAAA\.\.\.AWHF +XLM +117\.0000000 +11\.7000000 +0\.2 +23\.4000000 +— +unknown cost 2\.0000000; lots ≠ journal\n/)
    expect(run.stdout).toMatch(/\n— +GAAQ\.\.\.DZ7H +XLM +3\.0000000 +0\.3000000 +0\.2 +0\.6000000 +0\.3000000\n/)
    expect(run.stdout).toContain(`Incomplete: unknown cost for 2.0000000 native in ${A}; open lots for native in ${A} differ from the journal balance\n`)
    const json = JSON.parse((await nostro(cwd, ['report', 'holdings', '--price', 'native=0.2', '--opening-costs', 'costs.json', '--json'])).stdout)
    expect(json.rows.map((r: { account: string; lotMismatch: boolean }) => [r.account, r.lotMismatch])).toEqual([[A, true], [B, false]])
  })
})

describe('holdings that are complete', () => {
  it('prints no incomplete line when every lot has a cost and every asset a price', async () => {
    const cwd = await migrated()
    await withStore(cwd, (store) => openAccount(store, {
      tenantId: T, network: 'testnet', account: A, ledger: 1, occurredAt: new Date('2026-09-01T00:00:00Z'),
      balances: [{ amount: Money.parse('10', NATIVE), lastModifiedLedger: 1 }],
    }))
    writeFileSync(join(cwd, 'costs.json'), JSON.stringify({ [A]: { native: '1.5', [USDC]: '0' } }))
    const run = await nostro(cwd, ['report', 'holdings', '--price', 'native=0.2', '--opening-costs', 'costs.json'])
    expect(run).toMatchObject({ code: 0, stderr: '' })
    expect(run.stdout).toMatch(/\n— +GAAA\.\.\.AWHF +XLM +10\.0000000 +1\.5000000 +0\.2 +2\.0000000 +0\.5000000 *\n/)
    expect(run.stdout.endsWith('\n=== GRAND TOTAL (USD) ===\nCost: 1.5000000  Market value: 2.0000000  Unrealised gain: 0.5000000\n')).toBe(true)
  })
})

describe('--opening-costs files that cannot be used', () => {
  it('names what is wrong with the file', async () => {
    const cwd = await migrated()
    for (const [content, message] of [
      [[], '--opening-costs must be a JSON object: {"<wallet>": {"<asset>": "<cost>"}}.'],
      [{ [A]: '10' }, `--opening-costs: ${A} must map asset ids to costs.`],
      [{ [A]: { native: 'ten' } }, `--opening-costs: ${A} native: `],
      [{ [A]: { BOGUS: '1' } }, `--opening-costs: ${A} BOGUS: `],
    ] as const) {
      writeFileSync(join(cwd, 'costs.json'), JSON.stringify(content))
      for (const sub of [['gains', '--asset', 'native'], ['holdings']]) {
        const run = await nostro(cwd, ['report', ...sub, '--opening-costs', 'costs.json'])
        expect(run, `${sub[0]} ${JSON.stringify(content)}`).toMatchObject({ code: 2, stdout: '' })
        expect(run.stderr, `${sub[0]} ${JSON.stringify(content)}`).toContain(message)
      }
    }
  })
})
