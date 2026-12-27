import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Money, NATIVE, encodeContractId, muxedAddress } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { muxedLabel } from '../src/commands/movements.js'
import { A, B, migrated, nostro } from './helpers.js'

async function withPayments(count: number): Promise<string> {
  const cwd = await migrated()
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  try {
    await store.transaction((tx) =>
      tx.insertMovements(
        Array.from({ length: count }, (_, i) => ({
          tenantId: 'default',
          network: 'testnet',
          source: 'horizon',
          externalId: `p-${i + 1}`,
          account: A,
          direction: 'credit' as const,
          kind: 'transfer' as const,
          amount: Money.parse(String(i + 1), NATIVE),
          counterparty: B,
          memo: null,
          ledger: 10 + i,
          occurredAt: new Date(Date.UTC(2026, 0, 1 + i)),
        })),
      ),
    )
  } finally {
    await store.close()
  }
  return cwd
}

describe('nostro movements: page hints and memo checks', () => {
  it('says where to continue when a table in seq order fills --limit, and not for newest first', async () => {
    const cwd = await withPayments(3)
    const seqs = (JSON.parse((await nostro(cwd, ['movements', '--order', 'asc', '--json'])).stdout) as { seq: number }[]).map((m) => m.seq)
    expect(seqs).toHaveLength(3)

    const asc = await nostro(cwd, ['movements', '--order', 'asc', '--limit', '2'])
    expect(asc.code).toBe(0)
    expect(asc.stdout.trimEnd().split('\n')).toHaveLength(3)
    expect(asc.stderr).toBe(`More may follow: --after ${seqs[1]}\n`)

    const after = await nostro(cwd, ['movements', '--after', String(seqs[1]), '--limit', '2'])
    expect(after.stdout.trimEnd().split('\n')).toHaveLength(2)
    expect(after.stderr).toBe('')

    const newest = await nostro(cwd, ['movements', '--limit', '2'])
    expect(newest.stdout.trimEnd().split('\n')).toHaveLength(3)
    expect(newest.stderr).toBe('')
  })

  it('refuses an empty --memo with exit status 2', async () => {
    const cwd = await withPayments(1)
    expect(await nostro(cwd, ['movements', '--memo='])).toEqual({ code: 2, stdout: '', stderr: 'nostro: --memo needs a value.\nRun "nostro movements --help" for usage.\n' })
  })

  it('labels a muxed payment by its M... address, or by its id when the account cannot carry one', () => {
    expect(muxedLabel({ account: A, muxedId: null })).toBe('')
    expect(muxedLabel({ account: A, muxedId: 5n })).toBe(muxedAddress(A, 5n))
    expect(muxedLabel({ account: encodeContractId(new Uint8Array(32).fill(3)), muxedId: 5n })).toBe('id 5')
  })
})
