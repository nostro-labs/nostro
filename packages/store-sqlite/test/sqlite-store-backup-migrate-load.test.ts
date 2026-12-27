/**
 * Whole-database paths of SqliteStore: `backup()` (its copy and its refusals), the guards `migrate()` and
 * the first `transaction()` run against the migrations table, and a tenant
 * dump loaded back with the record kinds the shared dump suite does not carry
 * (tenant charts, accrual mode, a pruned event log, export marks past the
 * journal, muxed and fingerprinted invoices, amountless exceptions).
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, describe, expect, it } from 'vitest'
import {
  DEFAULT_CHART,
  Money,
  SchemaChecksumError,
  SchemaVersionError,
  asset,
  dumpTenant,
  loadTenant,
} from '@nostro-labs/nostro'
import { SqliteStore } from '../src/index.js'
import { MIGRATIONS } from '../src/schema.js'

const dir = mkdtempSync(join(tmpdir(), 'nostro-sqlite-backup-'))
let files = 0
const freshFile = () => join(dir, `store-${++files}.db`)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const T = 'whole-db-tenant'
const ACCOUNT = `G${'A'.repeat(55)}`
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)
const AT = new Date('2026-10-01T12:00:00.000Z')
const later = (minutes: number) => new Date(AT.getTime() + minutes * 60_000)

async function freshStore(filename = freshFile(), now?: () => Date): Promise<SqliteStore> {
  const store = new SqliteStore({ filename, ...(now === undefined ? {} : { now }) })
  await store.migrate()
  return store
}

/** Names in `folder` that a backup to `target` would have started as its temporary copy. */
const temporaries = (folder: string, target: string) => readdirSync(folder).filter((name) => name.startsWith(`${target}.tmp-`))

describe('SqliteStore backup', () => {
  it('writes a copy that opens as a store with the same books', async () => {
    const store = await freshStore()
    const target = join(dir, 'copy.db')
    try {
      const invoice = await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('10') }))
      await store.backup(target)
      expect(statSync(target).isFile()).toBe(true)
      // The copy is one self-contained file: no temporary copy, WAL or shared-memory file is left.
      expect(temporaries(dir, 'copy.db')).toEqual([])
      expect(existsSync(`${target}-wal`) || existsSync(`${target}-shm`)).toBe(false)
      const copy = new Database(target, { readonly: true })
      try {
        expect(copy.pragma('journal_mode', { simple: true })).toBe('delete')
      } finally {
        copy.close()
      }
      expect(readdirSync(dir).filter((name) => name.startsWith('copy.db'))).toEqual(['copy.db'])

      const restored = new SqliteStore({ filename: target })
      try {
        expect(await restored.getExpectation(T, invoice.id)).toEqual(invoice)
        expect((await restored.checkSchema()).ok).toBe(true)
      } finally {
        await restored.close()
      }
    } finally {
      await store.close()
    }
  })

  it('refuses to overwrite the live database or an existing file', async () => {
    const filename = freshFile()
    const store = await freshStore(filename)
    const existing = join(dir, 'keep.db')
    writeFileSync(existing, 'not a database')
    try {
      await expect(store.backup(filename)).rejects.toThrow('backup destination must differ from the live database')
      await expect(store.backup(existing)).rejects.toThrow(`backup already exists: ${existing}`)
      expect(readFileSync(existing, 'utf8')).toBe('not a database')
      expect(temporaries(dir, 'keep.db')).toEqual([])
    } finally {
      await store.close()
    }
  })

  it('fails without leaving anything when the destination folder does not exist', async () => {
    const store = await freshStore()
    const missing = join(dir, 'no-such-folder')
    try {
      await expect(store.backup(join(missing, 'copy.db'))).rejects.toThrow()
      expect(existsSync(missing)).toBe(false)
    } finally {
      await store.close()
    }
  })
})

describe('SqliteStore migration guards', () => {
  it('refuses a migrations table that records a migration newer than this code', async () => {
    const filename = freshFile()
    await (await freshStore(filename)).close()
    const db = new Database(filename)
    db.prepare('INSERT INTO migrations (version, checksum, applied_at) VALUES (?, ?, 0)').run(MIGRATIONS.length + 1, 'f'.repeat(64))
    db.close()

    const store = new SqliteStore({ filename })
    try {
      const refused = store.migrate()
      await expect(refused).rejects.toBeInstanceOf(SchemaVersionError)
      await expect(refused).rejects.toMatchObject({ current: MIGRATIONS.length + 1, latest: MIGRATIONS.length })
      expect((await store.schemaVersion()).current).toBe(MIGRATIONS.length)
    } finally {
      await store.close()
    }
  })

  it('refuses a migrations row for a version this code never had, with no checksum to expect', async () => {
    const filename = freshFile()
    await (await freshStore(filename)).close()
    const db = new Database(filename)
    db.prepare('INSERT INTO migrations (version, checksum, applied_at) VALUES (0, ?, 0)').run('bogus')
    db.close()

    const store = new SqliteStore({ filename })
    try {
      const refused = store.migrate()
      await expect(refused).rejects.toBeInstanceOf(SchemaChecksumError)
      await expect(refused).rejects.toMatchObject({ migration: 0, expected: 'unknown', actual: 'bogus' })
    } finally {
      await store.close()
    }
  })

  it('runs transactions on an up-to-date file opened without calling migrate()', async () => {
    const filename = freshFile()
    await (await freshStore(filename)).close()

    const store = new SqliteStore({ filename })
    try {
      const first = await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('1') }))
      const second = await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'INV-2', account: ACCOUNT, amount: usdc('2') }))
      expect((await store.listExpectations({ tenantId: T })).map((e) => e.id)).toEqual([first.id, second.id])
      expect(await store.schemaVersion()).toEqual({ current: MIGRATIONS.length, latest: MIGRATIONS.length })
    } finally {
      await store.close()
    }
  })
})

describe('SqliteStore tenant load', () => {
  async function collect(lines: AsyncIterable<string>): Promise<string[]> {
    const out: string[] = []
    for await (const line of lines) out.push(line)
    return out
  }

  it('carries charts, accrual mode, a pruned log, export marks and amountless records into another store', async () => {
    let clock = AT
    const src = await freshStore(freshFile(), () => clock)
    const dst = await freshStore()
    try {
      const chart = { ...DEFAULT_CHART, receivable: '1200-receivable', rules: [] }
      await src.transaction(async (tx) => {
        await tx.insertTenantChart({ tenantId: T, chart })
        await tx.insertExpectation({ tenantId: T, reference: 'MUX-1', account: ACCOUNT, amount: usdc('10'), muxedId: 'issue', fingerprintSuffix: 'allocate' })
      })
      // The first event ages out of the log before the rest are written.
      expect((await src.transaction((tx) => tx.pruneEventsBefore(T, later(1)))).deleted).toBe(1)
      clock = later(10)
      await src.transaction(async (tx) => {
        await tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: ACCOUNT, detail: 'payment without a memo' })
        await tx.postJournalEntry({
          tenantId: T, kind: 'manual', description: 'write off', lines: [
            { account: 'assets:suspense', role: 'other', side: 'credit', amount: usdc('3') },
            { account: 'expenses:write-off', role: 'uncategorized_expense', side: 'debit', amount: usdc('3') },
          ],
        })
        await tx.setWebhookRetryState(T, 'billing', { tenantId: T, consumer: 'billing', consecutiveFailures: 2, nextAttemptAt: later(30) })
        await tx.recordSyncState({
          tenantId: T, network: 'testnet', source: 'horizon', account: ACCOUNT, cursor: null, lastAttemptAt: later(10),
          lastSuccessAt: null, caughtUp: false, lastError: 'horizon returned 503', lastErrorAt: later(10),
        })
      })
      // Marks set by hand, past anything in the journal.
      await src.exportSetMark(T, 'erp', 900)
      await src.exportSetMark(T, 'erp', 950)
      await src.transaction((tx) => tx.accrualSetMode(T, true))

      const lines = await collect(dumpTenant({ store: src, tenantId: T }))
      const kinds = new Set(lines.map((line) => (JSON.parse(line) as { kind: string }).kind))
      for (const kind of ['tenant_chart', 'accrual_mode', 'event_prune_state', 'export_batch', 'webhook_retry_state', 'sync_state', 'exception', 'journal_entry']) {
        expect(kinds, kind).toContain(kind)
      }
      const summary = await loadTenant({ store: dst, source: lines })
      expect(summary.counts).toMatchObject({ tenant_chart: 1, accrual_mode: 1, event_prune_state: 1, export_batch: 2, expectation: 1, exception: 1 })

      expect(await dst.listTenantCharts(T)).toEqual(await src.listTenantCharts(T))
      expect((await dst.getTenantChart(T))?.chart.receivable).toBe('1200-receivable')
      expect(await dst.accrualGetMode(T)).toBe(true)

      const [invoice] = await dst.listExpectations({ tenantId: T })
      const [original] = await src.listExpectations({ tenantId: T })
      expect(invoice).toMatchObject({ reference: 'MUX-1', muxedId: original!.muxedId, fingerprintSuffix: original!.fingerprintSuffix })
      expect(invoice!.muxedId).not.toBeNull()
      expect(invoice!.fingerprintSuffix).not.toBeNull()
      expect(invoice!.amount.equals(original!.amount)).toBe(true)

      const [exception] = await dst.listExceptions({ tenantId: T })
      expect(exception).toMatchObject({ code: 'MEMO_MISSING', amount: null, movementId: null, detail: 'payment without a memo' })
      const [entry] = await dst.listJournalEntries({ tenantId: T })
      expect(entry!.lines.map((l) => [l.account, l.entityId ?? null, l.amount.toString()])).toEqual([
        ['assets:suspense', null, '3.0000000'],
        ['expenses:write-off', null, '3.0000000'],
      ])

      expect(await dst.getWebhookRetryState(T, 'billing')).toEqual(await src.getWebhookRetryState(T, 'billing'))
      expect(await dst.listSyncState(T)).toEqual(await src.listSyncState(T))
      // Seqs that no journal entry had are kept as they were.
      expect((await dst.exportListBatches(T, 'erp')).map((b) => [b.number, b.lastSeq])).toEqual([[1, 900], [2, 950]])
      expect((await dst.exportListBatches(T, 'erp'))[1]!.firstSeq).toBe(901)
      expect(await dst.exportGetMark(T, 'erp')).toBe('950')

      // The pruned event was never dumped, so nothing loaded sits at or before it.
      expect(await dst.getEventsPrunedThrough(T)).toBe(0)
      expect((await dst.listEvents({ tenantId: T })).map((e) => e.type)).toEqual((await src.listEvents({ tenantId: T })).map((e) => e.type))
    } finally {
      await src.close()
      await dst.close()
    }
  }, 20_000)

  it('loads an accrual mode that is switched off as off', async () => {
    const store = await freshStore()
    try {
      expect(await store.loadRecords('quiet', [{ kind: 'accrual_mode', data: { enabled: false } }])).toEqual({ accrual_mode: 1 })
      expect(await store.accrualGetMode('quiet')).toBe(false)
      expect((await store.listTenants()).map((t) => t.tenantId)).toEqual(['quiet'])
    } finally {
      await store.close()
    }
  })
})
