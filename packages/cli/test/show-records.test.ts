/**
 * nostro show for records the payment flows rarely make: id, hash and return
 * memos, claimable-balance origins, a checked confirmation, an allocation
 * without a score, an exception with no movement, and an id two records share.
 */
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { beforeAll, describe, expect, it } from 'vitest'
import type { NewMovement } from '@nostro-labs/nostro'
import { Money, NATIVE } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { A, B, migrated, nostro } from './helpers.js'

const T = 'default'
const BALANCE_1 = `00000000${'a'.repeat(64)}`
const BALANCE_2 = `00000000${'e'.repeat(64)}`

interface Records {
  cwd: string
  claimed: string
  hashMemo: string
  returned: string
  noMemo: string
  expectation: string
  expired: string
  unexpected: string
  ledgerOrigin: string
  txOrigin: string
  anonymous: string
}

async function records(): Promise<Records> {
  const cwd = await migrated()
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  try {
    const base = { tenantId: T, account: A, network: 'testnet', source: 'fixture', kind: 'transfer', occurredAt: new Date('2026-10-05T12:00:00Z') } as const
    const movements: NewMovement[] = [
      {
        ...base, externalId: 'claimed', direction: 'credit', amount: Money.parse('25', NATIVE), counterparty: null, memo: { type: 'id', value: 42n }, ledger: 10,
        origin: { balanceId: BALANCE_1, creator: B, memo: { type: 'text', value: 'from cb' }, txHash: 'b'.repeat(64), ledger: 9 },
      },
      {
        ...base, externalId: 'hash-memo', direction: 'debit', amount: Money.parse('3', NATIVE), counterparty: B, memo: { type: 'hash', value: 'c'.repeat(64) }, ledger: 11, txHash: 'd'.repeat(64),
        origin: { balanceId: BALANCE_2, creator: null, memo: null, txHash: null, ledger: null },
      },
      { ...base, externalId: 'returned', direction: 'credit', amount: Money.parse('2', NATIVE), counterparty: B, memo: { type: 'return', value: 'f'.repeat(64) }, ledger: 12, txHash: '1'.repeat(64) },
      { ...base, externalId: 'no-memo', direction: 'credit', amount: Money.parse('2', NATIVE), counterparty: B, memo: null, ledger: 13, txHash: '2'.repeat(64) },
      {
        ...base, externalId: 'ledger-origin', direction: 'credit', amount: Money.parse('4', NATIVE), counterparty: null, memo: null, ledger: 14, txHash: '3'.repeat(64),
        origin: { balanceId: null, creator: null, memo: null, txHash: null, ledger: 7 },
      },
      {
        ...base, externalId: 'tx-origin', direction: 'credit', amount: Money.parse('6', NATIVE), counterparty: B, memo: null, ledger: 15, txHash: '4'.repeat(64),
        origin: { balanceId: null, creator: null, memo: null, txHash: '5'.repeat(64), ledger: null },
      },
    ]
    return await store.transaction(async (tx) => {
      const ids = new Map<string, string>()
      for (const m of (await tx.insertMovements(movements)).inserted) ids.set(m.externalId, m.id)
      const claimed = ids.get('claimed')!
      await tx.recordMovementConfirmation({ tenantId: T, movementId: claimed, status: 'confirmed', horizon: 'https://horizon.example', checkedAt: new Date('2026-10-06T00:00:00Z') })
      const e = await tx.insertExpectation({ tenantId: T, reference: 'INV-7', account: A, amount: Money.parse('25', NATIVE) })
      await tx.allocate({ tenantId: T, movementId: claimed, expectationId: e.id, amount: Money.parse('25', NATIVE), strategy: 'manual', score: null })
      const expired = await tx.openException({ tenantId: T, code: 'EXPECTATION_EXPIRED', expectationId: e.id, account: A, amount: Money.parse('1', NATIVE), detail: 'short by 1' })
      const unexpected = await tx.openException({ tenantId: T, code: 'UNEXPECTED_CREDIT', movementId: ids.get('no-memo')!, account: A, amount: Money.parse('2', NATIVE), detail: 'who sent this?' })
      const anonymous = await tx.openException({ tenantId: T, code: 'UNEXPECTED_CREDIT', movementId: ids.get('ledger-origin')!, account: A, amount: Money.parse('4', NATIVE), detail: 'no payer' })
      return {
        ledgerOrigin: ids.get('ledger-origin')!, txOrigin: ids.get('tx-origin')!, anonymous: anonymous.id,
        cwd, claimed, hashMemo: ids.get('hash-memo')!, returned: ids.get('returned')!, noMemo: ids.get('no-memo')!,
        expectation: e.id, expired: expired.id, unexpected: unexpected.id,
      }
    })
  } finally {
    await store.close()
  }
}

describe('nostro show for uncommon records', () => {
  let r: Records
  beforeAll(async () => {
    r = await records()
  }, 30_000)

  it('shows an id memo, a claimable-balance origin, a confirmation, and an allocation without a score', async () => {
    const run = await nostro(r.cwd, ['show', r.claimed])
    expect(run).toMatchObject({ code: 0, stderr: '' })
    expect(run.stdout).toBe(
      `Movement ${r.claimed}\n` +
        '  credit 25.0000000 XLM   occurred 2026-10-05 12:00 UTC   ledger 10   pending\n' +
        '  counterparty -   memo 42\n' +
        `  account ${A}   transaction -\n` +
        `  origin balance ${BALANCE_1}   creator ${B}   memo text: from cb\n` +
        `  origin tx ${'b'.repeat(64)}   ledger 9\n` +
        'Confirmation: confirmed by https://horizon.example at 2026-10-06T00:00:00.000Z (1 attempt(s))\n' +
        'Allocations:\n' +
        `  25.0000000 XLM to ${r.expectation} via manual\n`,
    )
  })

  it('shows a hash memo, and an origin that names only its balance', async () => {
    const run = await nostro(r.cwd, ['show', r.hashMemo])
    expect(run.code).toBe(0)
    expect(run.stdout).toBe(
      `Movement ${r.hashMemo}\n` +
        '  debit 3.0000000 XLM   occurred 2026-10-05 12:00 UTC   ledger 11   pending\n' +
        `  counterparty ${B}   memo ${'c'.repeat(64)}\n` +
        `  account ${A}   transaction ${'d'.repeat(64)}\n` +
        `  origin balance ${BALANCE_2}\n`,
    )
  })

  it('shows an origin known only by its ledger or only by its transaction', async () => {
    const byLedger = await nostro(r.cwd, ['show', r.ledgerOrigin])
    expect(byLedger.stdout).toContain(`  account ${A}   transaction ${'3'.repeat(64)}\n  origin balance -\n  origin tx -   ledger 7\nExceptions:\n`)
    const byTx = await nostro(r.cwd, ['show', r.txOrigin])
    expect(byTx.stdout.endsWith(`  origin balance -\n  origin tx ${'5'.repeat(64)}\n`)).toBe(true)
  })

  it('shows a dash for the payer of an exception movement with no counterparty', async () => {
    const run = await nostro(r.cwd, ['show', r.anonymous])
    expect(run.stdout).toMatch(new RegExp(`\\n  no payer\\n  movement ${r.ledgerOrigin}: 4\\.0000000 XLM from -\\n$`))
  })

  it('shows a return memo, and a dash for no memo', async () => {
    expect((await nostro(r.cwd, ['show', r.returned])).stdout).toContain(`  counterparty ${B}   memo ${'f'.repeat(64)}\n`)
    const none = await nostro(r.cwd, ['show', r.noMemo])
    expect(none.stdout).toContain(`  counterparty ${B}   memo -\n`)
    expect(none.stdout.endsWith('Exceptions:\n  UNEXPECTED_CREDIT open: who sent this?\n')).toBe(true)
  })

  it('shows an exception with an expectation but no movement, as text and JSON', async () => {
    const text = await nostro(r.cwd, ['show', r.expired])
    expect(text.code).toBe(0)
    expect(text.stdout).toMatch(new RegExp(
      `^Exception ${r.expired}\\n  EXPECTATION_EXPIRED open, opened \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\n  short by 1\\n  expectation INV-7: 25\\.0000000 XLM\\n$`,
    ))
    const json = JSON.parse((await nostro(r.cwd, ['show', r.expired, '--json'])).stdout)
    expect(json).toMatchObject({
      exception: { id: r.expired, code: 'EXPECTATION_EXPIRED', movementId: null, expectationId: r.expectation },
      movement: null,
      expectation: { id: r.expectation, reference: 'INV-7', status: 'settled' },
    })
  })

  it('shows an exception with its movement and no expectation, and its movement detail in JSON', async () => {
    const text = await nostro(r.cwd, ['show', r.unexpected])
    expect(text.stdout).toMatch(new RegExp(`\\n  who sent this\\?\\n  movement ${r.noMemo}: 2\\.0000000 XLM from ${B}\\n$`))
    expect(text.stdout).not.toContain('expectation')
    const json = JSON.parse((await nostro(r.cwd, ['show', r.unexpected, '--json'])).stdout)
    expect(json.expectation).toBeNull()
    expect(json.movement.movement).toMatchObject({ id: r.noMemo, externalId: 'no-memo', memo: null })
    expect(json.movement.exceptions.map((x: { id: string }) => x.id)).toEqual([r.unexpected])
  })

  it('lists the expectation that a manual allocation paid, with its exception', async () => {
    const run = await nostro(r.cwd, ['show', 'INV-7'])
    expect(run.stdout).toBe(
      `Expectation INV-7 (${r.expectation})\n` +
        `  credit 25.0000000 XLM   status settled   account ${A}\n` +
        'Paid by:\n' +
        `  25.0000000 XLM to ${r.expectation} via manual\n` +
        'Exceptions:\n' +
        '  EXPECTATION_EXPIRED open: short by 1\n',
    )
  })

  it('needs something to show', async () => {
    expect(await nostro(r.cwd, ['show'])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('Give a movement id, transaction hash, exception id, expectation id or reference.'),
    })
  })
})

describe('nostro show for an id two records share', () => {
  it('refuses to guess, and shows nothing', async () => {
    const r = await records()
    const db = new Database(join(r.cwd, 'nostro.db'))
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'exceptions'").all() as { name: string }[]) {
      db.exec(`DROP TRIGGER ${name}`)
    }
    db.pragma('foreign_keys = OFF')
    db.prepare('UPDATE exceptions SET id = ? WHERE id = ?').run(r.hashMemo, r.unexpected)
    db.close()
    expect(await nostro(r.cwd, ['show', r.hashMemo])).toMatchObject({
      code: 1,
      stdout: '',
      stderr: `nostro: ${JSON.stringify(r.hashMemo)} matches more than one record; nothing is shown.\n`,
    })
  })
})
