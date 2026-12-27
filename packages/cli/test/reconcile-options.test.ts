/**
 * nostro reconcile: confirming large credits through a second Horizon, the
 * --rematch summaries, pairing internal transfers (as text, with failures),
 * and stopping when asked to.
 */
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { Money, NATIVE } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { FakeHorizon } from 'nostro-testkit'
import { main } from '../src/index.js'
import { A, B, migrated, nostro } from './helpers.js'

const PASSPHRASE = 'Test SDF Network ; September 2015'

/** A fetch that sends each host to its own fake Horizon. */
function horizons(byHost: Record<string, FakeHorizon>): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const fake = byHost[new URL(String(input)).host]
    if (fake === undefined) throw new Error(`no fake for ${String(input)}`)
    return fake.fetch(input, init)
  }) as typeof globalThis.fetch
}

describe('nostro reconcile --confirm-horizon', () => {
  it('needs both options, readable thresholds, and a second Horizon on the same network', async () => {
    const cwd = await migrated()
    const primary = new FakeHorizon()
    const other = new FakeHorizon()
    primary.passphrase = PASSPHRASE
    other.passphrase = 'Public Global Stellar Network ; September 2015'
    const fetch = horizons({ 'horizon-testnet.stellar.org': primary, 'confirm.example': other })
    const cases: [string[], string, boolean][] = [
      [['--confirm-horizon', 'https://confirm.example'], '--confirm-horizon requires at least one --confirm-above <asset>=<amount>.', true],
      [['--confirm-above', 'native=100'], '--confirm-above requires --confirm-horizon <url>.', true],
      [['--confirm-horizon', 'https://confirm.example', '--confirm-above', 'native'], '--confirm-above must be <asset>=<amount>, not "native".', true],
      // The same host is refused before either Horizon is asked anything, so no fetch is given.
      [['--confirm-horizon', 'https://horizon-testnet.stellar.org/', '--confirm-above', 'native=100'], '--confirm-horizon must be a different Horizon, not horizon-testnet.stellar.org itself.', false],
      [
        ['--confirm-horizon', 'https://confirm.example', '--confirm-above', 'native=100'],
        `the confirming Horizon (confirm.example) is on network passphrase "Public Global Stellar Network ; September 2015", not the primary's "${PASSPHRASE}".`,
        true,
      ],
    ]
    for (const [argv, message, withFetch] of cases) {
      const run = await nostro(cwd, ['reconcile', ...argv], withFetch ? { fetch } : {})
      expect(run.code, argv.join(' ')).toBe(2)
      expect(run.stdout).toBe('')
      expect(run.stderr.startsWith(`nostro: ${message}\n`), run.stderr).toBe(true)
    }
  })

  it('settles a large credit once the second Horizon confirms it', async () => {
    const cwd = await migrated()
    const primary = new FakeHorizon()
    const confirm = new FakeHorizon()
    primary.passphrase = PASSPHRASE
    confirm.passphrase = PASSPHRASE
    primary.payment(10, B, A, '25', { memo: 'INV-C' })
    confirm.payment(10, B, A, '25', { memo: 'INV-C' })
    const fetch = horizons({ 'horizon-testnet.stellar.org': primary, 'confirm.example': confirm })
    expect((await nostro(cwd, ['expect', 'INV-C', '--account', A, '--amount', '25'])).code).toBe(0)
    expect((await nostro(cwd, ['sync', '--account', A], { fetch })).code).toBe(0)
    const run = await nostro(cwd, ['reconcile', '--confirm-horizon', 'https://confirm.example', '--confirm-above', 'native=10'], { fetch })
    expect(run).toMatchObject({ code: 0, stderr: '' })
    expect(run.stdout).toBe('Decided 1 movement(s): 1 allocated.\nPosted 1 journal entry.\n')
    expect(confirm.requests.some((u) => u.pathname !== '/')).toBe(true)
    const settled = JSON.parse((await nostro(cwd, ['expectations', '--json'])).stdout) as { reference: string; status: string }[]
    expect(settled.map((e) => [e.reference, e.status])).toEqual([['INV-C', 'settled']])
  })
})

describe('nostro reconcile --rematch', () => {
  it('says how many it rematched, alone or before what it decided', async () => {
    const h = new FakeHorizon()
    h.payment(10, B, A, '25', { memo: 'INV-1042' })
    const cwd = await migrated()
    expect((await nostro(cwd, ['sync', '--account', A], { fetch: h.fetch })).code).toBe(0)
    expect((await nostro(cwd, ['reconcile'])).code).toBe(0)
    expect((await nostro(cwd, ['expect', 'INV-1042', '--account', A, '--amount', '25'])).code).toBe(0)
    expect(await nostro(cwd, ['reconcile', '--rematch', '--all'])).toMatchObject({ code: 0, stderr: '', stdout: 'Rematched 1 movement(s).\n' })

    h.payment(12, B, A, '7', { memo: 'nothing' })
    expect((await nostro(cwd, ['sync', '--account', A], { fetch: h.fetch })).code).toBe(0)
    expect(await nostro(cwd, ['reconcile', '--rematch'])).toMatchObject({
      code: 0,
      stdout: 'Rematched 0 movement(s).\nDecided 1 movement(s): 1 raised as exceptions.\nExceptions: UNMATCHED_NO_CANDIDATE 1\nPosted 1 journal entry.\n',
    })
  })

  it('stops with 130 when asked to stop, before rematching', async () => {
    const cwd = await migrated()
    const controller = new AbortController()
    controller.abort()
    let out = ''
    const code = await main(['reconcile', '--rematch'], { stdout: { write: (s) => ((out += s), true) }, stderr: { write: () => true }, env: {}, cwd, signal: controller.signal })
    expect(code).toBe(130)
    expect(out).toBe('')
  })
})

/** B pays A 4 XLM in one transaction; both accounts are watched, and both sides wait in the exceptions queue. */
async function transferInQueue(): Promise<{ cwd: string; ids: string[] }> {
  const cwd = await migrated()
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  try {
    const base = {
      tenantId: 'default', network: 'testnet', source: 'fixture', kind: 'transfer' as const, amount: Money.parse('4', NATIVE),
      ledger: 10, occurredAt: new Date('2026-10-05T00:00:00Z'), txHash: 'f'.repeat(64), operationId: '42',
    }
    const ids = await store.transaction(async (tx) => {
      await tx.insertMovements([
        { ...base, externalId: 'in', account: A, counterparty: B, direction: 'credit' },
        { ...base, externalId: 'out', account: B, counterparty: A, direction: 'debit' },
      ])
      const listed = await tx.listMovements({ tenantId: 'default' })
      for (const m of listed) {
        const code = m.direction === 'credit' ? 'UNMATCHED_NO_CANDIDATE' : 'UNEXPECTED_DEBIT'
        await tx.openException({ tenantId: 'default', code, movementId: m.id, account: m.account, amount: m.amount, detail: 'waiting' })
        await tx.setDisposition('default', m.id, 'exception')
      }
      return listed.map((m) => m.id)
    })
    return { cwd, ids }
  } finally {
    await store.close()
  }
}

describe('nostro reconcile --pair-transfers', () => {
  it('pairs both sides of an internal transfer and says so', async () => {
    const { cwd } = await transferInQueue()
    const run = await nostro(cwd, ['reconcile', '--pair-transfers'])
    expect(run).toMatchObject({ code: 0, stderr: '' })
    expect(run.stdout).toBe('Examined 2 exception movement(s): paired 1 internal transfer(s), skipped 1. Posted 2 journal entries.\n')
    const again = await nostro(cwd, ['reconcile', '--pair-transfers'])
    expect(again.stdout).toBe('Examined 0 exception movement(s): paired 0 internal transfer(s), skipped 0. Posted 0 journal entries.\n')
  })

  it('names each movement it could not pair, as text and JSON', async () => {
    const { cwd, ids } = await transferInQueue()
    const db = new Database(join(cwd, 'nostro.db'))
    db.exec("CREATE TRIGGER boom BEFORE INSERT ON internal_transfer_links BEGIN SELECT RAISE(ABORT, 'disk on fire'); END")
    db.close()
    const run = await nostro(cwd, ['reconcile', '--pair-transfers'])
    expect(run.code).toBe(1)
    expect(run.stdout).toBe('Examined 2 exception movement(s): paired 0 internal transfer(s), skipped 0. Posted 0 journal entries.\n')
    expect(run.stderr.split('\n').filter(Boolean).sort()).toEqual(ids.map((id) => `Failed on movement ${id}: disk on fire`).sort())
    const asJson = await nostro(cwd, ['reconcile', '--pair-transfers', '--json'])
    expect(asJson.code).toBe(1)
    const report = JSON.parse(asJson.stdout) as { examined: number; errors: { movementId: string; error: string }[] }
    expect(report.examined).toBe(2)
    expect(report.errors.map((e) => e.error)).toEqual(['disk on fire', 'disk on fire'])
  })
})
