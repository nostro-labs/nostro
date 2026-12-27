/**
 * Query filters, orderings and write refusals of MysqlStore that the shared
 * conformance suite does not reach: claimable balances, confirmations, the API
 * write audit, discovery rules, wallet limits, tokens, origins and paging.
 *
 * Set NOSTRO_TEST_MYSQL_DATABASE_URL to a server the tests may create databases
 * on; every store here lives in its own fresh database, dropped afterwards.
 */
import { randomUUID } from 'node:crypto'
import mysql from 'mysql2/promise'
import type { RowDataPacket } from 'mysql2'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NewMovement, StoreTx } from '@nostro-labs/nostro'
import {
  ConstraintError,
  DEFAULT_CHART,
  EventHistoryPrunedError,
  Money,
  NATIVE,
  NotFoundError,
  TransactionClosedError,
  ValidationError,
  asset,
  contractAsset,
  eventCursorKey,
} from '@nostro-labs/nostro'
import { MysqlStore } from '../src/index.js'

const url = process.env.NOSTRO_TEST_MYSQL_DATABASE_URL
if (url === undefined && process.env.CI !== undefined) {
  throw new Error('NOSTRO_TEST_MYSQL_DATABASE_URL must be set in CI; the MySQL store would go untested.')
}

const admin = url === undefined ? undefined : mysql.createPool(url)
const databases: string[] = []
const stores: MysqlStore[] = []

const quote = (name: string) => `\`${name}\``

async function freshStore(): Promise<{ store: MysqlStore; database: string }> {
  const database = `nostro_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`
  databases.push(database)
  await admin!.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
  const store = new MysqlStore({ connectionString: url!, database })
  stores.push(store)
  await store.migrate()
  return { store, database }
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
const SPONSOR = `G${'D'.repeat(55)}`
const CIRCLE = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', CIRCLE)
const usdc = (v: string) => Money.parse(v, USDC)
const xlm = (v: string) => Money.parse(v, NATIVE)
const CONTRACT = `C${'A'.repeat(55)}`
const SAC = `C${'B'.repeat(55)}`
const AT = new Date('2026-10-01T12:00:00Z')
const at = (iso: string) => new Date(iso)

let counter = 0
function movement(tenantId: string, over: Partial<NewMovement> = {}): NewMovement {
  counter += 1
  return {
    tenantId,
    network: 'testnet',
    source: 'horizon',
    externalId: `q-${counter}`,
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

if (admin === undefined) {
  describe.skip('MysqlStore queries (set NOSTRO_TEST_MYSQL_DATABASE_URL to run)', () => {
    it('queries', () => {})
  })
} else {
  describe('MysqlStore queries', () => {
    let store: MysqlStore
    let database: string
    const record = async (...batch: NewMovement[]) =>
      (await store.transaction((tx) => tx.insertMovements(batch))).inserted

    beforeAll(async () => {
      ;({ store, database } = await freshStore())
    }, 120_000)

    it('filters movements by direction and exact, minimum and maximum amount', async () => {
      const T = 'q-movements'
      const [small, debit, large, native] = await record(
        movement(T, { amount: usdc('5'), ledger: 10 }),
        movement(T, { direction: 'debit', amount: usdc('7'), ledger: 30 }),
        movement(T, { amount: usdc('12'), ledger: 20 }),
        movement(T, { amount: xlm('7'), ledger: 40 }),
      )
      expect(ids(await store.listMovements({ tenantId: T, direction: 'debit' }))).toEqual([debit!.id])
      expect(ids(await store.listMovements({ tenantId: T, direction: 'credit' }))).toEqual([small!.id, large!.id, native!.id])
      // An amount names its asset too: 7 XLM is not 7 USDC.
      expect(ids(await store.listMovements({ tenantId: T, amount: usdc('7') }))).toEqual([debit!.id])
      expect(ids(await store.listMovements({ tenantId: T, minAmount: usdc('6') }))).toEqual([debit!.id, large!.id])
      expect(ids(await store.listMovements({ tenantId: T, maxAmount: usdc('7') }))).toEqual([small!.id, debit!.id])
      expect(ids(await store.listMovements({ tenantId: T, minAmount: usdc('6'), maxAmount: usdc('10') }))).toEqual([debit!.id])
      expect(await store.listMovements({ tenantId: T, amount: usdc('7.0000001') })).toEqual([])
      expect(await store.listMovements({ tenantId: T, ids: [] })).toEqual([])
      expect(ids(await store.listMovements({ tenantId: T, ids: [large!.id, small!.id] }))).toEqual([small!.id, large!.id])
    })

    it('lists movements newest ledger first, and pages backwards from a seq', async () => {
      const T = 'q-order'
      const [a, b, c, d] = await record(
        movement(T, { ledger: 10 }),
        movement(T, { ledger: 30 }),
        movement(T, { ledger: 20 }),
        movement(T, { ledger: 40 }),
      )
      expect(ids(await store.listMovements({ tenantId: T, order: 'newest' }))).toEqual([d!.id, b!.id, c!.id, a!.id])
      expect(ids(await store.listMovements({ tenantId: T, order: 'desc', afterSeq: c!.seq }))).toEqual([b!.id, a!.id])
      expect(ids(await store.listMovements({ tenantId: T, order: 'desc', limit: 2 }))).toEqual([d!.id, c!.id])
    })

    it('writes a batch of 1,001 movements in more than one statement and returns every one in order', async () => {
      const T = 'q-big-batch'
      const batch = Array.from({ length: 1_001 }, (_, i) => movement(T, { externalId: `big-${i}`, ledger: 5_000 + i }))
      const inserted = await record(...batch)
      expect(inserted.map((m) => m.externalId)).toEqual(batch.map((m) => m.externalId))
      const stored = await store.listMovements({ tenantId: T, afterSeq: inserted[999]!.seq })
      expect(stored.map((m) => m.externalId)).toEqual(['big-1000'])
      expect(await store.listEvents({ tenantId: T, afterSeq: (await store.getLatestEventSeq(T)) - 1 })).toHaveLength(1)
    }, 60_000)

    it('filters expectations by due date, overdue, reference prefix and amount, and pages backwards', async () => {
      const T = 'q-expectations'
      const [first, second, bill, cancelled] = await store.transaction((tx) =>
        tx.insertExpectations([
          { tenantId: T, reference: 'INV-A1', account: ACCOUNT, amount: usdc('10'), dueAt: at('2026-10-01T00:00:00Z') },
          { tenantId: T, reference: 'INV-A2', account: ACCOUNT, amount: usdc('20'), dueAt: at('2026-10-10T00:00:00Z') },
          { tenantId: T, reference: 'BILL-1', account: ACCOUNT, amount: usdc('30') },
          { tenantId: T, reference: 'INV-A3', account: ACCOUNT, amount: usdc('40'), dueAt: at('2026-10-05T00:00:00Z') },
        ]),
      )
      await store.transaction((tx) => tx.cancelExpectation(T, cancelled!.id, 'sent in error'))

      expect(ids(await store.listExpectations({ tenantId: T, dueFrom: at('2026-10-05T00:00:00Z') }))).toEqual([second!.id, cancelled!.id])
      expect(ids(await store.listExpectations({ tenantId: T, dueTo: at('2026-10-05T00:00:00Z') }))).toEqual([first!.id])
      // Overdue means still owed: the cancelled invoice is past due but no longer counts.
      expect(ids(await store.listExpectations({ tenantId: T, overdueBefore: at('2026-10-20T00:00:00Z') }))).toEqual([first!.id, second!.id])
      expect(ids(await store.listExpectations({ tenantId: T, referencePrefix: 'INV-' }))).toEqual([first!.id, second!.id, cancelled!.id])
      expect(await store.listExpectations({ tenantId: T, referencePrefix: 'inv-' })).toEqual([])
      expect(ids(await store.listExpectations({ tenantId: T, minAmount: usdc('15'), maxAmount: usdc('30') }))).toEqual([second!.id, bill!.id])
      expect(ids(await store.listExpectations({ tenantId: T, order: 'desc', afterSeq: cancelled!.seq }))).toEqual([bill!.id, second!.id, first!.id])
      expect(ids(await store.listExpectations({ tenantId: T, order: 'desc', limit: 1 }))).toEqual([cancelled!.id])
    })

    it('stores an expectation whose reference normalizes to nothing, and never finds it by an empty key', async () => {
      const T = 'q-empty-reference'
      const blank = await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: '---', account: ACCOUNT, amount: usdc('3') }))
      expect((await store.getExpectationByReference(T, '---'))?.id).toBe(blank.id)
      expect(await store.getExpectationsByNormalizedReference(T, '')).toEqual([])
      expect(await store.transaction((tx) => tx.getExpectationsByNormalizedReference(T, ''))).toEqual([])
    })

    it('filters exceptions by expectation ids and pages them backwards; pages decisions after a seq', async () => {
      const T = 'q-exceptions'
      const invoice = await store.transaction((tx) =>
        tx.insertExpectation({ tenantId: T, reference: 'INV-X', account: ACCOUNT, amount: usdc('10') }),
      )
      const open = (expectationId: string | null, detail: string) => (tx: StoreTx) =>
        tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: ACCOUNT, expectationId, detail })
      const x1 = await store.transaction(open(null, 'one'))
      const x2 = await store.transaction(open(invoice.id, 'two'))
      const x3 = await store.transaction(open(null, 'three'))
      expect(ids(await store.listExceptions({ tenantId: T, expectationIds: [invoice.id] }))).toEqual([x2.id])
      expect(await store.listExceptions({ tenantId: T, expectationIds: [] })).toEqual([])
      expect(ids(await store.listExceptions({ tenantId: T, order: 'desc', afterSeq: x3.seq }))).toEqual([x2.id, x1.id])
      expect(ids(await store.listExceptions({ tenantId: T, order: 'desc', limit: 1 }))).toEqual([x3.id])

      const [m1, m2] = await record(movement(T), movement(T))
      const decide = (movementId: string) => (tx: StoreTx) =>
        tx.recordDecision({
          tenantId: T,
          movementId,
          decidedAt: AT,
          snapshot: { engineVersion: 'test', decidedAt: AT.toISOString(), options: {}, inputs: {}, evidence: null, result: { outcome: 'ignore', reason: 'test' } } as never,
        })
      const d1 = await store.transaction(decide(m1!.id))
      const d2 = await store.transaction(decide(m2!.id))
      expect((await store.listDecisions({ tenantId: T, afterSeq: d1.seq })).map((d) => d.movementId)).toEqual([m2!.id])
      expect(await store.listDecisions({ tenantId: T, afterSeq: d2.seq })).toEqual([])
    })

    it('filters journal entries by line account and reversal, pages them backwards, and filters events by subject', async () => {
      const T = 'q-journal'
      const [m1, m2] = await record(movement(T), movement(T, { amount: usdc('4') }))
      const post = (m: { id: string; amount: Money }, unapplied: string) => (tx: StoreTx) =>
        tx.postJournalEntry({
          tenantId: T,
          movementId: m.id,
          postingNo: 1,
          kind: 'initial',
          description: `received ${m.amount.toString()}`,
          lines: [
            { account: 'cash', role: 'cash', side: 'debit', amount: m.amount },
            { account: unapplied, role: 'unapplied', side: 'credit', amount: m.amount },
          ],
        })
      const e1 = await store.transaction(post(m1!, 'unapplied-a'))
      const e2 = await store.transaction(post(m2!, 'unapplied-b'))
      expect(ids(await store.listJournalEntries({ tenantId: T, account: 'unapplied-b' }))).toEqual([e2.id])
      expect(ids(await store.listJournalEntries({ tenantId: T, account: 'cash' }))).toEqual([e1.id, e2.id])
      expect(await store.listJournalEntries({ tenantId: T, account: 'nowhere' })).toEqual([])
      // Nothing reverses an initial posting.
      expect(await store.listJournalEntries({ tenantId: T, reversesEntryId: e1.id })).toEqual([])
      expect(ids(await store.listJournalEntries({ tenantId: T, order: 'desc', afterSeq: e2.seq }))).toEqual([e1.id])
      expect(ids(await store.listJournalEntries({ tenantId: T, order: 'desc' }))).toEqual([e2.id, e1.id])

      const forM1 = await store.listEvents({ tenantId: T, subjectId: m1!.id })
      expect(forM1.map((e) => e.type)).toEqual(['movement.recorded'])
      expect((await store.listEvents({ tenantId: T, subjectId: e2.id })).map((e) => e.type)).toEqual(['journal.posted'])
    })

    it('keeps the dimensions a journal line was given, and copies none onto a line without them', async () => {
      const T = 'q-dimensions'
      const entry = await store.transaction((tx) =>
        tx.postJournalEntry({
          tenantId: T,
          kind: 'manual',
          description: 'reclass',
          lines: [
            { account: 'fees', role: 'other', side: 'debit', amount: usdc('2'), dimensions: { project: 'apollo', region: 'eu' } },
            { account: 'suspense', role: 'other', side: 'credit', amount: usdc('2') },
          ],
        }),
      )
      expect(entry.lines.map((l) => [l.account, l.dimensions])).toEqual([
        ['fees', { project: 'apollo', region: 'eu' }],
        ['suspense', null],
      ])
      const [stored] = await store.listJournalEntries({ tenantId: T })
      expect(stored!.lines[0]!.dimensions).toEqual({ project: 'apollo', region: 'eu' })
    })

    it('prunes nothing before the oldest event, refuses an invalid date, and refuses to page into a pruned prefix', async () => {
      const T = 'q-prune'
      const open = (detail: string) => (tx: StoreTx) =>
        tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: ACCOUNT, detail })
      await store.transaction(open('first'))
      await store.transaction(open('second'))
      const latest = await store.getLatestEventSeq(T)
      expect(await store.getLatestEventSeq('q-prune-nobody')).toBe(0)

      await expect(store.transaction((tx) => tx.pruneEventsBefore(T, new Date(Number.NaN)))).rejects.toThrow(/olderThan must be a valid date/)
      expect(await store.transaction((tx) => tx.pruneEventsBefore(T, at('2000-01-01T00:00:00Z')))).toEqual({ deleted: 0, prunedThrough: 0 })
      expect(await store.listEvents({ tenantId: T })).toHaveLength(2)

      // No consumer holds a position, so every event older than the cut-off goes.
      const pruned = await store.transaction((tx) => tx.pruneEventsBefore(T, new Date(Date.now() + 60_000)))
      expect(pruned).toEqual({ deleted: 2, prunedThrough: latest })
      expect(await store.getEventsPrunedThrough(T)).toBe(latest)
      expect(await store.listEvents({ tenantId: T, afterSeq: latest })).toEqual([])
      await expect(store.listEvents({ tenantId: T, afterSeq: 0 })).rejects.toBeInstanceOf(EventHistoryPrunedError)
    })

    it('stores waiting claimable balances, refreshes them, keeps settled ones, and filters them', async () => {
      const T = 'q-claimable'
      const first = await store.transaction((tx) =>
        tx.upsertClaimableBalance(
          {
            tenantId: T, network: 'testnet', account: ACCOUNT, balanceId: 'bal-1', asset: USDC, amount: usdc('5'),
            creator: PAYER, memo: { type: 'id', value: 42n }, txHash: 'a'.repeat(64), ledger: 100,
            claimableFrom: AT, conditions: { not: { abs_before: '2026-12-01T00:00:00Z' } },
          },
          { announce: true },
        ),
      )
      expect(first.announced).toBe(true)
      expect(first.record).toMatchObject({
        status: 'waiting', creator: PAYER, memo: { type: 'id', value: 42n }, ledger: 100, claimableFrom: AT,
        conditions: { not: { abs_before: '2026-12-01T00:00:00Z' } },
      })
      expect(first.record.amount.toString()).toBe('5.0000000')

      // Already claimed when first seen: stored, but nothing to announce.
      const claimed = await store.transaction((tx) =>
        tx.upsertClaimableBalance(
          { tenantId: T, network: 'testnet', account: OTHER_ACCOUNT, balanceId: 'bal-2', asset: NATIVE, amount: xlm('3'), status: 'claimed' },
          { announce: true },
        ),
      )
      expect(claimed.announced).toBe(false)
      expect(claimed.record).toMatchObject({ status: 'claimed', creator: null, memo: null, txHash: null, ledger: null, conditions: null })

      // A refresh of a waiting balance updates it in place and is not announced again.
      const refreshed = await store.transaction((tx) =>
        tx.upsertClaimableBalance(
          {
            tenantId: T, network: 'testnet', account: ACCOUNT, balanceId: 'bal-1', asset: USDC, amount: usdc('6'),
            ledger: null, conditions: { unconditional: true },
          },
          { announce: true },
        ),
      )
      expect(refreshed.announced).toBe(false)
      expect(refreshed.record).toMatchObject({ id: first.record.id, creator: PAYER, txHash: 'a'.repeat(64), ledger: 100, conditions: { unconditional: true } })
      expect(refreshed.record.amount.toString()).toBe('6.0000000')

      // A balance that left waiting is not reopened or changed.
      const again = await store.transaction((tx) =>
        tx.upsertClaimableBalance({ tenantId: T, network: 'testnet', account: OTHER_ACCOUNT, balanceId: 'bal-2', asset: NATIVE, amount: xlm('9') }),
      )
      expect(again).toEqual({ record: claimed.record, announced: false })

      const balanceIds = async (q: Omit<Parameters<MysqlStore['listClaimableBalances']>[0], 'tenantId'>) =>
        (await store.listClaimableBalances({ tenantId: T, ...q })).map((b) => b.balanceId)
      expect(await balanceIds({ network: 'testnet' })).toEqual(['bal-1', 'bal-2'])
      expect(await balanceIds({ network: 'pubnet' })).toEqual([])
      expect(await balanceIds({ account: OTHER_ACCOUNT })).toEqual(['bal-2'])
      expect(await balanceIds({ asset: USDC })).toEqual(['bal-1'])
      expect(await balanceIds({ status: ['waiting'] })).toEqual(['bal-1'])
      expect(await balanceIds({ status: ['claimed', 'gone'] })).toEqual(['bal-2'])
      expect(await balanceIds({ status: [] })).toEqual([])
      expect(await balanceIds({ afterSeq: first.record.seq })).toEqual(['bal-2'])
      expect(await balanceIds({ limit: 1 })).toEqual(['bal-1'])
      expect((await store.listEvents({ tenantId: T })).map((e) => [e.type, e.subjectId])).toEqual([['claimable_balance.waiting', first.record.id]])
    })

    it('records confirmation attempts per movement and filters them by network, ids, status and first attempt', async () => {
      const T = 'q-confirm'
      const [onTestnet, onPubnet] = await record(movement(T), movement(T, { network: 'pubnet' }))
      await expect(
        store.transaction((tx) => tx.recordMovementConfirmation({ tenantId: T, movementId: 'missing', status: 'confirmed', horizon: 'h.example' })),
      ).rejects.toBeInstanceOf(NotFoundError)

      await store.transaction((tx) =>
        tx.recordMovementConfirmation({ tenantId: T, movementId: onTestnet!.id, status: 'confirmed', horizon: 'h1.example', checkedAt: AT }),
      )
      const before = Date.now()
      const absent = await store.transaction((tx) =>
        tx.recordMovementConfirmation({ tenantId: T, movementId: onPubnet!.id, status: 'absent', horizon: 'h2.example', evidence: { http: 404 } }),
      )
      // No checkedAt: the store's clock stamps it, and the first attempt is this one.
      expect(absent.checkedAt.getTime()).toBeGreaterThanOrEqual(before - 1_000)
      expect(absent.firstAttemptAt).toEqual(absent.checkedAt)
      expect(absent.evidence).toEqual({ http: 404 })

      const later = new Date(AT.getTime() + 3_600_000)
      await store.transaction((tx) =>
        tx.recordMovementConfirmation({ tenantId: T, movementId: onTestnet!.id, status: 'different', horizon: 'h1.example', checkedAt: later }),
      )
      expect(await store.getMovementConfirmation(T, onTestnet!.id)).toMatchObject({
        status: 'different', attempts: 2, firstAttemptAt: AT, checkedAt: later, evidence: null,
      })
      expect(await store.getMovementConfirmation(T, 'missing')).toBeNull()

      const confirmed = async (q: Omit<Parameters<MysqlStore['listMovementConfirmations']>[0], 'tenantId'>) =>
        (await store.listMovementConfirmations({ tenantId: T, ...q })).map((c) => c.movementId)
      expect(await confirmed({})).toEqual([onTestnet!.id, onPubnet!.id])
      expect(await confirmed({ network: 'pubnet' })).toEqual([onPubnet!.id])
      expect(await confirmed({ network: 'testnet', status: ['different'] })).toEqual([onTestnet!.id])
      expect(await confirmed({ network: 'testnet', limit: 1 })).toEqual([onTestnet!.id])
      expect(await confirmed({ movementIds: [onTestnet!.id] })).toEqual([onTestnet!.id])
      expect(await confirmed({ movementIds: [] })).toEqual([])
      expect(await confirmed({ status: ['absent'] })).toEqual([onPubnet!.id])
      expect(await confirmed({ firstAttemptBefore: new Date(AT.getTime() + 1) })).toEqual([onTestnet!.id])
    })

    it('appends API write audit rows in order, started and finished alike', async () => {
      // listApiWrites is not exercised here: it binds a parameter its SQL never uses (see the report).
      const T = 'q-api-writes'
      const write = (over: Partial<Parameters<StoreTx['insertApiWrite']>[0]>) => (tx: StoreTx) =>
        tx.insertApiWrite({
          requestId: 'r', phase: 'started', tenantId: T, occurredAt: AT, keyId: 'k1', keyLabel: 'prod', method: 'POST',
          operationId: 'createExpectation', subjectId: null, bodySha256: 'f'.repeat(64), statusCode: null, problemCode: null,
          ...over,
        })
      const startedAt = at('2026-10-01T10:00:00Z')
      const started = await store.transaction(write({ requestId: 'r1', occurredAt: startedAt }))
      expect(started).toEqual({
        requestId: 'r1', phase: 'started', tenantId: T, occurredAt: startedAt, keyId: 'k1', keyLabel: 'prod', method: 'POST',
        operationId: 'createExpectation', subjectId: null, bodySha256: 'f'.repeat(64), statusCode: null, problemCode: null,
        seq: started.seq,
      })
      // The returned row is the store's own copy, not the caller's Date.
      expect(started.occurredAt).not.toBe(startedAt)
      expect(Object.isFrozen(started)).toBe(true)
      const finished = await store.transaction(write({
        requestId: 'r1', phase: 'finished', occurredAt: at('2026-10-01T10:01:00Z'), subjectId: 'exp-1', statusCode: 201,
      }))
      const other = await store.transaction(write({ requestId: 'r2', tenantId: 'q-api-writes-other', keyLabel: null, method: 'DELETE', bodySha256: null }))
      expect(finished.seq).toBeGreaterThan(started.seq)
      expect(other.seq).toBeGreaterThan(finished.seq)

      const [rows] = await admin!.query<RowDataPacket[]>(
        `SELECT seq, request_id, phase, tenant_id, CAST(occurred_at AS CHAR) AS occurred_at, subject_id, status_code FROM ${quote(database)}.api_writes WHERE tenant_id = ? ORDER BY seq`,
        [T],
      )
      expect(rows.map((r) => [Number(r.seq), r.request_id, r.phase, r.occurred_at, r.subject_id, r.status_code])).toEqual([
        // Stored in UTC, whatever the server's time zone.
        [started.seq, 'r1', 'started', '2026-10-01 10:00:00.000000', null, null],
        [finished.seq, 'r1', 'finished', '2026-10-01 10:01:00.000000', 'exp-1', 201],
      ])
    })

    it('adds, updates, runs and removes discovery rules', async () => {
      const T = 'q-discovery'
      expect(await store.getDiscoveryRule(T, SPONSOR)).toBeNull()
      const created = await store.transaction((tx) => tx.addDiscoveryRule({ tenantId: T, sponsor: SPONSOR }))
      expect(created).toMatchObject({ tenantId: T, sponsor: SPONSOR, maxAccounts: 1_000, lastRunAt: null, lastCount: null, lastError: null })

      const capped = await store.transaction((tx) => tx.addDiscoveryRule({ tenantId: T, sponsor: SPONSOR, maxAccounts: 5 }))
      expect(capped).toMatchObject({ id: created.id, maxAccounts: 5 })
      // Adding it again without a cap keeps the cap it has.
      const kept = await store.transaction((tx) => tx.addDiscoveryRule({ tenantId: T, sponsor: SPONSOR }))
      expect(kept).toMatchObject({ id: created.id, maxAccounts: 5 })
      expect(await store.getDiscoveryRule(T, SPONSOR)).toMatchObject({ id: created.id, maxAccounts: 5 })
      expect(await store.getDiscoveryRule('q-discovery-other', SPONSOR)).toBeNull()

      const ran = await store.transaction((tx) => tx.recordDiscoveryRun(T, SPONSOR, { at: AT, count: 3, error: null }))
      expect(ran).toMatchObject({ id: created.id, lastRunAt: AT, lastCount: 3, lastError: null })
      const failed = await store.transaction((tx) => tx.recordDiscoveryRun(T, SPONSOR, { at: AT, count: 0, error: 'horizon timeout' }))
      expect(failed).toMatchObject({ lastCount: 0, lastError: 'horizon timeout' })
      expect(await store.transaction((tx) => tx.recordDiscoveryRun(T, PAYER, { at: AT, count: 1, error: null }))).toBeNull()

      expect(await store.transaction((tx) => tx.removeDiscoveryRule(T, SPONSOR))).toBe(true)
      expect(await store.transaction((tx) => tx.removeDiscoveryRule(T, SPONSOR))).toBe(false)
      expect(await store.listDiscoveryRules(T)).toEqual([])
      expect(await store.getDiscoveryRule(T, SPONSOR)).toBeNull()
    })

    it('sets one-sided wallet limits, filters them by asset, and removes them', async () => {
      const T = 'q-limits'
      const floor = await store.transaction((tx) => tx.setWalletLimit({ tenantId: T, account: ACCOUNT, asset: USDC, minAmount: usdc('5') }))
      expect(floor.minAmount?.toString()).toBe('5.0000000')
      expect(floor.maxAmount).toBeNull()
      const ceiling = await store.transaction((tx) => tx.setWalletLimit({ tenantId: T, account: ACCOUNT, asset: NATIVE, maxAmount: xlm('100') }))
      expect(ceiling.minAmount).toBeNull()
      expect(ceiling.maxAmount?.toString()).toBe('100.0000000')

      expect(ids(await store.listWalletLimits({ tenantId: T, asset: NATIVE }))).toEqual([ceiling.id])
      expect(ids(await store.listWalletLimits({ tenantId: T, account: ACCOUNT, asset: USDC }))).toEqual([floor.id])
      expect(await store.listWalletLimits({ tenantId: T, account: PAYER })).toEqual([])

      expect(await store.transaction((tx) => tx.removeWalletLimit(T, ACCOUNT, USDC))).toBe(true)
      expect(await store.transaction((tx) => tx.removeWalletLimit(T, ACCOUNT, USDC))).toBe(false)
      expect(ids(await store.listWalletLimits({ tenantId: T }))).toEqual([ceiling.id])
    })

    it('registers tokens with and without a canonical asset, and lists every network', async () => {
      const token = contractAsset(CONTRACT)
      const wrapped = contractAsset(SAC)
      expect(await store.getTokenRegistration('testnet', token)).toBeNull()
      const bare = await store.transaction((tx) => tx.upsertTokenRegistration({ network: 'testnet', asset: token, decimals: 6 }))
      expect(bare).toMatchObject({ network: 'testnet', asset: token, canonicalAsset: null, contractId: null, decimals: 6, symbol: null, name: null })
      const sac = await store.transaction((tx) =>
        tx.upsertTokenRegistration({ network: 'testnet', asset: wrapped, canonicalAsset: USDC, contractId: SAC, decimals: 7, symbol: 'USDC', name: 'USD Coin' }),
      )
      expect(sac).toMatchObject({ asset: wrapped, canonicalAsset: USDC, contractId: SAC, symbol: 'USDC', name: 'USD Coin' })
      expect(await store.getTokenRegistration('testnet', wrapped)).toEqual(sac)
      expect((await store.listTokenRegistrations({})).map((t) => t.asset).sort()).toEqual([token, wrapped].sort())
      expect(await store.listTokenRegistrations({ network: 'pubnet' })).toEqual([])
    })

    it('keeps a movement origin with an id, hash or no memo, and finds the movement by its balance', async () => {
      const T = 'q-origin'
      const [byId, byHash, bare] = await record(
        movement(T, { origin: { balanceId: 'bal-id', creator: PAYER, memo: { type: 'id', value: 7n }, txHash: 'b'.repeat(64), ledger: null } }),
        movement(T, { origin: { balanceId: 'bal-hash', creator: null, memo: { type: 'hash', value: 'c'.repeat(64) }, txHash: null, ledger: 55 } }),
        movement(T, { origin: { balanceId: 'bal-bare', creator: PAYER, memo: null, txHash: null, ledger: null } }),
      )
      expect((await store.getMovement(T, byId!.id))!.origin).toEqual({ balanceId: 'bal-id', creator: PAYER, memo: { type: 'id', value: 7n }, txHash: 'b'.repeat(64), ledger: null })
      expect((await store.getMovement(T, byHash!.id))!.origin).toEqual({ balanceId: 'bal-hash', creator: null, memo: { type: 'hash', value: 'c'.repeat(64) }, txHash: null, ledger: 55 })
      expect((await store.getMovement(T, bare!.id))!.origin).toEqual({ balanceId: 'bal-bare', creator: PAYER, memo: null, txHash: null, ledger: null })
      expect((await store.findMovementByOriginBalance(T, 'testnet', 'bal-hash'))?.id).toBe(byHash!.id)
      expect(await store.findMovementByOriginBalance(T, 'pubnet', 'bal-hash')).toBeNull()
    })

    it('reads account entities, valuations by movement and reporting asset, and refuses to rewind a consumer that has no position yet', async () => {
      const T = 'q-reads'
      await store.transaction(async (tx) => {
        await tx.insertEntity({ tenantId: T, id: 'ops', name: 'Operations' })
        await tx.assignAccountEntity({ tenantId: T, network: 'testnet', account: ACCOUNT, entityId: 'ops' })
      })
      expect(await store.getAccountEntity(T, 'testnet', ACCOUNT)).toMatchObject({ tenantId: T, network: 'testnet', account: ACCOUNT, entityId: 'ops' })
      expect(await store.getAccountEntity(T, 'pubnet', ACCOUNT)).toBeNull()

      const [a, b] = await record(movement(T), movement(T))
      const value = (movementId: string, reportingAsset: typeof USDC, v: string, ts: Date) => ({
        tenantId: T, movementId, reportingAsset, priceNumerator: 1n, priceDenominator: 1n, priceSource: 'manual',
        priceTimestamp: ts, value: Money.parse(v, reportingAsset), valuedAt: ts,
      })
      await store.transaction((tx) =>
        tx.insertValuations([value(a!.id, USDC, '10', at('2026-10-02T00:00:00Z')), value(b!.id, NATIVE, '20', at('2026-10-01T00:00:00Z'))]),
      )
      expect((await store.listValuations({ tenantId: T, movementId: a!.id })).map((v) => v.movementId)).toEqual([a!.id])
      expect((await store.listValuations({ tenantId: T, reportingAsset: NATIVE })).map((v) => v.movementId)).toEqual([b!.id])
      // Oldest price first.
      expect((await store.listValuations({ tenantId: T })).map((v) => v.movementId)).toEqual([b!.id, a!.id])
      expect(await store.listValuations({ tenantId: T, movementIds: [] })).toEqual([])
      // The movement is the movement's entity: it took the account's assignment.
      expect(a!.entityId).toBe('ops')

      // A consumer that never delivered is at position 0, so a rewind expecting another position is refused.
      expect(await store.transaction((tx) =>
        tx.rewindConsumer({ tenantId: T, consumer: 'fresh', expectedSeq: 5, toSeq: 1, actor: 'ops', at: AT }),
      )).toBeNull()
      expect(await store.getCursor(eventCursorKey(T, 'fresh'))).toBeNull()
      expect(await store.listRewinds({ tenantId: T })).toEqual([])
    })

    it('records no key use for an empty batch, and reports a taken key id as the database error it is', async () => {
      const T = 'q-keys'
      const key = { id: 'q-key', tenantId: T, label: 'ops', digest: '7'.repeat(64), scopes: ['read'], createdAt: AT }
      await store.transaction((tx) => tx.insertApiKey(key))
      await store.transaction((tx) => tx.recordApiKeyUse([]))
      expect((await store.findApiKeyByDigest('7'.repeat(64)))?.lastUsedAt).toBeNull()

      const outcome = await store.transaction(async (tx) => {
        const err = await tx.insertApiKey({ ...key, digest: '8'.repeat(64) }).catch((e: unknown) => e)
        // The savepoint leaves the transaction usable after the refusal.
        await tx.setCursor({ tenantId: T, network: 'n', source: 's', account: 'a' }, 'after')
        return err
      })
      expect(outcome).not.toBeInstanceOf(ConstraintError)
      expect(outcome).toMatchObject({ errno: 1062, code: 'ER_DUP_ENTRY', message: expect.stringContaining('PRIMARY') })
      expect(await store.getCursor({ tenantId: T, network: 'n', source: 's', account: 'a' })).toBe('after')
      expect(await store.findApiKeyByDigest('8'.repeat(64))).toBeNull()
    })

    it('refuses duplicate entities, openings and batch references, unknown links, and empty batches write nothing', async () => {
      const T = 'q-refusals'
      await store.transaction(async (tx) => {
        await tx.insertEntity({ tenantId: T, id: 'ops', name: 'Operations' })
        await tx.insertAccountOpening({ tenantId: T, network: 'testnet', account: OTHER_ACCOUNT, ledger: 1, balances: [{ amount: usdc('1'), lastModifiedLedger: 1 }] })
      })
      await expect(store.transaction((tx) => tx.insertEntity({ tenantId: T, id: 'ops', name: 'Again' }))).rejects.toMatchObject({
        name: 'ConstraintError', constraint: 'entity_duplicate',
      })
      expect((await store.getEntity(T, 'ops'))?.name).toBe('Operations')
      await expect(
        store.transaction((tx) =>
          tx.insertAccountOpening({ tenantId: T, network: 'testnet', account: OTHER_ACCOUNT, ledger: 2, balances: [{ amount: usdc('2'), lastModifiedLedger: 2 }] }),
        ),
      ).rejects.toMatchObject({ name: 'ConstraintError', constraint: 'account_opening_duplicate' })
      await expect(store.transaction((tx) => tx.insertTenantChart({ tenantId: '', chart: { ...DEFAULT_CHART, rules: [] } }))).rejects.toBeInstanceOf(ValidationError)

      // Every movement names its entity, and one of them does not exist: the batch fails whole.
      await expect(
        store.transaction((tx) => tx.insertMovements([movement(T, { entityId: 'ops' }), movement(T, { entityId: 'ghost' })])),
      ).rejects.toMatchObject({ name: 'ConstraintError', constraint: 'entity_unknown', message: expect.stringContaining('ghost') })
      expect(await store.listMovements({ tenantId: T })).toEqual([])
      const [tagged] = await record(movement(T, { entityId: 'ops' }))
      expect(tagged!.entityId).toBe('ops')

      await expect(
        store.transaction((tx) =>
          tx.insertExpectations([
            { tenantId: T, reference: 'DUP', account: ACCOUNT, amount: usdc('1') },
            { tenantId: T, reference: 'DUP', account: ACCOUNT, amount: usdc('2') },
          ]),
        ),
      ).rejects.toMatchObject({ name: 'ConstraintError', constraint: 'expectation_reference_unique', message: expect.stringContaining('index 1') })
      expect(await store.listExpectations({ tenantId: T })).toEqual([])

      await expect(
        store.transaction((tx) => tx.openException({ tenantId: T, code: 'MEMO_MISSING', expectationId: 'ghost', detail: 'x' })),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(
        store.transaction((tx) =>
          tx.insertValuations([{
            tenantId: T, movementId: 'ghost', reportingAsset: USDC, priceNumerator: 1n, priceDenominator: 1n,
            priceSource: 'manual', priceTimestamp: AT, value: usdc('1'),
          }]),
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(
        store.transaction((tx) =>
          tx.insertMovementSourceRecords([{
            tenantId: T, movementId: tagged!.id, network: 'pubnet', kind: 'effect', id: 'effect-1', digest: 'd'.repeat(64), json: {}, firstSeenAt: AT,
          }]),
        ),
      ).rejects.toThrow(/missing or outside its tenant\/network/)
      expect(await store.listMovementSourceRecords(T, tagged!.id)).toEqual([])

      expect(await store.transaction((tx) => tx.insertMovements([]))).toEqual({ inserted: [], duplicates: [], conflicts: [] })
      expect(await store.transaction((tx) => tx.insertExpectations([]))).toEqual([])
      expect(await store.listExceptions({ tenantId: T })).toEqual([])
    })

    it('refuses to link a refund that is already linked to another credit, and returns the link it has for the same one', async () => {
      const T = 'q-refunds'
      const [paid, alsoPaid] = await record(movement(T, { amount: usdc('10') }), movement(T, { amount: usdc('10') }))
      const [refund] = await record(movement(T, {
        direction: 'debit', amount: usdc('4'), counterparty: PAYER, memo: { type: 'return', value: paid!.txHash! },
        occurredAt: new Date(AT.getTime() + 60_000),
      }))
      const link = await store.transaction((tx) => tx.linkRefund(T, paid!.id, refund!.id))
      expect(link).toMatchObject({ creditMovementId: paid!.id, refundMovementId: refund!.id })
      expect(link.amount.toString()).toBe('4.0000000')
      expect(await store.transaction((tx) => tx.linkRefund(T, paid!.id, refund!.id))).toEqual(link)
      await expect(store.transaction((tx) => tx.linkRefund(T, alsoPaid!.id, refund!.id))).rejects.toMatchObject({
        name: 'ConstraintError', constraint: 'refund_invalid', message: expect.stringContaining('another credit'),
      })
      expect((await store.listRefundLinks({ tenantId: T })).map((l) => l.creditMovementId)).toEqual([paid!.id])
    })

    it('issues muxed ids and amount suffixes that clash with nothing open on the account, within a batch too', async () => {
      const T = 'q-fingerprint'
      const [suffixed, plain] = await store.transaction((tx) =>
        tx.insertExpectations([
          { tenantId: T, reference: 'FP-1', account: ACCOUNT, amount: usdc('10'), fingerprintSuffix: 'allocate', muxedId: 'issue' },
          { tenantId: T, reference: 'FP-2', account: ACCOUNT, amount: usdc('10') },
        ]),
      )
      const batch = await store.transaction((tx) =>
        tx.insertExpectations([
          { tenantId: T, reference: 'FP-3', account: ACCOUNT, amount: usdc('10'), fingerprintSuffix: 'allocate', muxedId: 'issue' },
          { tenantId: T, reference: 'FP-4', account: ACCOUNT, amount: usdc('10'), fingerprintSuffix: 'allocate', muxedId: 'issue' },
          // Another account keeps its own muxed ids and suffixes.
          { tenantId: T, reference: 'FP-5', account: OTHER_ACCOUNT, amount: usdc('10'), fingerprintSuffix: 'allocate', muxedId: 'issue' },
        ]),
      )
      const all = [suffixed!, plain!, ...batch.slice(0, 2)]
      const muxed = all.filter((e) => e.muxedId !== null).map((e) => e.muxedId!)
      expect(muxed).toHaveLength(3)
      expect(new Set(muxed).size).toBe(3)
      expect(muxed[2]! > muxed[1]! && muxed[1]! > muxed[0]!).toBe(true)
      expect(plain!.fingerprintSuffix).toBeNull()
      const suffixes = all.filter((e) => e.fingerprintSuffix !== null).map((e) => e.fingerprintSuffix!)
      expect(new Set(suffixes).size).toBe(3)
      // Every open invoice on the account asks for a different amount, so a payment matches one of them.
      const amounts = all.map((e) => e.amount.toString())
      expect(new Set(amounts).size).toBe(4)
      expect(amounts).toContain('10.0000000')
      // The other account's first issue is its first muxed id, and its amount clashes with nothing there.
      const elsewhere = batch[2]!
      expect(elsewhere.account).toBe(OTHER_ACCOUNT)
      expect(elsewhere.muxedId).toBe(suffixed!.muxedId)
      expect(elsewhere.fingerprintSuffix).not.toBeNull()
    })

    it('leaves an expectation partially paid when one of two allocations is reversed', async () => {
      const T = 'q-reverse'
      const invoice = await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'INV-R', account: ACCOUNT, amount: usdc('10') }))
      const [p1, p2] = await record(movement(T, { amount: usdc('4') }), movement(T, { amount: usdc('4') }))
      const allocate = (movementId: string) => (tx: StoreTx) =>
        tx.allocate({ tenantId: T, movementId, expectationId: invoice.id, amount: usdc('4'), strategy: 'manual' })
      const a1 = await store.transaction(allocate(p1!.id))
      await store.transaction(allocate(p2!.id))
      expect((await store.getExpectation(T, invoice.id))!.status).toBe('partially_paid')
      const reversed = await store.transaction((tx) => tx.reverseAllocation(T, a1.id, 'wrong invoice'))
      expect(reversed).toMatchObject({ id: a1.id, reversalReason: 'wrong invoice' })
      expect(reversed.reversedAt).toBeInstanceOf(Date)
      expect((await store.getExpectation(T, invoice.id))!.status).toBe('partially_paid')
      expect((await store.listAllocations({ tenantId: T, expectationId: invoice.id })).map((a) => a.movementId)).toEqual([p2!.id])
      expect(await store.listAllocations({ tenantId: T, expectationId: invoice.id, includeReversed: true })).toHaveLength(2)
    })

    it('keeps only whole, non-negative blocker counts on a period close', async () => {
      const T = 'q-period'
      await store.transaction((tx) =>
        tx.closeJournalPeriod(T, at('2026-09-30T23:59:59Z'), 'September', 'reviewed by ops', { openExceptions: 2, unmatched: -1, partial: 1.5 }),
      )
      const [closed] = await store.listJournalPeriodHistory(T)
      expect(closed).toMatchObject({ action: 'close', note: 'September', acceptedOpen: 'reviewed by ops', blockerCounts: { openExceptions: 2 } })
      expect(await store.getJournalPeriod(T)).toMatchObject({ through: at('2026-09-30T23:59:59Z'), note: 'September' })
    })

    it('refuses a statement on a transaction that has already committed', async () => {
      let kept: StoreTx | undefined
      await store.transaction(async (tx) => {
        kept = tx
      })
      await expect(kept!.pruneIdempotencyKeys(AT)).rejects.toBeInstanceOf(TransactionClosedError)
      await expect(kept!.listMovements({ tenantId: 'q-closed' })).rejects.toBeInstanceOf(TransactionClosedError)
    })
  })
}
