/**
 * nostro doctor: the event log check, an aborted run, findings that name an
 * entry or an account, errors with warnings, and --attest for an issuer, pool
 * shares, an issued asset's supply and an account the chain does not know.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { FakeHorizon } from 'nostro-testkit'
import { main } from '../src/index.js'
import { A, B, migrated, nostro } from './helpers.js'

const POOL = 'ab'.repeat(32)

/** A is paid 25 XLM for INV-1042, then pays B 5 XLM and the 100-stroop fee: 19.9999900 left. */
function horizon(): FakeHorizon {
  const h = new FakeHorizon()
  h.payment(10, B, A, '25', { memo: 'INV-1042' })
  h.payment(11, A, B, '5', { memo: 'refund' })
  h.accounts.set(A, { id: A, last_modified_ledger: 11, balances: [{ balance: '19.9999900', asset_type: 'native' }] })
  return h
}

async function run(cwd: string, argvs: readonly (readonly string[])[], h: FakeHorizon): Promise<void> {
  for (const argv of argvs) {
    const done = await nostro(cwd, [...argv], { fetch: h.fetch })
    if (done.code !== 0) throw new Error(`${argv.join(' ')}: ${done.stderr}`)
  }
}

/** Synced, with INV-1042 expected, reconciled and posted. */
async function books(h = horizon()): Promise<string> {
  const cwd = await migrated()
  await run(cwd, [['sync', '--account', A], ['expect', 'INV-1042', '--account', A, '--amount', '25'], ['reconcile']], h)
  return cwd
}

/** Runs SQL on the database with the named tables' triggers dropped first. */
function corrupt(cwd: string, tables: readonly string[], sql: string, ...params: unknown[]): void {
  const db = new Database(join(cwd, 'nostro.db'))
  try {
    for (const { name } of db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN (${tables.map(() => '?').join(',')})`).all(...tables) as { name: string }[]) {
      db.exec(`DROP TRIGGER "${name}"`)
    }
    db.prepare(sql).run(...params)
  } finally {
    db.close()
  }
}

describe('nostro doctor', () => {
  it('checks the event log with --events, alone and with --attest', async () => {
    const h = horizon()
    const cwd = await books(h)
    const events = await nostro(cwd, ['doctor', '--events'])
    expect(events.code).toBe(0)
    expect(events.stdout).toMatch(/\nevents {5}\d+ checked, 0 not checked \(history pruned\)\n/)
    expect(events.stdout.endsWith('\nOK: I1, I3 and I4 hold; I2 was not checked (run with --attest).\n')).toBe(true)
    const both = await nostro(cwd, ['doctor', '--events', '--attest', '--account', A], { fetch: h.fetch })
    expect(both.code, both.stderr).toBe(0)
    expect(both.stdout.endsWith('\nOK: I1, I2, I3 and I4 hold.\n')).toBe(true)
    const asJson = JSON.parse((await nostro(cwd, ['doctor', '--events', '--json'])).stdout) as { events: { checked: number; notChecked: number } }
    expect(asJson.events.notChecked).toBe(0)
    expect(asJson.events.checked).toBeGreaterThan(0)
  })

  it('refuses --rpc without --attest, and reads NOSTRO_RPC_URL without complaint', async () => {
    const cwd = await migrated()
    const refused = await nostro(cwd, ['doctor', '--rpc', 'http://127.0.0.1:9'])
    expect(refused).toMatchObject({ code: 2, stdout: '' })
    expect(refused.stderr.startsWith('nostro: --rpc is for --attest; without it no balance would be checked.\n')).toBe(true)
    expect((await nostro(cwd, ['doctor'], { env: { NOSTRO_RPC_URL: 'http://127.0.0.1:9' } })).code).toBe(0)
  })

  it('takes an RPC URL with --attest; with no contract token registered it is never asked', async () => {
    const h = horizon()
    const cwd = await books(h)
    const attested = await nostro(cwd, ['doctor', '--attest', '--account', A, '--rpc', 'http://rpc.test'], { fetch: h.fetch })
    expect(attested.code, attested.stderr).toBe(0)
    expect(attested.stdout).toContain(`${A}  XLM    19.9999900  19.9999900               11         match\n`)
    expect(h.requests.some((u) => u.host === 'rpc.test')).toBe(false)
  })

  it('stops with 130 when asked to stop', async () => {
    const cwd = await books()
    const controller = new AbortController()
    controller.abort()
    let out = ''
    const code = await main(['doctor'], { stdout: { write: (s) => ((out += s), true) }, stderr: { write: () => true }, env: {}, cwd, signal: controller.signal })
    expect(code).toBe(130)
    expect(out).toBe('')
  })

  it('names the entry of a manual entry that does not balance, and the account of an expectation', async () => {
    const cwd = await books()
    const posted = await nostro(cwd, [
      'journal', 'post', '--description', 'Accrued fee', '--reason', 'test', '--json',
      '--line', 'expenses:fees:other:debit:1:XLM', '--line', 'liabilities:payable:other:credit:1:XLM',
    ])
    expect(posted.code, posted.stderr).toBe(0)
    const entry = (JSON.parse(posted.stdout) as { id: string }).id
    corrupt(cwd, ['journal_lines'], "UPDATE journal_lines SET amount = '20000000' WHERE entry_id = ? AND side = 'debit'", entry)
    writeFileSync(join(cwd, 'inv2.csv'), `reference,account,amount,muxed_id\nINV-2,${A},3,9\n`)
    expect((await nostro(cwd, ['import', 'inv2.csv'])).code).toBe(0)
    corrupt(cwd, ['expectations'], "UPDATE expectations SET muxed_id = '9' WHERE reference = 'INV-1042'")
    const other = (JSON.parse((await nostro(cwd, ['show', 'INV-2', '--json'])).stdout) as { expectation: { id: string } }).expectation.id

    const doctor = await nostro(cwd, ['doctor'])
    expect(doctor.code).toBe(1)
    expect(doctor.stdout).toContain('journal    4 entries, debits and credits differ\n')
    expect(doctor.stdout).toMatch(new RegExp(`^error +I3 +journal_unbalanced +entry ${entry} +entry ${entry} does not balance in native$`, 'm'))
    expect(doctor.stdout).toMatch(new RegExp(`^error +I1 +muxed_id_duplicate +${A} +muxed id 9 is used by expectations \\S+ and ${other} on ${A}$`, 'm'))
    expect(doctor.stdout).toMatch(/\nFAILED: 2 error\(s\)\. What each means/)
  })

  it('counts warnings beside errors when the books fail', async () => {
    const h = horizon()
    const cwd = await migrated()
    await run(cwd, [['sync', '--account', A], ['expect', 'INV-1042', '--account', A, '--amount', '25']], h)
    const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    const [first] = await store.listMovements({ tenantId: 'default', limit: 1 })
    await store.transaction((tx) => tx.setDisposition('default', first!.id, 'ignored', 'test payment'))
    await store.close()
    corrupt(cwd, ['expectations'], "UPDATE expectations SET status = 'settled' WHERE reference = 'INV-1042'")
    const doctor = await nostro(cwd, ['doctor'])
    expect(doctor.code).toBe(1)
    expect(doctor.stdout).toMatch(new RegExp(`^error +I1 +expectation_status_mismatch +${A} XLM +expectation \\S+ \\(INV-1042\\) is settled but its allocations total 0\\.0000000 of 25\\.0000000 \\(open\\)$`, 'm'))
    expect(doctor.stdout).toMatch(new RegExp(`^warning +I3 +journal_stale +movement ${first!.id} +`, 'm'))
    expect(doctor.stdout).toContain('\nRun "nostro post" to post the decisions the journal does not reflect yet.\n\nFAILED: 1 error(s) and 1 warning(s). What each means')
  })
})

/**
 * A is paid 50 XLM, then issues 10 USD to B (paying the 100-stroop fee in XLM),
 * and holds pool shares it had before anything was recorded.
 */
function issuer(): FakeHorizon {
  const h = new FakeHorizon()
  h.payment(9, B, A, '50', { memo: 'funding' })
  const op = h.payment(10, A, B, '10', { memo: 'issue' })
  for (const e of h.effects) {
    if (e.paging_token.startsWith(`${op}-`)) Object.assign(e, { asset_type: 'credit_alphanum4', asset_code: 'USD', asset_issuer: A })
  }
  h.accounts.set(A, {
    id: A,
    last_modified_ledger: 10,
    balances: [
      { balance: '49.9999900', asset_type: 'native' },
      { balance: '3.0000000', asset_type: 'liquidity_pool_shares', liquidity_pool_id: POOL, last_modified_ledger: 20 },
    ],
  })
  return h
}

/** The Horizon fake, also answering /assets with the given outstanding supply of USD. */
function withSupply(h: FakeHorizon, authorized: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === '/assets') {
      return new Response(JSON.stringify({ _embedded: { records: [{ balances: { authorized }, claimable_balances_amount: '0.0000000' }] } }), {
        status: 200, headers: { 'latest-ledger': '12' },
      })
    }
    return h.fetch(input, init)
  }) as typeof fetch
}

describe('nostro doctor --attest for an issuer', () => {
  it('shows an issued asset as not attested when no supply can be read, and pool shares held from before', async () => {
    const h = issuer()
    const cwd = await migrated()
    const doctor = await nostro(cwd, ['doctor', '--attest', '--account', A, '--attempts', '1'], { fetch: h.fetch })
    expect(doctor.code, doctor.stderr).toBe(0)
    const rows = doctor.stdout.split('\n')
    expect(rows.find((r) => r.includes(' XLM ')), doctor.stdout).toMatch(/ 49\.9999900 +49\.9999900 +10 +match$/)
    expect(rows.find((r) => r.includes(POOL))).toMatch(/ 3\.0000000 +0\.0000000 +20 +not attested: Pool shares were already held before share movements were recorded\.$/)
    expect(rows.find((r) => r.includes(' USD:'))).toMatch(/ 0\.0000000 +-10\.0000000 + \d+ +issuer: not attested$/)
    expect(doctor.stdout).toMatch(new RegExp(`warning {3}I2 {9}supply_short {2}${A} USD:${A} {2}Issuer supply for USD:${A} was not attested`))
    expect(doctor.stdout.endsWith('\nOK: I1, I2 and I3 hold, with 1 warning(s).\n')).toBe(true)
  })

  it('attests the issuer against the outstanding supply, as text and JSON', async () => {
    const h = issuer()
    const cwd = await migrated()
    const fetch = withSupply(h, '10.0000000')
    const doctor = await nostro(cwd, ['doctor', '--attest', '--account', A, '--attempts', '1'], { fetch })
    expect(doctor.code, doctor.stderr).toBe(0)
    expect(doctor.stdout.split('\n').find((r) => r.includes(' USD:'))).toMatch(/ 0\.0000000 +-10\.0000000 +10\.0000000 +12 +supply match$/)
    expect(doctor.stdout.endsWith('\nOK: I1, I2 and I3 hold.\n')).toBe(true)
    const asJson = JSON.parse((await nostro(cwd, ['doctor', '--attest', '--account', A, '--attempts', '1', '--json'], { fetch })).stdout) as {
      balances: { asset: string; outstanding: string | null; status: string }[]
    }
    expect(asJson.balances.map((c) => [c.asset, c.outstanding, c.status])).toEqual([
      ['native', null, 'match'],
      [`pool:${POOL}`, null, 'not_attested'],
      [`USD:${A}`, '10.0000000', 'supply_match'],
    ])
  })

  it('shows no ledger for an account the chain does not know', async () => {
    const h = issuer()
    const cwd = await migrated()
    await run(cwd, [['sync', '--account', A]], h)
    const doctor = await nostro(cwd, ['doctor', '--attest', '--account', B, '--attempts', '1'], { fetch: h.fetch })
    expect(doctor.code).toBe(1)
    expect(doctor.stdout).toMatch(new RegExp(`^${B} +XLM +0\\.0000000 +-50\\.0000100 +mismatch$`, 'm'))
    expect(doctor.stdout).toMatch(new RegExp(`the chain says ${B} holds 0\\.0000000 native, but its recorded movements add up to `))
  })
})
