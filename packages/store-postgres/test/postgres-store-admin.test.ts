/**
 * PostgresStore administration paths the shared conformance suite does not
 * reach: constructor checks, schema version handling, a custom row-level
 * security setting, writers outside the store, tenant listing, and dump/load
 * of charts, transfer links, accrual mode and pruned history.
 *
 * Set NOSTRO_TEST_DATABASE_URL to a database the tests may create schemas and
 * roles in; every store here lives in its own fresh schema, dropped afterwards.
 */
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NewMovement } from '@nostro-labs/nostro'
import {
  DEFAULT_CHART,
  Money,
  NATIVE,
  SchemaChecksumError,
  SchemaVersionError,
  asset,
  dumpTenant,
  loadTenant,
  postJournal,
} from '@nostro-labs/nostro'
import { PostgresStore } from '../src/index.js'
import type { PostgresRlsOptions } from '../src/index.js'
import { MIGRATIONS, quoteSchema } from '../src/schema.js'

const url = process.env.NOSTRO_TEST_DATABASE_URL
if (url === undefined && process.env.CI !== undefined) {
  throw new Error('NOSTRO_TEST_DATABASE_URL must be set in CI; the Postgres store would go untested.')
}

const pool = url === undefined ? undefined : new pg.Pool({ connectionString: url, max: 10 })
const schemas: string[] = []
const appRole = `nostro_rls_${randomUUID().replaceAll('-', '')}`
const quotedRole = `"${appRole}"`

const newSchema = () => {
  const schema = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
  schemas.push(schema)
  return schema
}

async function freshStore(options: { rls?: PostgresRlsOptions } = {}): Promise<{ store: PostgresStore; schema: string }> {
  const schema = newSchema()
  const store = new PostgresStore({ pool: pool!, schema, ...(options.rls === undefined ? {} : { rls: options.rls }) })
  await store.migrate()
  if (options.rls?.enabled === true) {
    await pool!.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${quotedRole}`)
    await pool!.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO ${quotedRole}`)
    await pool!.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "${schema}" TO ${quotedRole}`)
  }
  return { store, schema }
}

if (pool !== undefined) {
  beforeAll(async () => {
    await pool!.query(`CREATE ROLE ${quotedRole} NOLOGIN NOBYPASSRLS`)
  })
}

afterAll(async () => {
  if (pool === undefined) return
  await pool.query(`DROP OWNED BY ${quotedRole} CASCADE`).catch(() => undefined)
  await pool.query(`DROP ROLE IF EXISTS ${quotedRole}`).catch(() => undefined)
  for (const schema of new Set(schemas)) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
  await pool.end()
})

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

/** Wait until a backend is blocked on a lock while running a statement against `schema`. */
async function waitForLockWait(schema: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const { rows } = await pool!.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND position($1 in query) > 0`,
      [schema],
    )
    if (rows[0]!.n > 0) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`no statement on ${schema} ever waited for a lock`)
}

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

if (pool === undefined) {
  describe.skip('PostgresStore administration (set NOSTRO_TEST_DATABASE_URL to run)', () => {
    it('administration', () => {})
  })
} else {
  describe('PostgresStore administration', () => {
    it('refuses a tenant setting or app role it could not quote, and ignores both while RLS is off', () => {
      expect(() => new PostgresStore({ pool: pool!, schema: 'unused', rls: { enabled: true, tenantSetting: 'App-Tenant' } })).toThrow(
        /Invalid tenant setting "App-Tenant"/,
      )
      expect(() => new PostgresStore({ pool: pool!, schema: 'unused', rls: { enabled: true, tenantSetting: "x'); DROP TABLE y; --" } })).toThrow(
        /Invalid tenant setting/,
      )
      expect(() => new PostgresStore({ pool: pool!, schema: 'unused', rls: { enabled: true, appRole: '   ' } })).toThrow(
        /appRole must be a non-empty PostgreSQL role name/,
      )
      expect(() => new PostgresStore({ pool: pool!, schema: 'unused', rls: { enabled: false, tenantSetting: 'App-Tenant', appRole: '' } })).not.toThrow()
    })

    it('reports version 0 for a schema never migrated, and checks again on every transaction until it is current', async () => {
      const schema = newSchema()
      const handle = new PostgresStore({ pool: pool!, schema })
      expect(await handle.schemaVersion()).toEqual({ current: 0, latest: MIGRATIONS.length })
      // Behind is allowed (another process may be migrating); it is not remembered as checked.
      expect(await handle.transaction(async () => 'ran')).toBe('ran')

      const s = quoteSchema(schema)
      await pool!.query(`CREATE SCHEMA ${s}`)
      await pool!.query(`CREATE TABLE ${s}.migrations (version integer PRIMARY KEY, checksum text, applied_at timestamptz NOT NULL DEFAULT now())`)
      await pool!.query(`INSERT INTO ${s}.migrations (version, checksum) VALUES ($1, 'from-the-future')`, [MIGRATIONS.length + 1])
      expect(await handle.schemaVersion()).toEqual({ current: MIGRATIONS.length + 1, latest: MIGRATIONS.length })
      await expect(handle.transaction(async () => 'ran')).rejects.toBeInstanceOf(SchemaVersionError)
    })

    it('refuses to migrate past a journal row for a migration it never shipped', async () => {
      const { store, schema } = await freshStore()
      await pool!.query(`INSERT INTO ${quoteSchema(schema)}.migrations (version, checksum) VALUES (0, 'abc')`)
      const err = await store.migrate().catch((e: unknown) => e)
      expect(err).toBeInstanceOf(SchemaChecksumError)
      expect(err).toMatchObject({ migration: 0, expected: 'unknown', actual: 'abc' })
      expect((await store.schemaVersion()).current).toBe(MIGRATIONS.length)
    })

    it('keys every row-level security policy to a custom tenant setting', async () => {
      const setting = 'app.tenant_id'
      const { store, schema } = await freshStore({ rls: { enabled: true, appRole, tenantSetting: setting } })
      const s = quoteSchema(schema)
      await store.transaction('t', (tx) => tx.openException({ tenantId: 't', code: 'MEMO_MISSING', account: ACCOUNT, detail: 'mine' }))
      await store.transaction('u', (tx) => tx.openException({ tenantId: 'u', code: 'MEMO_MISSING', account: ACCOUNT, detail: 'theirs' }))
      expect((await store.listExceptions({ tenantId: 't' })).map((e) => e.detail)).toEqual(['mine'])
      expect((await store.listExceptions({ tenantId: 'u' })).map((e) => e.detail)).toEqual(['theirs'])

      const { rows: policies } = await pool!.query<{ tablename: string; qual: string }>(
        `SELECT tablename, qual FROM pg_policies WHERE schemaname = $1 AND policyname = tablename || '_tenant'`,
        [schema],
      )
      expect(policies.length).toBeGreaterThan(10)
      expect(policies.filter((p) => !p.qual.includes(setting)).map((p) => p.tablename)).toEqual([])

      const app = await pool!.connect()
      try {
        await app.query('BEGIN')
        await app.query(`SET LOCAL ROLE ${quotedRole}`)
        // The default setting no longer opens anything...
        await app.query(`SELECT set_config('nostro.tenant', 't', true)`)
        expect((await app.query(`SELECT detail FROM ${s}.exceptions`)).rows).toEqual([])
        // ...the custom one does, for its tenant only.
        await app.query(`SELECT set_config($1, 't', true)`, [setting])
        expect((await app.query<{ detail: string }>(`SELECT detail FROM ${s}.exceptions`)).rows.map((r) => r.detail)).toEqual(['mine'])
      } finally {
        await app.query('ROLLBACK')
        app.release()
      }

      // Migrating again leaves the policies on the custom setting.
      await store.migrate()
      const { rows: after } = await pool!.query<{ qual: string }>(
        `SELECT qual FROM pg_policies WHERE schemaname = $1 AND tablename = 'exceptions' AND policyname = 'exceptions_tenant'`,
        [schema],
      )
      expect(after[0]!.qual).toContain(setting)
    })

    it('reports a failed key statement under RLS as itself, and changes nothing', async () => {
      const { store, schema } = await freshStore({ rls: { enabled: true, appRole } })
      const s = quoteSchema(schema)
      await store.transaction((tx) =>
        tx.insertApiKey({ id: 'k', tenantId: 't', label: 'ops', digest: 'a'.repeat(64), scopes: ['read'], createdAt: AT }),
      )
      await pool!.query(`
        CREATE FUNCTION ${s}.refuse_key_update() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'api keys are frozen'; END $$;
        CREATE TRIGGER refuse_key_update BEFORE UPDATE ON ${s}.api_keys FOR EACH ROW EXECUTE FUNCTION ${s}.refuse_key_update();
      `)
      // The refusal aborts the transaction, so restoring the app role fails too; that failure is not the one reported.
      await expect(store.transaction((tx) => tx.revokeApiKey('k', AT))).rejects.toThrow(/api keys are frozen/)
      await pool!.query(`DROP TRIGGER refuse_key_update ON ${s}.api_keys; DROP FUNCTION ${s}.refuse_key_update()`)
      expect((await store.findApiKeyByDigest('a'.repeat(64)))?.revokedAt).toBeNull()
      const revoked = await store.transaction((tx) => tx.revokeApiKey('k', AT))
      expect(revoked.revokedAt).toEqual(AT)
    })

    it('lists a tenant that only holds a cursor, with no activity dates', async () => {
      const { store } = await freshStore()
      await store.transaction((tx) => tx.setCursor({ tenantId: 'quiet', network: 'testnet', source: 'horizon', account: ACCOUNT }, '7-1'))
      await store.transaction((tx) => tx.openException({ tenantId: 'busy', code: 'MEMO_MISSING', account: ACCOUNT, detail: 'x' }))
      const tenants = await store.listTenants()
      expect(tenants.map((t) => t.tenantId)).toEqual(['busy', 'quiet'])
      expect(tenants[0]).toMatchObject({ movements: 0, journalEntries: 0, openExceptions: 1 })
      expect(tenants[0]!.firstActivity).toBeInstanceOf(Date)
      expect(tenants[1]).toEqual({ tenantId: 'quiet', movements: 0, journalEntries: 0, openExceptions: 0, firstActivity: null, lastActivity: null })
    })

    it('reports a reference an outside writer had not yet committed, and stays usable', async () => {
      const { store, schema } = await freshStore()
      const s = quoteSchema(schema)
      const outsideInsert = async (reference: string) => {
        const outside = await pool!.connect()
        await outside.query('BEGIN')
        await outside.query(
          `INSERT INTO ${s}.expectations (id, tenant_id, reference, account, direction, asset, decimals, amount, payers, status, metadata, created_at, updated_at)
           VALUES ($1, 't', $2, $3, 'credit', 'native', 7, 10000000, '{}', 'open', '{}', now(), now())`,
          [`outside-${reference}`, reference, ACCOUNT],
        )
        return outside
      }
      const race = async (references: readonly string[]) => {
        const outside = await outsideInsert(references[0]!)
        try {
          const attempt = store.transaction(async (tx) => {
            // The pre-check cannot see the uncommitted row; the unique index makes the insert wait, then refuses it.
            const err = await tx
              .insertExpectations(references.map((reference) => ({ tenantId: 't', reference, account: ACCOUNT, amount: Money.parse('1', NATIVE) })))
              .catch((e: unknown) => e)
            await tx.setCursor({ tenantId: 't', network: 'n', source: 's', account: references.join('+') }, 'still-usable')
            return err
          })
          await waitForLockWait(schema)
          await outside.query('COMMIT')
          return await attempt
        } finally {
          outside.release()
        }
      }

      expect(await race(['INV-1'])).toMatchObject({
        name: 'ConstraintError', constraint: 'expectation_reference_unique', message: expect.stringContaining('reference "INV-1" already exists'),
      })
      expect(await race(['INV-2', 'INV-3'])).toMatchObject({
        name: 'ConstraintError', constraint: 'expectation_reference_unique', message: expect.stringContaining('a reference in this batch already exists'),
      })
      // Only the outside writer's rows exist: the refused batch left nothing behind, INV-3 included.
      expect((await store.listExpectations({ tenantId: 't' })).map((e) => e.id)).toEqual(['outside-INV-1', 'outside-INV-2'])
      expect(await store.getCursor({ tenantId: 't', network: 'n', source: 's', account: 'INV-1' })).toBe('still-usable')
      expect(await store.getCursor({ tenantId: 't', network: 'n', source: 's', account: 'INV-2+INV-3' })).toBe('still-usable')
    })

    it('dumps and loads a tenant chart, a transfer link, accrual mode, pruned history and fingerprinted invoices', async () => {
      const T = 'dump-admin'
      const { store: src } = await freshStore()
      const TX = 'e'.repeat(64)
      const invoice = await src.transaction((tx) =>
        tx.insertExpectation({ tenantId: T, reference: 'INV-M', account: ACCOUNT, amount: usdc('10'), muxedId: 'issue', fingerprintSuffix: 'allocate' }),
      )
      expect(invoice.muxedId).not.toBeNull()
      expect(invoice.fingerprintSuffix).not.toBeNull()
      const paid = await src.transaction(async (tx) => {
        await tx.insertTenantChart({ tenantId: T, chart: { ...DEFAULT_CHART, rules: [] }, note: 'as shipped' })
        const { inserted: [out, into, received] } = await tx.insertMovements([
          movement(T, { direction: 'debit', txHash: TX, counterparty: OTHER_ACCOUNT }),
          movement(T, { account: OTHER_ACCOUNT, txHash: TX, counterparty: ACCOUNT }),
          movement(T, { amount: invoice.amount, muxedId: invoice.muxedId }),
        ])
        await tx.linkInternalTransfer({ tenantId: T, network: 'testnet', txHash: TX, movementIds: [out!.id, into!.id], sameEntity: true })
        // A hand-made allocation carries no engine decision.
        await tx.allocate({ tenantId: T, movementId: received!.id, expectationId: invoice.id, amount: invoice.amount, strategy: 'manual' })
        await tx.setDisposition(T, received!.id, 'allocated')
        await tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: ACCOUNT, detail: 'no amount on this one' })
        await tx.setWebhookRetryState(T, 'billing', { tenantId: T, consumer: 'billing', consecutiveFailures: 1, nextAttemptAt: AT })
        return received!
      })
      expect((await postJournal({ store: src, tenantId: T })).errors).toEqual([])
      const pruned = await src.transaction((tx) => tx.pruneEventsBefore(T, new Date(Date.now() + 60_000)))
      expect(pruned.deleted).toBeGreaterThan(0)
      await src.transaction(async (tx) => {
        await tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: ACCOUNT, detail: 'after the prune' })
        await tx.accrualSetMode(T, true)
      })

      const first = await collect(dumpTenant({ store: src, tenantId: T }))
      const kinds = new Set(first.map((line) => (JSON.parse(line) as { kind: string }).kind))
      for (const kind of ['tenant_chart', 'internal_transfer_link', 'accrual_mode', 'event_prune_state', 'webhook_retry_state', 'allocation']) {
        expect(kinds.has(kind), kind).toBe(true)
      }

      const { store: dst } = await freshStore()
      await loadTenant({ store: dst, source: first })
      expect(comparable(await collect(dumpTenant({ store: dst, tenantId: T })))).toEqual(comparable(first))

      expect(await dst.accrualGetMode(T)).toBe(true)
      expect(await dst.listTenantCharts(T)).toEqual(await src.listTenantCharts(T))
      expect((await dst.listInternalTransferLinks({ tenantId: T })).map((l) => l.movementIds)).toEqual(
        (await src.listInternalTransferLinks({ tenantId: T })).map((l) => l.movementIds),
      )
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
      expect(await dst.getWebhookRetryState(T, 'billing')).toMatchObject({ consecutiveFailures: 1, nextAttemptAt: AT })
      // Only what was left after the prune travels; a reader from the start sees it without a gap error.
      expect((await dst.listEvents({ tenantId: T, afterSeq: 0 })).map((e) => e.type)).toEqual(['exception.opened'])
    })
  })
}
