/**
 * nostro period: a passing check as JSON, every blocker in the text report
 * (open exceptions, unposted decisions, and more than twenty of each), and
 * the history of a plain close and a reopen as text and JSON.
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { NewMovement } from '@nostro-labs/nostro'
import { Money, NATIVE } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { A, migrated, nostro } from './helpers.js'

const T = 'default'

const movement = (externalId: string): NewMovement => ({
  tenantId: T, account: A, network: 'testnet', source: 'fixture', externalId,
  direction: 'credit', kind: 'transfer', amount: Money.parse('7', NATIVE),
  occurredAt: new Date('2026-09-20T00:00:00Z'), ledger: 9,
})

/** `pending` pending movements, `unposted` movements ignored by hand and not posted, and `exceptions` open exceptions on expectations. */
async function blocked(counts: { pending: number; unposted: number; exceptions: number }): Promise<string> {
  const cwd = await migrated()
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  try {
    await store.transaction(async (tx) => {
      await tx.insertMovements([
        ...Array.from({ length: counts.pending }, (_, i) => movement(`pending-${i}`)),
        ...Array.from({ length: counts.unposted }, (_, i) => movement(`ignored-${i}`)),
      ])
      for (const m of await tx.listMovements({ tenantId: T, limit: 1000 })) {
        if (m.externalId.startsWith('ignored-')) await tx.setDisposition(T, m.id, 'ignored', 'test payment')
      }
      for (let i = 0; i < counts.exceptions; i++) {
        const e = await tx.insertExpectation({ tenantId: T, reference: `INV-${i}`, account: A, amount: Money.parse('5', NATIVE) })
        await tx.openException({ tenantId: T, code: 'EXPECTATION_EXPIRED', expectationId: e.id, account: A, amount: e.amount, detail: 'expired' })
      }
    })
  } finally {
    await store.close()
  }
  return cwd
}

describe('nostro period check', () => {
  it('exits 0 with a passing report as JSON', async () => {
    const cwd = await migrated()
    const run = await nostro(cwd, ['period', 'check', '--through', '2026-09-30', '--json'])
    expect(run).toMatchObject({ code: 0, stderr: '' })
    expect(JSON.parse(run.stdout)).toEqual({
      tenantId: T,
      through: '2026-09-30T23:59:59.999Z',
      ok: true,
      pendingMovements: { count: 0, ids: [] },
      openExceptions: { count: 0, ids: [] },
      syncBehind: { count: 0, accounts: [] },
      unpostedMovements: { count: 0, ids: [] },
      openMoney: [],
    })
  })

  it('lists one open exception and one unposted decision by id', async () => {
    const cwd = await blocked({ pending: 0, unposted: 1, exceptions: 1 })
    const report = JSON.parse((await nostro(cwd, ['period', 'check', '--through', '2026-12-31', '--json'])).stdout) as {
      openExceptions: { ids: string[] }; unpostedMovements: { ids: string[] }
    }
    const run = await nostro(cwd, ['period', 'check', '--through', '2026-12-31'])
    expect(run.code).toBe(1)
    expect(run.stdout).toBe(
      'Period check through 2026-12-31T23:59:59.999Z for default:\n' +
        '  ✓  no pending movements\n' +
        `  ✗  1 open exception(s): ${report.openExceptions.ids[0]}\n` +
        '  ✓  all watched accounts synced through the period\n' +
        `  ✗  1 decided movement(s) with no journal entry: ${report.unpostedMovements.ids[0]}\n` +
        '\nBlocked: resolve the issues above, or use --accept-open <reason> to record why they were accepted.\n',
    )
  })

  it('shows twenty ids of each blocker and marks that there are more', async () => {
    const cwd = await blocked({ pending: 21, unposted: 21, exceptions: 21 })
    const run = await nostro(cwd, ['period', 'check', '--through', '2026-12-31'])
    expect(run.code).toBe(1)
    const lines = run.stdout.split('\n')
    for (const [prefix, line] of [
      ['  ✗  21 pending movement(s): ', lines[1]],
      ['  ✗  21 open exception(s): ', lines[2]],
      ['  ✗  21 decided movement(s) with no journal entry: ', lines[4]],
    ] as const) {
      expect(line!.startsWith(prefix), line).toBe(true)
      expect(line!.endsWith(' …'), line).toBe(true)
      expect(line!.slice(prefix.length, -2).split(', ')).toHaveLength(20)
    }
  }, 30_000)
})

describe('nostro period list', () => {
  it('shows a close with nothing accepted and a reopen, as text and JSON', async () => {
    const cwd = await migrated()
    expect((await nostro(cwd, ['period', 'close', '--through', '2026-09-30'])).code).toBe(0)
    expect((await nostro(cwd, ['period', 'reopen', '--reason', 'late invoice'])).code).toBe(0)
    const history = JSON.parse((await nostro(cwd, ['period', 'list', '--json'])).stdout) as { action: string; at: string; blockerCounts: Record<string, number> }[]
    const zero = { openExceptions: 0, pendingMovements: 0, syncBehindAccounts: 0, unpostedMovements: 0 }
    expect(history).toEqual([
      { action: 'close', through: '2026-09-30T23:59:59.999Z', note: null, reason: null, acceptedOpen: null, blockerCounts: zero, at: expect.any(String) },
      { action: 'reopen', through: null, note: null, reason: 'late invoice', acceptedOpen: null, blockerCounts: expect.any(Object), at: expect.any(String) },
    ])
    const counts = Object.entries(history[0]!.blockerCounts).map(([k, v]) => `${k}=${v}`).join(', ')
    expect(await nostro(cwd, ['period', 'list'])).toMatchObject({
      code: 0,
      stdout:
        `${'at'.padEnd(26)}  action   detail\n` +
        `${history[0]!.at.padEnd(26)}  close    through 2026-09-30T23:59:59.999Z  blockers: ${counts}\n` +
        `${history[1]!.at.padEnd(26)}  reopen   reason: late invoice\n`,
    })
  })
})
