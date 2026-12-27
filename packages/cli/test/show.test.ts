import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MemoryStore, Money, NATIVE, asset, type Store } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '@nostro-labs/server'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { FakeHorizon } from 'nostro-testkit'
import { A, B, SERVE_KEY, migrated, nostro, startServe, workspace as emptyWorkspace } from './helpers.js'

/** Sync one payment from B to A with the given memo, after an expectation for it. */
async function workspace(payments: { ledger: number; amount: string; memo?: string }[], expectation?: { reference: string; amount: string }, keepSourceRecords = false) {
  const h = new FakeHorizon()
  for (const p of payments) h.payment(p.ledger, B, A, p.amount, p.memo === undefined ? {} : { memo: p.memo })
  const cwd = await migrated()
  const synced = await nostro(cwd, ['sync', '--account', A, ...(keepSourceRecords ? ['--keep-source-records'] : [])], { fetch: h.fetch })
  if (synced.code !== 0) throw new Error(synced.stderr)
  if (expectation !== undefined) {
    const made = await nostro(cwd, ['expect', expectation.reference, '--account', A, '--amount', expectation.amount])
    if (made.code !== 0) throw new Error(made.stderr)
  }
  const reconciled = await nostro(cwd, ['reconcile'])
  if (reconciled.code !== 0) throw new Error(reconciled.stderr)
  return cwd
}

async function firstMovementId(cwd: string): Promise<string> {
  const listed = JSON.parse((await nostro(cwd, ['movements', '--json'])).stdout) as { id: string }[]
  return listed[0]!.id
}

describe('nostro movements', () => {
  it('lists movements with their disposition and memo', async () => {
    const cwd = await workspace([{ ledger: 10, amount: '25', memo: 'inv #1042' }], { reference: 'INV-1042', amount: '25' })
    const run = await nostro(cwd, ['movements'])
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('allocated')
    expect(run.stdout).toContain('text: inv #1042')
  })

  it('filters by disposition and refuses an unknown one', async () => {
    const cwd = await workspace([{ ledger: 10, amount: '25', memo: 'inv #1042' }], { reference: 'INV-1042', amount: '25' })
    expect((await nostro(cwd, ['movements', '--disposition', 'ignored'])).stdout).toBe('No movements.\n')
    const bad = await nostro(cwd, ['movements', '--disposition', 'settled'])
    expect(bad.code).toBe(2)
    expect(bad.stderr).toContain('--disposition takes')
  })
})

describe('nostro show', () => {
  it('prints retained Horizon records in JSON and readable output', async () => {
    const cwd = await workspace([{ ledger: 10, amount: '25', memo: 'inv #1042' }], undefined, true)
    const id = await firstMovementId(cwd)
    const jsonResult = await nostro(cwd, ['show', id, '--source', '--json'])
    expect(jsonResult.code).toBe(0)
    expect(JSON.parse(jsonResult.stdout).sourceRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'effect', digest: expect.stringMatching(/^[0-9a-f]{64}$/) }),
      expect.objectContaining({ kind: 'operation', digest: expect.stringMatching(/^[0-9a-f]{64}$/) }),
    ]))
    const readable = await nostro(cwd, ['show', id, '--source'])
    expect(readable.stdout).toContain('Source records:')
    expect(readable.stdout).toContain('effect ')
  })

  it('traces a movement to its allocation and journal', async () => {
    const cwd = await workspace([{ ledger: 10, amount: '25', memo: 'inv #1042' }], { reference: 'INV-1042', amount: '25' })
    const run = await nostro(cwd, ['show', await firstMovementId(cwd)])
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('Allocations:')
    expect(run.stdout).toContain('via')
    expect(run.stdout).toContain('Journal:')
  })

  it('shows an expectation by its reference, with the movement that paid it', async () => {
    const cwd = await workspace([{ ledger: 10, amount: '25', memo: 'inv #1042' }], { reference: 'INV-1042', amount: '25' })
    const run = await nostro(cwd, ['show', 'INV-1042'])
    expect(run.code).toBe(0)
    expect(run.stdout).toMatch(/^Expectation INV-1042 /)
    expect(run.stdout).toContain('Paid by:')
  })

  it('shows an exception with its movement, after an overpayment', async () => {
    // The memo names the invoice, so the engine matches it and finds the excess.
    const cwd = await workspace([{ ledger: 10, amount: '30', memo: 'INV-1042' }], { reference: 'INV-1042', amount: '25' })
    const listed = JSON.parse((await nostro(cwd, ['exceptions', '--json'])).stdout) as { id: string; code: string }[]
    const overpayment = listed.find((x) => x.code === 'OVERPAYMENT')
    expect(overpayment).toBeDefined()
    const run = await nostro(cwd, ['show', overpayment!.id])
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('OVERPAYMENT open')
    expect(run.stdout).toContain('movement ')
  })

  it('exits 1 with a clear message for an unknown id', async () => {
    const cwd = await workspace([{ ledger: 10, amount: '25' }])
    const run = await nostro(cwd, ['show', '00000000-0000-4000-8000-000000000000'])
    expect(run.code).toBe(1)
    expect(run.stderr).toContain('No movement, exception or expectation matches')
  })

  it('escapes control characters in a payer memo', async () => {
    const cwd = await workspace([{ ledger: 10, amount: '25', memo: 'a\u0007b' }])
    const run = await nostro(cwd, ['show', await firstMovementId(cwd)])
    expect(run.stdout).toContain('\\u0007')
    expect(run.stdout).not.toContain('\u0007')
  })

  it('prints the same JSON as GET /v1/movements/:id for the same movement', async () => {
    const cwd = await workspace([{ ledger: 10, amount: '25', memo: 'inv #1042' }], { reference: 'INV-1042', amount: '25' })
    const id = await firstMovementId(cwd)
    const shown = JSON.parse((await nostro(cwd, ['show', id, '--json'])).stdout)

    const server = await startServe(cwd, [], { env: { NOSTRO_API_KEYS: `default:${SERVE_KEY}` } })
    try {
      const response = await server.get(`/v1/movements/${id}`)
      expect(response.status).toBe(200)
      expect(shown).toEqual(await response.json())
    } finally {
      await server.stop()
    }
  }, 120_000)

  it('prints what the other side of a path payment sent or received, locally and through --api', async () => {
    const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
    const paths = async (store: Store, tenantId: string) => {
      const { inserted: [credit, debit] } = await store.transaction((tx) => tx.insertMovements([
        { tenantId, network: 'testnet', source: 'fixture', externalId: 'path-in', account: A, direction: 'credit', kind: 'transfer',
          amount: Money.parse('2', NATIVE), counterAmount: Money.parse('1.5', USDC), counterparty: B, ledger: 12, occurredAt: new Date('2026-10-06T00:00:00Z') },
        { tenantId, network: 'testnet', source: 'fixture', externalId: 'path-out', account: A, direction: 'debit', kind: 'transfer',
          amount: Money.parse('3', USDC), counterAmount: Money.parse('20', NATIVE), counterparty: B, ledger: 13, occurredAt: new Date('2026-10-06T00:01:00Z') },
      ]))
      return [credit!.id, debit!.id] as const
    }
    const expected = [
      `  credit 2.0000000 XLM   payer sent 1.5000000 ${USDC}   occurred 2026-10-06 00:00 UTC   ledger 12   `,
      `  debit 3.0000000 ${USDC}   recipient received 20.0000000 XLM   occurred 2026-10-06 00:01 UTC   ledger 13   `,
    ]

    const cwd = await migrated()
    const local = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    const ids = await paths(local, 'default').finally(() => local.close())
    for (const [i, id] of ids.entries()) {
      const run = await nostro(cwd, ['show', id])
      expect(run.code, run.stderr).toBe(0)
      expect(run.stdout).toContain(expected[i])
      expect(run.stdout).not.toContain('undefined')
    }

    const store = new MemoryStore()
    const remoteIds = await paths(store, 'acme')
    const key = 'k'.repeat(40)
    const server = createServer({ store, authenticate: apiKeys({ [key]: 'acme' }) })
    await server.listen({ port: 0, host: '127.0.0.1' })
    try {
      const api = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`
      for (const [i, id] of remoteIds.entries()) {
        const run = await nostro(emptyWorkspace(), ['show', id, '--api', api], { env: { NOSTRO_API_KEY: key } })
        expect(run.code, run.stderr).toBe(0)
        expect(run.stdout).toContain(expected[i])
        expect(run.stdout).not.toContain('undefined')
      }
    } finally {
      await server.close()
    }
  }, 60_000)
})
