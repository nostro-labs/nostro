/**
 * MysqlStore administration paths the shared conformance suite does not
 * reach: connection strings, schema version handling, servers it refuses,
 * missing privileges, interrupted and old migrations, deadlock retries,
 * connections whose rollback failed, tenant listing, and dump/load of charts,
 * transfer links, accrual mode, sync state and pruned history.
 *
 * Set NOSTRO_TEST_MYSQL_DATABASE_URL to a server the tests may create databases
 * on; every store here lives in its own fresh database, dropped afterwards.
 */
import { randomUUID } from 'node:crypto'
import mysql from 'mysql2/promise'
import type { RowDataPacket } from 'mysql2'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NewMovement } from '@nostro-labs/nostro'
import {
  DEFAULT_CHART,
  Money,
  SchemaChecksumError,
  SchemaVersionError,
  TenantRemovalBlockedError,
  asset,
  dumpTenant,
  loadTenant,
  normalizeReference,
  postJournal,
} from '@nostro-labs/nostro'
import { MysqlStore } from '../src/index.js'
import { MIGRATION_CHECKSUMS, MIGRATIONS } from '../src/schema.js'

const url = process.env.NOSTRO_TEST_MYSQL_DATABASE_URL
if (url === undefined && process.env.CI !== undefined) {
  throw new Error('NOSTRO_TEST_MYSQL_DATABASE_URL must be set in CI; the MySQL store would go untested.')
}

const admin = url === undefined ? undefined : mysql.createPool(url)
const databases: string[] = []
const stores: MysqlStore[] = []

const quote = (name: string) => `\`${name}\``

const newDatabase = () => {
  const database = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
  databases.push(database)
  return database
}

async function createDatabase(): Promise<string> {
  const database = newDatabase()
  await admin!.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
  return database
}

function open(database: string): MysqlStore {
  const store = new MysqlStore({ connectionString: url!, database })
  stores.push(store)
  return store
}

async function freshStore(): Promise<{ store: MysqlStore; database: string }> {
  const database = await createDatabase()
  const store = open(database)
  await store.migrate()
  return { store, database }
}

async function databaseExists(database: string): Promise<boolean> {
  const [rows] = await admin!.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [database])
  return Number(rows[0]!.n) > 0
}

async function tablesIn(database: string): Promise<string[]> {
  const [rows] = await admin!.query<RowDataPacket[]>(
    'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
    [database],
  )
  return rows.map((r) => String(r.name))
}

/** Answer each statement `rewrite` knows from it; pass the rest to the server. */
function rewriteQueries(store: MysqlStore, rewrite: (sql: string) => unknown) {
  const pool = store['pool']
  const getConnection = pool.getConnection.bind(pool)
  pool.getConnection = async () => {
    const conn = await getConnection()
    const query = conn.query.bind(conn)
    conn.query = ((...args: unknown[]) => {
      const answer = rewrite(typeof args[0] === 'string' ? args[0] : '')
      if (answer !== undefined) return answer
      return (query as (...a: unknown[]) => unknown)(...args)
    }) as typeof conn.query
    return conn
  }
}

afterAll(async () => {
  for (const store of stores) await store.close().catch(() => undefined)
  if (admin === undefined) return
  for (const database of new Set(databases)) {
    await admin.query(`DROP DATABASE IF EXISTS ${quote(database)}`).catch(() => undefined)
  }
  await admin.end()
}, 120_000)

const ACCOUNT = `G${'A'.repeat(55)}`
const PAYER = `G${'B'.repeat(55)}`
const OTHER_ACCOUNT = `G${'C'.repeat(55)}`
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)
const AT = new Date('2026-10-01T12:00:00Z')

let counter = 0
function movement(tenantId: string, over: Partial<NewMovement> = {}): NewMovement {
  counter += 1
  return {
    tenantId,
    network: 'testnet',
    source: 'horizon',
    externalId: `admin-${counter}`,
    account: ACCOUNT,
    direction: 'credit',
    kind: 'transfer',
    amount: usdc('10'),
    counterparty: PAYER,
    ledger: 1_000 + counter,
    txHash: counter.toString(16).padStart(64, '0'),
    occurredAt: AT,
    ...over,
  }
}

const ids = (rows: readonly { readonly id: string }[]) => rows.map((r) => r.id)

async function collect(lines: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = []
  for await (const line of lines) out.push(line)
  return out
}

/** Store-assigned positions: a load renumbers them, so they are left out of the comparison. */
const RENUMBERED = new Set(['seq', 'eventSeq', 'fromSeq', 'toSeq', 'firstSeq', 'lastSeq', 'prunedThrough'])
function comparable(lines: readonly string[]): unknown[] {
  return lines.flatMap((line) => {
    const parsed = JSON.parse(line) as { kind: string; data?: Record<string, unknown> }
    // The loaded store keeps no prune mark: the pruned prefix was never in the dump.
    if (parsed.kind === 'event_prune_state') return []
    if (parsed.kind === 'header' || parsed.kind === 'footer' || parsed.data === undefined) return [{ kind: parsed.kind }]
    const data: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(parsed.data)) if (!RENUMBERED.has(k)) data[k] = v
    return [{ kind: parsed.kind, data }]
  })
}

if (admin === undefined) {
  describe.skip('MysqlStore administration (set NOSTRO_TEST_MYSQL_DATABASE_URL to run)', () => {
    it('administration', () => {})
  })
} else {
  describe('MysqlStore administration', () => {
    it('migrates the database a connection string names when no database option is given', async () => {
      const database = newDatabase()
      const named = new URL(url!)
      named.pathname = `/${database}`
      const store = new MysqlStore({ connectionString: named.toString() })
      stores.push(store)
      expect(await databaseExists(database)).toBe(false)
      await store.migrate()
      expect(await databaseExists(database)).toBe(true)
      const [rows] = await admin.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${quote(database)}.migrations`)
      expect(Number(rows[0]!.n)).toBe(MIGRATIONS.length)
      expect(await store.schemaVersion()).toEqual({ current: MIGRATIONS.length, latest: MIGRATIONS.length })
    }, 60_000)

    it('reports version 0 for a database never migrated, and checks again on every transaction until it is current', async () => {
      const database = await createDatabase()
      const handle = open(database)
      expect(await handle.schemaVersion()).toEqual({ current: 0, latest: MIGRATIONS.length })
      // Behind is allowed (another process may be migrating); it is not remembered as checked.
      expect(await handle.transaction(async () => 'ran')).toBe('ran')

      const d = quote(database)
      await admin.query(`CREATE TABLE ${d}.migrations (version INT NOT NULL PRIMARY KEY, checksum VARCHAR(64), applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6))`)
      await admin.query(`INSERT INTO ${d}.migrations (version, checksum) VALUES (?, 'from-the-future')`, [MIGRATIONS.length + 1])
      expect(await handle.schemaVersion()).toEqual({ current: MIGRATIONS.length + 1, latest: MIGRATIONS.length })
      await expect(handle.transaction(async () => 'ran')).rejects.toBeInstanceOf(SchemaVersionError)
    })

    it('refuses to migrate past a journal row for a migration it never shipped', async () => {
      const { store, database } = await freshStore()
      await admin.query(`INSERT INTO ${quote(database)}.migrations (version, checksum) VALUES (0, 'abc')`)
      const err = await store.migrate().catch((e: unknown) => e)
      expect(err).toBeInstanceOf(SchemaChecksumError)
      expect(err).toMatchObject({ migration: 0, expected: 'unknown', actual: 'abc' })
      expect((await store.schemaVersion()).current).toBe(MIGRATIONS.length)
    }, 60_000)

    it('upgrades a migrations table from before checksums, filling in the checksum of each version it already ran', async () => {
      const database = await createDatabase()
      const d = quote(database)
      const conn = await admin.getConnection()
      try {
        await conn.query(`USE ${d}`)
        await conn.query(
          `CREATE TABLE ${d}.migrations (version INT NOT NULL PRIMARY KEY, applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB`,
        )
        for (const statement of MIGRATIONS[0]!(d)) await conn.query(statement)
        await conn.query(`INSERT INTO ${d}.migrations (version) VALUES (1)`)
      } finally {
        conn.release()
      }
      const store = open(database)
      await store.migrate()
      const [rows] = await admin.query<RowDataPacket[]>(`SELECT version, checksum FROM ${d}.migrations ORDER BY version`)
      expect(rows.map((r) => [Number(r.version), r.checksum])).toEqual(MIGRATIONS.map((_, i) => [i + 1, MIGRATION_CHECKSUMS[i]]))
      // Migrating again finds every checksum it expects.
      await expect(store.migrate()).resolves.toBeUndefined()
    }, 60_000)

    it('finishes a migration over its own result, skipping columns and constraints that exist, and rebuilds the reference index', async () => {
      const { store, database } = await freshStore()
      const d = quote(database)
      const T = 'backfill'
      const [quoted, plain] = await store.transaction((tx) =>
        tx.insertExpectations([
          { tenantId: T, reference: 'INV-77', account: ACCOUNT, amount: usdc('5'), memo: { type: 'text', value: 'ORDER 991' } },
          { tenantId: T, reference: 'INV-78', account: ACCOUNT, amount: usdc('6') },
        ]),
      )
      const byMemo = normalizeReference('ORDER 991')
      const byReference = normalizeReference('INV-78')
      expect(ids(await store.getExpectationsByNormalizedReference(T, byMemo))).toEqual([quoted!.id])
      // A stop before the index was filled: the rows are gone, and so are the journal rows of the
      // migration that adds reversal columns and constraints and of the last migration.
      await admin.query(`DELETE FROM ${d}.expectation_reference_index WHERE tenant_id = ?`, [T])
      const reversal = MIGRATIONS.findIndex((m) => m('`x`').some((s) => s.includes('ADD CONSTRAINT journal_entries_reversal'))) + 1
      expect(reversal).toBeGreaterThan(0)
      await admin.query(`DELETE FROM ${d}.migrations WHERE version IN (?, ?)`, [reversal, MIGRATIONS.length])
      expect(await store.getExpectationsByNormalizedReference(T, byMemo)).toEqual([])

      await store.migrate()
      expect(ids(await store.getExpectationsByNormalizedReference(T, byMemo))).toEqual([quoted!.id])
      expect(ids(await store.getExpectationsByNormalizedReference(T, normalizeReference('INV-77')))).toEqual([quoted!.id])
      expect(ids(await store.getExpectationsByNormalizedReference(T, byReference))).toEqual([plain!.id])
      expect((await store.schemaVersion()).current).toBe(MIGRATIONS.length)
      const check = await store.checkSchema()
      expect(check.differences).toEqual([])
    }, 90_000)

    it('refuses MariaDB and MySQL before 8.0.16 before it creates anything, naming the version it found', async () => {
      const refusal = async (version: string | undefined) => {
        const database = newDatabase()
        const store = open(database)
        rewriteQueries(store, (sql) =>
          sql === 'SELECT VERSION() AS version' ? Promise.resolve([version === undefined ? [] : [{ version }], []]) : undefined,
        )
        const err = await store.migrate().catch((e: unknown) => e)
        expect(await databaseExists(database)).toBe(false)
        return (err as Error).message
      }
      expect(await refusal('10.11.6-MariaDB-1:10.11.6+maria~ubu2204')).toMatch(/MariaDB \(10\.11\.6-MariaDB.*\) is not supported/)
      expect(await refusal('5.7.44-log')).toBe('MySQL 8.0.16+ is required; found 5.7.44-log.')
      expect(await refusal('8.0.15')).toBe('MySQL 8.0.16+ is required; found 8.0.15.')
      expect(await refusal('unreleased')).toBe('MySQL 8.0.16+ is required; found unreleased.')
      expect(await refusal(undefined)).toBe('MySQL 8.0.16+ is required; found an unknown version.')
    }, 60_000)

    it('explains a missing TRIGGER privilege, passes other refusals through, and leaves no scratch table behind', async () => {
      const refuseProbe = async (errno: number) => {
        const database = await createDatabase()
        const store = open(database)
        const refusal = Object.assign(new Error(`refused with ${errno}`), { errno })
        rewriteQueries(store, (sql) => (/CREATE\s+TRIGGER/i.test(sql) && /__nostro_probe/i.test(sql) ? Promise.reject(refusal) : undefined))
        const err = await store.migrate().catch((e: unknown) => e)
        expect(await tablesIn(database)).toEqual(['migrations'])
        return { err, refusal }
      }
      const denied = await refuseProbe(1142)
      expect((denied.err as Error).message).toMatch(/lacks the TRIGGER privilege on `nostro_test_[0-9a-f]+`.*GRANT TRIGGER ON .*Nothing was migrated\./)
      expect((denied.err as Error).cause).toBe(denied.refusal)
      const other = await refuseProbe(1044)
      expect(other.err).toBe(other.refusal)
    }, 60_000)

    describe('on one migrated database', () => {
      let store: MysqlStore
      let database: string

      beforeAll(async () => {
        ;({ store, database } = await freshStore())
      }, 120_000)

      it('retries a transaction that deadlocked, keeping only the attempt that committed, up to three times', async () => {
        const T = 'deadlock'
        const deadlock = (marker: { errno: number } | { code: string }) => Object.assign(new Error('Deadlock found when trying to get lock'), marker)
        let calls = 0
        const result = await store.transaction(async (tx) => {
          calls += 1
          await tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: ACCOUNT, detail: `attempt ${calls}` })
          if (calls === 1) throw deadlock({ errno: 1213 })
          if (calls === 2) throw deadlock({ code: 'ER_LOCK_DEADLOCK' })
          return calls
        })
        expect(result).toBe(3)
        expect((await store.listExceptions({ tenantId: T })).map((e) => e.detail)).toEqual(['attempt 3'])

        let tries = 0
        await expect(store.transaction(async () => {
          tries += 1
          throw deadlock({ errno: 1213 })
        })).rejects.toThrow(/Deadlock found/)
        expect(tries).toBe(4)

        let once = 0
        await expect(store.transaction(async () => {
          once += 1
          throw new Error('not a deadlock')
        })).rejects.toThrow('not a deadlock')
        expect(once).toBe(1)
      })

      it('destroys a connection whose rollback failed instead of returning it to the pool, and reports the first error', async () => {
        const T = 'rollback'
        await store.transaction((tx) => tx.addWatchedAccount({ tenantId: T, account: ACCOUNT, source: 'api', addedAt: AT }))
        const conn = await admin.getConnection()
        const query = conn.query.bind(conn)
        const release = conn.release.bind(conn)
        const destroy = conn.destroy.bind(conn)
        let failRollback: unknown
        let released = 0
        let destroyed = 0
        conn.query = ((...args: unknown[]) => {
          if (args[0] === 'ROLLBACK' && failRollback !== undefined) {
            const reason = failRollback
            failRollback = undefined
            return Promise.reject(reason)
          }
          return (query as (...a: unknown[]) => unknown)(...args)
        }) as typeof conn.query
        conn.release = () => {
          released += 1
        }
        conn.destroy = () => {
          destroyed += 1
        }
        const pool = { getConnection: async () => conn, query: admin.query.bind(admin), end: async () => undefined } as unknown as mysql.Pool
        const handle = new MysqlStore({ pool, database })
        try {
          expect(await handle.transaction(async () => 'fine')).toBe('fine')
          expect({ released, destroyed }).toEqual({ released: 1, destroyed: 0 })

          for (const reason of [new Error('connection lost'), 'socket closed']) {
            failRollback = reason
            await expect(handle.transaction(async () => {
              throw new Error('boom')
            })).rejects.toThrow('boom')
            await query('ROLLBACK')
          }
          expect({ released, destroyed }).toEqual({ released: 1, destroyed: 2 })

          // The watched account blocks the removal; the failed rollback is not what the caller sees.
          for (const reason of [new Error('connection lost'), 'socket closed']) {
            failRollback = reason
            await expect(handle.removeTenant({ tenantId: T, actor: 'ops', reason: 'offboard' })).rejects.toBeInstanceOf(TenantRemovalBlockedError)
            await query('ROLLBACK')
          }
          expect({ released, destroyed }).toEqual({ released: 1, destroyed: 4 })
          expect((await store.listWatchedAccounts(T)).map((w) => w.account)).toEqual([ACCOUNT])
        } finally {
          conn.query = query
          conn.release = release
          conn.destroy = destroy
          release()
        }
      })

      it('lists a tenant that only holds a cursor, with no activity dates', async () => {
        await store.transaction((tx) => tx.setCursor({ tenantId: 'quiet', network: 'testnet', source: 'horizon', account: ACCOUNT }, '7-1'))
        await store.transaction((tx) => tx.openException({ tenantId: 'busy', code: 'MEMO_MISSING', account: ACCOUNT, detail: 'x' }))
        const tenants = (await store.listTenants()).filter((t) => t.tenantId === 'busy' || t.tenantId === 'quiet')
        expect(tenants.map((t) => t.tenantId)).toEqual(['busy', 'quiet'])
        expect(tenants[0]).toMatchObject({ movements: 0, journalEntries: 0, openExceptions: 1 })
        expect(tenants[0]!.firstActivity).toBeInstanceOf(Date)
        expect(tenants[1]).toEqual({ tenantId: 'quiet', movements: 0, journalEntries: 0, openExceptions: 0, firstActivity: null, lastActivity: null })
      })
    })

    it('dumps and loads a tenant chart, transfer links, accrual mode, sync state, a period close, pruned history and fingerprinted invoices', async () => {
      const T = 'dump-admin'
      const { store: src } = await freshStore()
      const TX = 'e'.repeat(64)
      const TX2 = 'f'.repeat(64)
      const invoice = await src.transaction((tx) =>
        tx.insertExpectation({ tenantId: T, reference: 'INV-M', account: ACCOUNT, amount: usdc('10'), muxedId: 'issue', fingerprintSuffix: 'allocate' }),
      )
      expect(invoice.muxedId).not.toBeNull()
      expect(invoice.fingerprintSuffix).not.toBeNull()
      const paid = await src.transaction(async (tx) => {
        await tx.insertTenantChart({ tenantId: T, chart: { ...DEFAULT_CHART, rules: [] }, note: 'as shipped' })
        await tx.insertEntity({ tenantId: T, id: 'ops', name: 'Operations' })
        await tx.insertEntity({ tenantId: T, id: 'treasury', name: 'Treasury' })
        const { inserted: [out, into, received, outOps, intoTreasury] } = await tx.insertMovements([
          movement(T, { direction: 'debit', txHash: TX, counterparty: OTHER_ACCOUNT }),
          movement(T, { account: OTHER_ACCOUNT, txHash: TX, counterparty: ACCOUNT }),
          movement(T, { amount: invoice.amount, muxedId: invoice.muxedId }),
          movement(T, { direction: 'debit', txHash: TX2, counterparty: OTHER_ACCOUNT, entityId: 'ops' }),
          movement(T, { account: OTHER_ACCOUNT, txHash: TX2, counterparty: ACCOUNT, entityId: 'treasury' }),
        ])
        await tx.linkInternalTransfer({ tenantId: T, network: 'testnet', txHash: TX, movementIds: [out!.id, into!.id], sameEntity: true })
        await tx.linkInternalTransfer({ tenantId: T, network: 'testnet', txHash: TX2, movementIds: [outOps!.id, intoTreasury!.id], sameEntity: false })
        // A hand-made allocation carries no engine decision.
        await tx.allocate({ tenantId: T, movementId: received!.id, expectationId: invoice.id, amount: invoice.amount, strategy: 'manual' })
        await tx.setDisposition(T, received!.id, 'allocated')
        await tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: ACCOUNT, detail: 'no amount on this one' })
        await tx.setWebhookRetryState(T, 'billing', { tenantId: T, consumer: 'billing', consecutiveFailures: 1, nextAttemptAt: AT })
        await tx.recordSyncState({
          tenantId: T, network: 'testnet', source: 'horizon', account: ACCOUNT, cursor: '123-1', lastAttemptAt: AT,
          lastSuccessAt: null, caughtUp: false, lastError: 'horizon 503', lastErrorAt: AT,
        })
        return received!
      })
      expect((await postJournal({ store: src, tenantId: T })).errors).toEqual([])
      await src.transaction((tx) => tx.closeJournalPeriod(T, new Date('2026-09-30T23:59:59Z'), 'Q3', null, { openExceptions: 1 }))
      const pruned = await src.transaction((tx) => tx.pruneEventsBefore(T, new Date(Date.now() + 60_000)))
      expect(pruned.deleted).toBeGreaterThan(0)
      await src.transaction(async (tx) => {
        await tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: ACCOUNT, detail: 'after the prune' })
        await tx.accrualSetMode(T, true)
      })

      const first = await collect(dumpTenant({ store: src, tenantId: T }))
      const kinds = new Set(first.map((line) => (JSON.parse(line) as { kind: string }).kind))
      for (const kind of ['tenant_chart', 'internal_transfer_link', 'accrual_mode', 'event_prune_state', 'webhook_retry_state', 'allocation', 'sync_state', 'journal_period']) {
        expect(kinds.has(kind), kind).toBe(true)
      }

      const { store: dst } = await freshStore()
      await loadTenant({ store: dst, source: first })
      expect(comparable(await collect(dumpTenant({ store: dst, tenantId: T })))).toEqual(comparable(first))

      expect(await dst.accrualGetMode(T)).toBe(true)
      expect(await dst.listTenantCharts(T)).toEqual(await src.listTenantCharts(T))
      const links = await dst.listInternalTransferLinks({ tenantId: T })
      expect(links.map((l) => [l.txHash, l.sameEntity, l.movementIds])).toEqual(
        (await src.listInternalTransferLinks({ tenantId: T })).map((l) => [l.txHash, l.sameEntity, l.movementIds]),
      )
      expect(links.map((l) => l.sameEntity).sort()).toEqual([false, true])
      const loaded = await dst.getExpectation(T, invoice.id)
      expect(loaded).toMatchObject({ muxedId: invoice.muxedId, fingerprintSuffix: invoice.fingerprintSuffix, status: 'settled' })
      expect(loaded!.amount.toString()).toBe(invoice.amount.toString())
      const [allocation] = await dst.listAllocations({ tenantId: T, expectationId: invoice.id })
      expect(allocation).toMatchObject({ strategy: 'manual', decision: null })
      expect(await dst.getMovement(T, paid.id)).toMatchObject({ muxedId: invoice.muxedId, disposition: 'allocated' })
      expect((await dst.listExceptions({ tenantId: T })).map((e) => [e.detail, e.amount])).toEqual([
        ['no amount on this one', null],
        ['after the prune', null],
      ])
      expect(await dst.getWebhookRetryState(T, 'billing')).toEqual({ tenantId: T, consumer: 'billing', consecutiveFailures: 1, nextAttemptAt: AT })
      expect(await dst.listSyncState(T)).toEqual(await src.listSyncState(T))
      expect((await dst.listSyncState(T))[0]).toMatchObject({ caughtUp: false, lastError: 'horizon 503' })
      // The current close travels; its blocker counts belong to the history, which stays behind.
      expect(await dst.getJournalPeriod(T)).toEqual(await src.getJournalPeriod(T))
      expect(await dst.listJournalPeriodHistory(T)).toMatchObject([{ action: 'close', note: 'Q3', blockerCounts: {} }])
      expect(await src.listJournalPeriodHistory(T)).toMatchObject([{ action: 'close', note: 'Q3', blockerCounts: { openExceptions: 1 } }])
      // Only what was left after the prune travels; a reader from the start sees it without a gap error.
      expect((await dst.listEvents({ tenantId: T, afterSeq: 0 })).map((e) => e.type)).toEqual(['exception.opened'])
    }, 90_000)
  })
}
