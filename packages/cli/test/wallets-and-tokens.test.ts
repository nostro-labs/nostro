/**
 * The token registry (#178), claimable balances (#180), wallet health and limits (#181),
 * sponsor discovery (#183) and SQLite backups through the CLI.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Money, NATIVE, asset, contractIdOf, encodeAccountId, encodeContractAddress, passphraseOf } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { FakeHorizon } from 'nostro-testkit'
import { A, B, migrated, nostro } from './helpers.js'

const C = encodeAccountId(new Uint8Array(32).fill(3))
const D = encodeAccountId(new Uint8Array(32).fill(4))
const USDC = asset('USDC', B)
const SAC = contractIdOf(USDC, passphraseOf('testnet')!)!

/** An SCVal as base64 XDR: a u32, or a string padded to four bytes. */
function scU32(value: number): string {
  const b = Buffer.alloc(8)
  b.writeInt32BE(3)
  b.writeUInt32BE(value, 4)
  return b.toString('base64')
}
function scString(value: string): string {
  const bytes = Buffer.from(value, 'utf8')
  const head = Buffer.alloc(8)
  head.writeInt32BE(14)
  head.writeInt32BE(bytes.length, 4)
  return Buffer.concat([head, bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]).toString('base64')
}

/** A Soroban RPC that answers decimals(), symbol() and name() simulations for any contract. */
function rpc(token: { decimals: number; symbol: string; name: string }) {
  const urls: string[] = []
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url))
    const { id, params } = JSON.parse(init!.body as string) as { id: number; params: { transaction: string } }
    const envelope = Buffer.from(params.transaction, 'base64').toString('latin1')
    const xdr = envelope.includes('decimals') ? scU32(token.decimals) : envelope.includes('symbol') ? scString(token.symbol) : scString(token.name)
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { results: [{ xdr }] } }), { status: 200 })
  }) as typeof globalThis.fetch
  return { fetch, urls }
}

describe('nostro token', () => {
  it('registers a classic asset with its SAC, and lists it', async () => {
    const cwd = await migrated()
    expect((await nostro(cwd, ['token', 'list'])).stdout).toBe('No tokens registered.\n')
    const added = await nostro(cwd, ['token', 'add', USDC])
    expect(added).toMatchObject({ code: 0, stdout: `Registered ${USDC} on testnet (SAC ${SAC}) with 7 decimals.\n` })
    const listed = JSON.parse((await nostro(cwd, ['token', 'list', '--json'])).stdout) as { asset: string; canonicalAsset: string | null }[]
    expect(listed.map((t) => [t.asset, t.canonicalAsset]).sort()).toEqual([
      [USDC, null],
      [`contract:${SAC}`, USDC],
    ].sort())
    const table = await nostro(cwd, ['token', 'list', '--network', 'testnet'])
    expect(table.stdout).toMatch(/^NETWORK +ASSET +CANONICAL +DECIMALS +SYMBOL +NAME +CONTRACT\n/)
    expect(table.stdout).toContain(`contract:${SAC}`)
    const asJson = JSON.parse((await nostro(cwd, ['token', 'add', USDC, '--json'])).stdout)
    expect(asJson).toMatchObject({ asset: USDC, decimals: 7 })
  })

  it('registers a classic asset with no SAC on a network it has no passphrase for', async () => {
    const cwd = await migrated()
    const added = await nostro(cwd, ['token', 'add', USDC, '--network', 'devnet'])
    expect(added).toMatchObject({ code: 0, stdout: `Registered ${USDC} on devnet with 7 decimals.\n` })
  })

  it('reads a contract token over RPC, and escapes what the contract says about itself', async () => {
    const cwd = await migrated()
    const { fetch, urls } = rpc({ decimals: 6, symbol: 'T\u001b[2J', name: 'Test token' })
    const other = encodeContractAddress(new Uint8Array(32).fill(7))
    const added = await nostro(cwd, ['token', 'add', `contract:${other}`, '--rpc', 'https://rpc.example'], { fetch })
    expect(added).toMatchObject({ code: 0, stdout: `Registered contract:${other} on testnet with 6 decimals (T\\u001b[2J).\n` })
    expect(urls.every((u) => u === 'https://rpc.example')).toBe(true)
    const table = await nostro(cwd, ['token', 'list'])
    expect(table.stdout).toContain('T\\u001b[2J')
    expect(table.stdout).not.toContain('\u001b')

    // The SAC of a registered classic asset keeps pointing at it.
    await nostro(cwd, ['token', 'add', USDC])
    const plain = await nostro(cwd, ['token', 'add', SAC, '--rpc', 'https://rpc.example'], { fetch: rpc({ decimals: 7, symbol: '', name: '' }).fetch })
    expect(plain.stdout).toBe(`Registered contract:${SAC} on testnet with 7 decimals (canonical: ${USDC}).\n`)
    const sac = JSON.parse((await nostro(cwd, ['token', 'add', SAC, '--json'], { fetch: rpc({ decimals: 7, symbol: 'USDC', name: 'USDC' }).fetch, env: { NOSTRO_RPC_URL: 'https://rpc.example' } })).stdout)
    expect(sac).toMatchObject({ asset: `contract:${SAC}`, canonicalAsset: USDC, decimals: 7, symbol: 'USDC' })
  })

  it('exits 2 on a bad subcommand, target or RPC URL', async () => {
    const cwd = await migrated()
    for (const [argv, message] of [
      [['token'], 'Give a subcommand'],
      [['token', 'nope'], 'Give a subcommand'],
      [['token', 'list', 'extra'], 'Unexpected argument "extra"'],
      [['token', 'add'], 'Give the contract id'],
      [['token', 'add', 'native'], 'native XLM does not need registration'],
      [['token', 'add', 'bogus'], 'Invalid asset'],
      [['token', 'add', SAC, '--network', 'devnet'], 'Network devnet has no default Soroban RPC URL'],
      [['token', 'add', SAC, '--rpc', 'not a url'], '--rpc must be a URL'],
      [['token', 'add', SAC, '--rpc', 'ftp://rpc.example'], '--rpc must be an http(s) URL'],
    ] as const) {
      const run = await nostro(cwd, argv)
      expect(run.code, argv.join(' ')).toBe(2)
      expect(run.stderr, argv.join(' ')).toContain(message)
    }
  })
})

describe('nostro claimable', () => {
  /** Waiting balances for A: one matching INV-7 by memo, one spam asset, one claimed later, one with a window. */
  async function seeded() {
    const cwd = await migrated()
    await nostro(cwd, ['expect', 'INV-7', '--account', A, '--amount', '5'])
    await nostro(cwd, ['expect', 'INV-8', '--account', A, '--amount', '6', '--memo-id', '88'])
    const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    const base = { tenantId: 'default', network: 'testnet', account: A, creator: B }
    await store.transaction(async (tx) => {
      await tx.upsertClaimableBalance({ ...base, balanceId: '00'.repeat(36), asset: NATIVE, amount: Money.parse('5', NATIVE), memo: { type: 'text', value: 'inv 7' } })
      await tx.upsertClaimableBalance({ ...base, balanceId: '01'.repeat(36), asset: asset('SPAM', B), amount: Money.parse('1000', asset('SPAM', B)), memo: { type: 'text', value: 'free\u0007money' } })
      await tx.upsertClaimableBalance({
        ...base,
        balanceId: '02'.repeat(36),
        asset: NATIVE,
        amount: Money.parse('6', NATIVE),
        memo: { type: 'id', value: 88n },
        claimableFrom: new Date('2026-01-01T00:00:00Z'),
        claimableUntil: new Date('2026-02-01T00:00:00Z'),
        conditions: { and: [] },
      })
      await tx.upsertClaimableBalance({ ...base, balanceId: '03'.repeat(36), asset: NATIVE, amount: Money.parse('1', NATIVE), claimableUntil: new Date('2026-03-01T00:00:00Z'), conditions: {} })
      await tx.upsertClaimableBalance({ ...base, balanceId: '04'.repeat(36), asset: NATIVE, amount: Money.parse('2', NATIVE), claimableFrom: new Date('2026-04-01T00:00:00Z'), conditions: {} })
      await tx.upsertClaimableBalance({ ...base, balanceId: '05'.repeat(36), asset: NATIVE, amount: Money.parse('3', NATIVE), conditions: {}, memo: { type: 'hash', value: 'ab'.repeat(32) } })
      await tx.upsertClaimableBalance({ ...base, balanceId: '06'.repeat(36), asset: NATIVE, amount: Money.parse('4', NATIVE) })
      await tx.setClaimableBalanceStatus('default', 'testnet', '06'.repeat(36), 'claimed')
    })
    await store.close()
    return cwd
  }

  it('lists waiting balances in relevant assets, with any invoice the memo names', async () => {
    const cwd = await seeded()
    const run = await nostro(cwd, ['claimable'])
    expect(run.code).toBe(0)
    const lines = run.stdout.split('\n')
    expect(lines[0]).toMatch(/^STATUS +AMOUNT +ASSET +CREATOR +MEMO +CLAIM WINDOW +MATCHING INVOICE +BALANCE ID$/)
    expect(run.stdout).toMatch(/waiting +5\.0000000 +XLM .* +text: inv 7 +anytime +INV-7 +0{72}\n/)
    expect(run.stdout).toMatch(/2026-01-01 00:00\.\.2026-02-01 00:00 UTC +INV-8/)
    expect(run.stdout).toContain('until 2026-03-01 00:00 UTC')
    expect(run.stdout).toContain('from 2026-04-01 00:00 UTC')
    expect(run.stdout).toMatch(/unknown +- +0505/)
    expect(run.stdout).not.toContain('SPAM')
    expect(run.stdout).not.toContain('0606')

    const all = await nostro(cwd, ['claimable', '--all', '--status', 'all'])
    expect(all.stdout).toContain('free\\u0007money')
    expect(all.stdout).not.toContain('\u0007')
    expect(all.stdout).toMatch(/claimed +4\.0000000/)

    const asJson = JSON.parse((await nostro(cwd, ['claimable', '--json', '--account', A])).stdout) as { balanceId: string; matchingExpectation: { reference: string } | null }[]
    expect(asJson.find((c) => c.balanceId === '00'.repeat(36))!.matchingExpectation).toMatchObject({ reference: 'INV-7', amount: '5.0000000', asset: 'native', status: 'open' })
    expect(asJson.find((c) => c.balanceId === '03'.repeat(36))!.matchingExpectation).toBeNull()
  })

  it('pages with --limit and --after, and says when there is nothing', async () => {
    const cwd = await seeded()
    const first = JSON.parse((await nostro(cwd, ['claimable', '--json', '--limit', '1'])).stdout) as { seq: number }[]
    expect(first).toHaveLength(1)
    const rest = JSON.parse((await nostro(cwd, ['claimable', '--json', '--limit', '2', '--after', String(first[0]!.seq)])).stdout) as { seq: number }[]
    expect(rest).toHaveLength(2)
    expect(rest.every((r) => r.seq > first[0]!.seq)).toBe(true)
    expect((await nostro(cwd, ['claimable', '--status', 'gone'])).stdout).toBe('No claimable balances.\n')
    expect((await nostro(cwd, ['claimable', '--account', C])).stdout).toBe('No claimable balances.\n')
    const bad = await nostro(cwd, ['claimable', '--status', 'pending'])
    expect(bad.code).toBe(2)
    expect(bad.stderr).toContain('--status takes waiting, claimed, gone, or all')
  })
})

describe('nostro limit', () => {
  it('sets, lists and removes a wallet limit', async () => {
    const cwd = await migrated()
    expect((await nostro(cwd, ['limit', 'list'])).stdout).toBe('No wallet limits.\n')
    expect((await nostro(cwd, ['limit', 'set', '--account', A, '--asset', 'native', '--min', '10'])).stdout).toBe(
      `Set limit for ${A} (native): min=10.0000000 max=-.\n`,
    )
    const usdc = JSON.parse((await nostro(cwd, ['limit', 'set', '--account', A, '--asset', USDC, '--max', '500', '--json'])).stdout)
    expect(usdc).toMatchObject({ account: A, asset: USDC, minAmount: null, maxAmount: '500.0000000' })
    const table = await nostro(cwd, ['limit', 'list'])
    expect(table.stdout).toMatch(/^ACCOUNT +ASSET +MIN +MAX +UPDATED\n/)
    expect(table.stdout).toMatch(new RegExp(`${A} +native +10\\.0000000 +- +\\d{4}-`))
    const filtered = JSON.parse((await nostro(cwd, ['limit', 'list', '--account', A, '--asset', 'native', '--json'])).stdout) as unknown[]
    expect(filtered).toHaveLength(1)
    expect(await nostro(cwd, ['limit', 'remove', '--account', A, '--asset', 'native'])).toMatchObject({ code: 0, stdout: `Removed limit for ${A} (native).\n` })
    expect(await nostro(cwd, ['limit', 'remove', '--account', A, '--asset', 'native'])).toMatchObject({ code: 1, stdout: `No limit for ${A} (native).\n` })
    expect(JSON.parse((await nostro(cwd, ['limit', 'remove', '--account', A, '--asset', USDC, '--json'])).stdout)).toEqual({ account: A, asset: USDC, removed: true })
  })

  it('exits 2 on a missing subcommand, account, asset or amount', async () => {
    const cwd = await migrated()
    for (const [argv, message] of [
      [['limit'], 'Usage: nostro limit'],
      [['limit', 'set', '--asset', 'native', '--min', '1'], 'Pass --account G....'],
      [['limit', 'set', '--account', 'GABC', '--asset', 'native', '--min', '1'], '"GABC" is not a valid G... account id.'],
      [['limit', 'set', '--account', A, '--min', '1'], 'Pass --asset'],
      [['limit', 'set', '--account', A, '--asset', 'bogus', '--min', '1'], 'Invalid asset id "bogus"'],
      [['limit', 'set', '--account', A, '--asset', 'native'], 'Pass --min <amount>, --max <amount>, or both.'],
      [['limit', 'set', '--account', A, '--asset', 'native', '--min', '1.00000001'], 'refusing to round'],
      [['limit', 'remove', '--account', A], 'Pass --asset'],
    ] as const) {
      const run = await nostro(cwd, argv)
      expect(run.code, argv.join(' ')).toBe(2)
      expect(run.stderr, argv.join(' ')).toContain(message)
    }
  })
})

describe('nostro check-wallets', () => {
  it('reports healthy, frozen, missing-trustline, closed and out-of-limit wallets, and exits 1 on any problem', async () => {
    const cwd = await migrated()
    const h = new FakeHorizon()
    h.accounts.set(A, { id: A, last_modified_ledger: 10, balances: [{ balance: '100.0000000', asset_type: 'native' }] })
    h.accounts.set(C, {
      id: C,
      last_modified_ledger: 10,
      balances: [
        { balance: '3.0000000', asset_type: 'native' },
        { balance: '1.0000000', asset_type: 'credit_alphanum4', asset_code: 'EURC', asset_issuer: B, is_authorized: false },
      ],
    } as never)
    await nostro(cwd, ['expect', 'INV-U', '--account', C, '--amount', '5', '--asset', USDC])
    await nostro(cwd, ['limit', 'set', '--account', C, '--asset', 'native', '--min', '50'])

    const healthy = await nostro(cwd, ['check-wallets', '--account', A], { fetch: h.fetch })
    expect(healthy.code).toBe(0)
    expect(healthy.stdout).toMatch(new RegExp(`${A} +ok +- +- +healthy\\n`))

    const sick = await nostro(cwd, ['check-wallets', '--account', C, '--account', D], { fetch: h.fetch })
    expect(sick.code).toBe(1)
    expect(sick.stdout).toMatch(new RegExp(`${C} +problem +frozen +EURC:${B}`))
    expect(sick.stdout).toMatch(new RegExp(`${C} +problem +no_trustline +USDC:${B}`))
    expect(sick.stdout).toMatch(new RegExp(`${C} +problem +low_balance +native`))
    expect(sick.stdout).toMatch(new RegExp(`${D} +problem +closed +native`))
    const asJson = JSON.parse((await nostro(cwd, ['check-wallets', '--account', D, '--json'], { fetch: h.fetch })).stdout)
    expect(asJson).toMatchObject({ ok: false, reports: [{ account: D, problems: [{ problem: 'closed' }] }] })

    // Once C is fixed, its exceptions are resolved.
    h.accounts.set(C, { id: C, last_modified_ledger: 11, balances: [{ balance: '100.0000000', asset_type: 'native' }, { balance: '0', asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: B }] } as never)
    const fixed = await nostro(cwd, ['check-wallets', '--account', C], { fetch: h.fetch })
    expect(fixed.code).toBe(0)
    expect(fixed.stdout).toMatch(/ok +- +- +resolved 3 exception\(s\)\n/)
    expect(JSON.parse((await nostro(cwd, ['check-wallets', '--account', C, '--json'], { fetch: h.fetch })).stdout)).toMatchObject({ ok: true })
  })

  it('says when there is nothing to check, and shows a failed read as an error', async () => {
    const cwd = await migrated()
    const h = new FakeHorizon()
    expect(await nostro(cwd, ['check-wallets'], { fetch: h.fetch })).toMatchObject({ code: 0, stdout: 'No accounts to check.\n' })
    const failing = (async () => new Response('down', { status: 400 })) as typeof globalThis.fetch
    const run = await nostro(cwd, ['check-wallets', '--account', A], { fetch: failing })
    expect(run.code).toBe(1)
    expect(run.stdout).toMatch(new RegExp(`${A} +error +- +- +\\S`))
  })
})

describe('nostro discover', () => {
  it('adds, lists, runs and removes a sponsor rule', async () => {
    const cwd = await migrated()
    const h = new FakeHorizon()
    h.accounts.set(C, { id: C, last_modified_ledger: 5, sponsor: B, balances: [] })
    h.accounts.set(D, { id: D, last_modified_ledger: 5, balances: [{ balance: '1', asset_type: 'native', sponsor: B } as never] })

    expect((await nostro(cwd, ['discover', 'list'])).stdout).toBe('No discovery rules.\n')
    expect((await nostro(cwd, ['discover', 'run'], { fetch: h.fetch })).stdout).toBe('No discovery rules.\n')
    expect((await nostro(cwd, ['discover', 'add', '--sponsor', B, '--max', '5'])).stdout).toBe(`Added discovery rule for sponsor ${B} (max 5).\n`)
    expect(JSON.parse((await nostro(cwd, ['discover', 'add', '--sponsor', B, '--json'])).stdout)).toMatchObject({ sponsor: B, maxAccounts: 1000 })
    expect((await nostro(cwd, ['discover', 'list'])).stdout).toMatch(new RegExp(`^SPONSOR +MAX +LAST RUN +COUNT +ERROR\\n${B} +1000 +- +- +-\\n$`))

    const one = await nostro(cwd, ['discover', 'run', '--sponsor', B], { fetch: h.fetch })
    expect(one).toMatchObject({ code: 0, stdout: `Discovery for ${B}: added 1, existing 0, ignored 0, trustline-only 1.\n` })
    const again = JSON.parse((await nostro(cwd, ['discover', 'run', '--sponsor', B, '--json'], { fetch: h.fetch })).stdout)
    expect(again).toMatchObject({ sponsor: B, discovered: 0, skippedExisting: 1, error: null })
    expect((await nostro(cwd, ['discover', 'run'], { fetch: h.fetch })).stdout).toBe(`${B}: added 0, existing 1, error none\n`)
    expect(JSON.parse((await nostro(cwd, ['discover', 'run', '--json'], { fetch: h.fetch })).stdout)).toHaveLength(1)
    const listed = JSON.parse((await nostro(cwd, ['discover', 'list', '--json'])).stdout)
    expect(listed).toMatchObject([{ sponsor: B, lastCount: 0, lastError: null }])

    expect(await nostro(cwd, ['discover', 'remove', '--sponsor', B])).toMatchObject({ code: 0, stdout: `Removed discovery rule for ${B}.\n` })
    expect(await nostro(cwd, ['discover', 'remove', '--sponsor', B])).toMatchObject({ code: 1, stdout: `No discovery rule for ${B}.\n` })
    expect(JSON.parse((await nostro(cwd, ['discover', 'remove', '--sponsor', B, '--json'])).stdout)).toEqual({ sponsor: B, removed: false })
  })

  it('exits 1 when a run fails, and 2 on a bad subcommand or sponsor', async () => {
    const cwd = await migrated()
    await nostro(cwd, ['discover', 'add', '--sponsor', B])
    const failing = (async () => new Response('down', { status: 400 })) as typeof globalThis.fetch
    const one = await nostro(cwd, ['discover', 'run', '--sponsor', B], { fetch: failing })
    expect(one.code).toBe(1)
    expect(one.stdout).toMatch(/added 0, .* \(error: .+\)\.\n$/)
    const all = await nostro(cwd, ['discover', 'run'], { fetch: failing })
    expect(all.code).toBe(1)
    expect((await nostro(cwd, ['discover', 'list'])).stdout).not.toMatch(/ +-\n$/)
    for (const [argv, message] of [
      [['discover'], 'Usage: nostro discover'],
      [['discover', 'add'], 'Pass --sponsor G....'],
      [['discover', 'add', '--sponsor', 'GABC'], '"GABC" is not a valid G... sponsor account id.'],
      [['discover', 'add', '--sponsor', B, '--max', '0'], '--max'],
    ] as const) {
      const run = await nostro(cwd, argv)
      expect(run.code, argv.join(' ')).toBe(2)
      expect(run.stderr, argv.join(' ')).toContain(message)
    }
  })
})

describe('nostro backup', () => {
  it('creates a backup and restores it, keeping the database it replaces', async () => {
    const cwd = await migrated()
    await nostro(cwd, ['expect', 'INV-1', '--account', A, '--amount', '1'])
    expect(await nostro(cwd, ['backup', 'create', 'copy.db'])).toMatchObject({ code: 0, stdout: `Created SQLite backup ${join(cwd, 'copy.db')}.\n` })
    await nostro(cwd, ['expect', 'INV-2', '--account', A, '--amount', '2'])
    const restored = await nostro(cwd, ['backup', 'restore', 'copy.db'])
    expect(restored.code).toBe(0)
    expect(restored.stdout).toMatch(/^Restored .*copy\.db; previous database kept at .*nostro\.db\.pre-restore-\d+\.\n$/)
    expect(readdirSync(cwd).some((f) => f.startsWith('nostro.db.pre-restore-'))).toBe(true)
    const refs = (JSON.parse((await nostro(cwd, ['expectations', '--json'])).stdout) as { reference: string }[]).map((e) => e.reference)
    expect(refs).toEqual(['INV-1'])
  })

  it('refuses a missing or out-of-date backup, a remote store and a bad command line', async () => {
    const cwd = await migrated()
    expect(await nostro(cwd, ['backup', 'restore', 'none.db'])).toMatchObject({ code: 1, stderr: expect.stringContaining('No backup at') })
    const stale = new SqliteStore({ filename: join(cwd, 'empty.db') })
    await stale.close()
    expect(existsSync(join(cwd, 'empty.db'))).toBe(true)
    expect(await nostro(cwd, ['backup', 'restore', 'empty.db'])).toMatchObject({ code: 1, stderr: expect.stringContaining('Backup schema is') })
    expect(await nostro(cwd, ['backup', 'create', 'x.db', '--db', 'postgres://localhost/nostro'])).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('backup supports SQLite files only'),
    })
    expect(await nostro(cwd, ['backup', 'nope', 'x.db'])).toMatchObject({ code: 2, stderr: expect.stringContaining('backup needs create or restore') })
    expect(await nostro(cwd, ['backup', 'create'])).toMatchObject({ code: 2, stderr: expect.stringContaining('backup create needs a file path') })
  })
})
