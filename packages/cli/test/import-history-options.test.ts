/**
 * nostro import-history: the text summary, the options it needs, a line that
 * is not JSON, a file it cannot read, and an account with an opening balance.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Money, NATIVE } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { A, B, migrated, nostro } from './helpers.js'

function exportRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    transaction_hash: '1'.repeat(64), transaction_id: 1, operation_id: 2, event_topic: 'transfer',
    from: B, to: A, to_muxed: null, to_muxed_id: null, asset_type: 'native', asset_code: null,
    asset_issuer: null, amount_raw: '10000000', ledger_sequence: 10,
    closed_at: '2025-01-01T00:00:00Z', contract_id: null, memo_type: 'MemoTypeMemoText', memo: 'INV-1',
    ...over,
  }
}

const importHistory = (cwd: string, ...argv: string[]) => nostro(cwd, ['import-history', '--network', 'testnet', ...argv])

describe('nostro import-history', () => {
  it('prints what it imported, with no Horizon movement yet, then with one', async () => {
    const cwd = await migrated()
    writeFileSync(join(cwd, 'h.jsonl'), `${JSON.stringify(exportRow())}\n`)
    expect(await importHistory(cwd, '--account', A, '--file', 'h.jsonl')).toMatchObject({
      code: 0,
      stderr: '',
      stdout:
        'Imported: 1; already present: 0; after Horizon seam: 0; contract tokens: 0; unrelated rows: 0.\n' +
        'First Horizon movement: none.\n',
    })

    const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    await store.transaction((tx) => tx.insertMovements([{
      tenantId: 'default', network: 'testnet', source: 'horizon', externalId: 'horizon-1', account: A,
      direction: 'credit', kind: 'transfer', amount: Money.parse('3', NATIVE), counterparty: B,
      ledger: 20, occurredAt: new Date('2025-01-02T00:00:00Z'), txHash: '2'.repeat(64), operationId: '3',
    }]))
    await store.close()
    writeFileSync(join(cwd, 'h2.jsonl'), [exportRow(), exportRow({ transaction_hash: '4'.repeat(64), ledger_sequence: 25 })].map((r) => JSON.stringify(r)).join('\n'))
    expect((await importHistory(cwd, '--account', A, '--file', 'h2.jsonl')).stdout).toBe(
      'Imported: 0; already present: 1; after Horizon seam: 1; contract tokens: 0; unrelated rows: 0.\n' +
        'First Horizon movement: 20.\n',
    )
  })

  it('needs a file and exactly one classic account', async () => {
    const cwd = await migrated()
    for (const [argv, message] of [
      [['--account', A], 'Give the Hubble export with --file <path>.'],
      [['--account', A, '--file', ''], 'Give the Hubble export with --file <path>.'],
      [['--account', A, '--account', B, '--file', 'h.jsonl'], 'import-history needs exactly one classic G... --account.'],
    ] as const) {
      const run = await importHistory(cwd, ...argv)
      expect(run, argv.join(' ')).toMatchObject({ code: 2, stdout: '' })
      expect(run.stderr.startsWith(`nostro: ${message}\n`), run.stderr).toBe(true)
    }
  })

  it('stops at a line that is not JSON, or a file it cannot read, writing nothing', async () => {
    const cwd = await migrated()
    writeFileSync(join(cwd, 'bad.jsonl'), `${JSON.stringify(exportRow())}\n{ nope\n`)
    expect(await importHistory(cwd, '--account', A, '--file', 'bad.jsonl')).toMatchObject({
      code: 1, stdout: '', stderr: 'nostro: Invalid JSON in bad.jsonl on line 2.\n',
    })
    expect(await importHistory(cwd, '--account', A, '--file', 'missing.jsonl')).toMatchObject({
      code: 1, stdout: '', stderr: 'nostro: Cannot read missing.jsonl: ENOENT.\n',
    })
    expect(JSON.parse((await nostro(cwd, ['movements', '--json'])).stdout)).toEqual([])
  })

  it('refuses an account that has an opening balance', async () => {
    const cwd = await migrated()
    const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    await store.transaction((tx) => tx.insertAccountOpening({
      tenantId: 'default', network: 'testnet', account: A, ledger: 100, occurredAt: new Date('2026-09-15T00:00:00Z'),
      balances: [{ amount: Money.parse('100', NATIVE), lastModifiedLedger: 100 }],
    }))
    await store.close()
    writeFileSync(join(cwd, 'h.jsonl'), `${JSON.stringify(exportRow())}\n`)
    expect(await importHistory(cwd, '--account', A, '--file', 'h.jsonl')).toMatchObject({
      code: 1, stdout: '', stderr: `nostro: Cannot import Hubble history for ${A}: an opening balance exists.\n`,
    })
  })
})
