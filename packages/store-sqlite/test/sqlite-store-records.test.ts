/**
 * Reader and writer paths of SqliteStore that the shared conformance suites
 * leave out: discovery rules, wallet limits, tokens, claimable balances,
 * confirmations, valuations, the API write audit, query orders and filters,
 * refusals that roll a transaction back, and movement origins.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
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
import { SqliteStore } from '../src/index.js'

const dir = mkdtempSync(join(tmpdir(), 'nostro-sqlite-records-'))
let files = 0
const freshFile = () => join(dir, `store-${++files}.db`)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const T = 'records-tenant'
const ACCOUNT = `G${'A'.repeat(55)}`
const PAYER = `G${'B'.repeat(55)}`
const SPONSOR = `G${'S'.repeat(55)}`
const CIRCLE = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', CIRCLE)
const usdc = (v: string) => Money.parse(v, USDC)
const xlm = (v: string) => Money.parse(v, NATIVE)
const AT = new Date('2026-10-01T12:00:00.000Z')
const later = (minutes: number) => new Date(AT.getTime() + minutes * 60_000)

async function withStore(run: (store: SqliteStore) => Promise<void>, now?: () => Date): Promise<void> {
  const store = new SqliteStore({ filename: freshFile(), ...(now === undefined ? {} : { now }) })
  await store.migrate()
  try {
    await run(store)
  } finally {
    await store.close()
  }
}

let externalIds = 0
const movement = (over: Partial<NewMovement> = {}): NewMovement => ({
  tenantId: T, network: 'testnet', source: 'horizon', externalId: `ext-${++externalIds}`, account: ACCOUNT,
  direction: 'credit', kind: 'transfer', amount: xlm('1'), counterparty: PAYER, ledger: 10, occurredAt: AT, ...over,
})

async function insertMovement(store: SqliteStore, over: Partial<NewMovement> = {}) {
  const { inserted } = await store.transaction((tx) => tx.insertMovements([movement(over)]))
  expect(inserted).toHaveLength(1)
  return inserted[0]!
}

const manualLines = (value: string) => [
  { account: 'assets:suspense', role: 'other' as const, side: 'credit' as const, amount: usdc(value) },
  { account: 'expenses:write-off', role: 'uncategorized_expense' as const, side: 'debit' as const, amount: usdc(value) },
]

describe('SqliteStore discovery rules', () => {
  it('adds a rule with the default cap, keeps or replaces the cap on re-add, records runs and removes it', async () => {
    await withStore(async (store) => {
      const created = await store.transaction((tx) => tx.addDiscoveryRule({ tenantId: T, sponsor: SPONSOR }))
      expect(created).toMatchObject({ tenantId: T, sponsor: SPONSOR, maxAccounts: 1000, lastRunAt: null, lastCount: null, lastError: null })
      expect(await store.getDiscoveryRule(T, SPONSOR)).toEqual(created)
      expect(await store.getDiscoveryRule(T, PAYER)).toBeNull()
      expect(await store.getDiscoveryRule('another-tenant', SPONSOR)).toBeNull()

      const kept = await store.transaction((tx) => tx.addDiscoveryRule({ tenantId: T, sponsor: SPONSOR }))
      expect(kept).toMatchObject({ id: created.id, maxAccounts: 1000 })
      const capped = await store.transaction((tx) => tx.addDiscoveryRule({ tenantId: T, sponsor: SPONSOR, maxAccounts: 25 }))
      expect(capped).toMatchObject({ id: created.id, maxAccounts: 25 })

      const ran = await store.transaction((tx) => tx.recordDiscoveryRun(T, SPONSOR, { at: AT, count: 3, error: null }))
      expect(ran).toMatchObject({ id: created.id, maxAccounts: 25, lastRunAt: AT, lastCount: 3, lastError: null })
      const failed = await store.transaction((tx) => tx.recordDiscoveryRun(T, SPONSOR, { at: later(5), count: 0, error: 'horizon timed out' }))
      expect(failed).toMatchObject({ lastRunAt: later(5), lastCount: 0, lastError: 'horizon timed out' })
      expect(await store.listDiscoveryRules(T)).toEqual([failed])
      expect(await store.transaction((tx) => tx.recordDiscoveryRun(T, PAYER, { at: AT, count: 1, error: null }))).toBeNull()

      expect(await store.transaction((tx) => tx.removeDiscoveryRule(T, SPONSOR))).toBe(true)
      expect(await store.transaction((tx) => tx.removeDiscoveryRule(T, SPONSOR))).toBe(false)
      expect(await store.getDiscoveryRule(T, SPONSOR)).toBeNull()
      expect(await store.listDiscoveryRules(T)).toEqual([])
    })
  })
})

describe('SqliteStore wallet limits and sync state', () => {
  it('stores one-sided limits, filters them, and removes each once', async () => {
    await withStore(async (store) => {
      const floor = await store.transaction((tx) => tx.setWalletLimit({ tenantId: T, account: ACCOUNT, asset: NATIVE, minAmount: xlm('5') }))
      expect(floor.minAmount?.equals(xlm('5'))).toBe(true)
      expect(floor.maxAmount).toBeNull()
      const ceiling = await store.transaction((tx) => tx.setWalletLimit({ tenantId: T, account: ACCOUNT, asset: USDC, maxAmount: usdc('100') }))
      expect(ceiling.minAmount).toBeNull()
      expect(ceiling.maxAmount?.equals(usdc('100'))).toBe(true)

      expect(await store.listWalletLimits({ tenantId: T, account: ACCOUNT })).toEqual([ceiling, floor])
      expect(await store.listWalletLimits({ tenantId: T, asset: NATIVE })).toEqual([floor])
      expect(await store.listWalletLimits({ tenantId: T, account: PAYER })).toEqual([])

      expect(await store.transaction((tx) => tx.removeWalletLimit(T, ACCOUNT, NATIVE))).toBe(true)
      expect(await store.transaction((tx) => tx.removeWalletLimit(T, ACCOUNT, NATIVE))).toBe(false)
      expect(await store.listWalletLimits({ tenantId: T })).toEqual([ceiling])
    })
  })

  it('keeps a failing sync that never succeeded as not caught up, without a success time', async () => {
    await withStore(async (store) => {
      const state = {
        tenantId: T, network: 'testnet', source: 'horizon', account: ACCOUNT, cursor: null, lastAttemptAt: AT,
        lastSuccessAt: null, caughtUp: false, lastError: 'horizon returned 503', lastErrorAt: AT,
      }
      await store.transaction((tx) => tx.recordSyncState(state))
      expect(await store.listSyncState(T)).toEqual([state])
    })
  })
})

describe('SqliteStore tokens and claimable balances', () => {
  it('registers tokens with and without optional details and lists every network', async () => {
    await withStore(async (store) => {
      const sac = contractAsset(`C${'D'.repeat(55)}`)
      const bare = await store.transaction((tx) => tx.upsertTokenRegistration({ network: 'testnet', asset: USDC, decimals: 7 }))
      expect(bare).toMatchObject({ network: 'testnet', asset: USDC, canonicalAsset: null, contractId: null, symbol: null, name: null, decimals: 7 })
      const wrapped = await store.transaction((tx) =>
        tx.upsertTokenRegistration({ network: 'public', asset: sac, canonicalAsset: USDC, contractId: `C${'D'.repeat(55)}`, decimals: 7, symbol: 'USDC', name: 'USD Coin' }),
      )
      expect(wrapped.canonicalAsset).toBe(USDC)
      expect(await store.getTokenRegistration('public', sac)).toEqual(wrapped)
      expect(await store.getTokenRegistration('testnet', sac)).toBeNull()
      expect(await store.listTokenRegistrations({})).toEqual([wrapped, bare])
      expect(await store.listTokenRegistrations({ network: 'testnet' })).toEqual([bare])
    })
  })

  it('stores a bare waiting balance, refreshes it, and leaves it alone once it is no longer waiting', async () => {
    await withStore(async (store) => {
      const base = { tenantId: T, network: 'testnet', account: ACCOUNT, balanceId: 'b'.repeat(72), asset: USDC, amount: usdc('10') }
      const first = await store.transaction((tx) => tx.upsertClaimableBalance(base))
      expect(first.announced).toBe(false)
      expect(first.record).toMatchObject({ creator: null, txHash: null, ledger: null, conditions: null, status: 'waiting', memo: null })

      const conditions = { unconditional: true }
      const refreshed = await store.transaction((tx) =>
        tx.upsertClaimableBalance({ ...base, amount: usdc('12'), conditions, ledger: 42, creator: PAYER }, { announce: true }),
      )
      expect(refreshed.announced).toBe(false)
      expect(refreshed.record).toMatchObject({ id: first.record.id, conditions, ledger: 42, creator: PAYER })
      expect(refreshed.record.amount.equals(usdc('12'))).toBe(true)

      const claimed = await store.transaction((tx) => tx.setClaimableBalanceStatus(T, 'testnet', base.balanceId, 'claimed'))
      expect(claimed.status).toBe('claimed')
      const untouched = await store.transaction((tx) => tx.upsertClaimableBalance({ ...base, amount: usdc('99'), conditions: null }, { announce: true }))
      expect(untouched).toEqual({ record: claimed, announced: false })
      expect(await store.listEvents({ tenantId: T })).toEqual([])
    })
  })

  it('does not announce a balance that arrives already claimed', async () => {
    await withStore(async (store) => {
      const result = await store.transaction((tx) =>
        tx.upsertClaimableBalance(
          { tenantId: T, network: 'testnet', account: ACCOUNT, balanceId: 'c'.repeat(72), asset: USDC, amount: usdc('1'), status: 'claimed', conditions: null },
          { announce: true },
        ),
      )
      expect(result.announced).toBe(false)
      expect(result.record).toMatchObject({ status: 'claimed', conditions: null })
      expect(await store.listEvents({ tenantId: T })).toEqual([])
    })
  })
})

describe('SqliteStore movement confirmations and valuations', () => {
  it('stamps an unstated check time from the clock and filters confirmations by network and first attempt', async () => {
    await withStore(async (store) => {
      const m = await insertMovement(store)
      const recorded = await store.transaction((tx) =>
        tx.recordMovementConfirmation({ tenantId: T, movementId: m.id, status: 'confirmed', horizon: 'https://second.example' }),
      )
      expect(recorded).toMatchObject({ checkedAt: AT, firstAttemptAt: AT, attempts: 1, evidence: null, status: 'confirmed' })
      expect(await store.getMovementConfirmation(T, m.id)).toEqual(recorded)
      expect(await store.getMovementConfirmation(T, 'no-such-movement')).toBeNull()

      expect(await store.listMovementConfirmations({ tenantId: T })).toEqual([recorded])
      expect(await store.listMovementConfirmations({ tenantId: T, network: 'testnet' })).toEqual([recorded])
      expect(await store.listMovementConfirmations({ tenantId: T, network: 'public' })).toEqual([])
      expect(await store.listMovementConfirmations({ tenantId: T, firstAttemptBefore: AT })).toEqual([])
      expect(await store.listMovementConfirmations({ tenantId: T, firstAttemptBefore: later(1), status: ['confirmed'] })).toEqual([recorded])
      expect(await store.listMovementConfirmations({ tenantId: T, status: ['absent'] })).toEqual([])
    }, () => AT)
  })

  it('filters valuations by movement, an empty movement list and reporting asset', async () => {
    await withStore(async (store) => {
      const a = await insertMovement(store)
      const b = await insertMovement(store, { occurredAt: later(1) })
      const EURC = asset('EURC', CIRCLE)
      await store.transaction((tx) =>
        tx.insertValuations([
          { tenantId: T, movementId: a.id, reportingAsset: USDC, priceNumerator: 1n, priceDenominator: 10n, priceSource: 'manual', priceTimestamp: AT, value: usdc('0.1'), valuedAt: AT },
          { tenantId: T, movementId: b.id, reportingAsset: EURC, priceNumerator: 1n, priceDenominator: 5n, priceSource: 'manual', priceTimestamp: later(1), value: Money.parse('0.2', EURC), valuedAt: AT },
        ]),
      )
      expect(await store.listValuations({ tenantId: T, movementIds: [] })).toEqual([])
      expect((await store.listValuations({ tenantId: T, movementId: b.id })).map((v) => v.movementId)).toEqual([b.id])
      expect((await store.listValuations({ tenantId: T, reportingAsset: USDC })).map((v) => v.movementId)).toEqual([a.id])
      expect((await store.listValuations({ tenantId: T, movementIds: [a.id, b.id] })).map((v) => v.movementId)).toEqual([a.id, b.id])
      expect(await store.listValuations({ tenantId: T, movementId: a.id, reportingAsset: EURC })).toEqual([])
    })
  })
})

describe('SqliteStore API write audit', () => {
  it('pairs started and finished rows and lists them oldest first unless asked otherwise', async () => {
    await withStore(async (store) => {
      const row = (requestId: string, phase: 'started' | 'finished', at: Date, statusCode: number | null) => ({
        requestId, phase, tenantId: T, occurredAt: at, keyId: 'key-1', keyLabel: 'ops', method: 'POST' as const,
        operationId: 'createExpectation', subjectId: phase === 'finished' ? `exp-${requestId}` : null,
        bodySha256: 'f'.repeat(64), statusCode, problemCode: null,
      })
      await store.transaction(async (tx) => {
        await tx.insertApiWrite(row('r1', 'started', AT, null))
        await tx.insertApiWrite(row('r1', 'finished', later(1), 201))
        await tx.insertApiWrite(row('r2', 'started', later(2), null))
      })
      const asc = await store.listApiWrites({ tenantId: T })
      expect(asc.map((w) => [w.requestId, w.finishedAt, w.statusCode, w.subjectId])).toEqual([
        ['r1', later(1), 201, 'exp-r1'],
        ['r2', null, null, null],
      ])
      const desc = await store.listApiWrites({ tenantId: T, order: 'desc' })
      expect(desc.map((w) => w.requestId)).toEqual(['r2', 'r1'])
      expect((await store.listApiWrites({ tenantId: T, order: 'desc', afterSeq: desc[0]!.seq })).map((w) => w.requestId)).toEqual(['r1'])
      expect((await store.listApiWrites({ tenantId: T, from: later(2) })).map((w) => w.requestId)).toEqual(['r2'])
    })
  })
})

describe('SqliteStore query orders and filters', () => {
  it('lists expectations newest first, overdue, by reference prefix and by exact or maximum amount', async () => {
    await withStore(async (store) => {
      const [inv1, inv2, other] = await store.transaction((tx) =>
        tx.insertExpectations([
          { tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('10'), dueAt: AT },
          { tenantId: T, reference: 'INV-2', account: ACCOUNT, amount: usdc('20'), dueAt: later(60) },
          { tenantId: T, reference: 'PO-1', account: ACCOUNT, amount: usdc('30') },
        ]),
      )
      const refs = (list: readonly { reference: string }[]) => list.map((e) => e.reference)
      expect(refs(await store.listExpectations({ tenantId: T, order: 'desc' }))).toEqual(['PO-1', 'INV-2', 'INV-1'])
      expect(refs(await store.listExpectations({ tenantId: T, order: 'desc', afterSeq: other!.seq }))).toEqual(['INV-2', 'INV-1'])
      expect(refs(await store.listExpectations({ tenantId: T, overdueBefore: later(1) }))).toEqual(['INV-1'])
      expect(refs(await store.listExpectations({ tenantId: T, referencePrefix: 'INV-' }))).toEqual(['INV-1', 'INV-2'])
      expect(refs(await store.listExpectations({ tenantId: T, amount: usdc('20') }))).toEqual(['INV-2'])
      expect(refs(await store.listExpectations({ tenantId: T, maxAmount: usdc('20') }))).toEqual(['INV-1', 'INV-2'])
      expect(refs(await store.listExpectations({ tenantId: T, minAmount: usdc('20'), maxAmount: usdc('20') }))).toEqual(['INV-2'])

      await store.transaction((tx) => tx.cancelExpectation(T, inv1!.id, 'duplicate'))
      expect(refs(await store.listExpectations({ tenantId: T, overdueBefore: later(120) }))).toEqual(['INV-2'])
      expect(inv2!.status).toBe('open')
    })
  })

  it('lists exceptions and journal entries newest first', async () => {
    await withStore(async (store) => {
      const [first, second] = await store.transaction(async (tx) => [
        await tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: ACCOUNT, detail: 'first' }),
        await tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: ACCOUNT, detail: 'second' }),
      ])
      expect((await store.listExceptions({ tenantId: T, order: 'desc' })).map((e) => e.id)).toEqual([second!.id, first!.id])
      expect((await store.listExceptions({ tenantId: T, order: 'desc', afterSeq: second!.seq })).map((e) => e.id)).toEqual([first!.id])

      const one = await store.transaction((tx) => tx.postJournalEntry({ tenantId: T, kind: 'manual', description: 'one', lines: manualLines('1') }))
      const two = await store.transaction((tx) => tx.postJournalEntry({ tenantId: T, kind: 'manual', description: 'two', lines: manualLines('2') }))
      const desc = await store.listJournalEntries({ tenantId: T, order: 'desc' })
      expect(desc.map((e) => e.description)).toEqual(['two', 'one'])
      expect(desc[0]!.lines.map((l) => l.amount.toString())).toEqual(['2.0000000', '2.0000000'])
      expect((await store.listJournalEntries({ tenantId: T, order: 'desc', afterSeq: two.seq })).map((e) => e.id)).toEqual([one.id])
    })
  })
})

describe('SqliteStore event log edges', () => {
  it('refuses to read from inside the pruned range and reports an empty log as position 0', async () => {
    await withStore(async (store) => {
      expect(await store.getLatestEventSeq(T)).toBe(0)
      expect(await store.transaction((tx) => tx.pruneEventsBefore(T, AT))).toEqual({ deleted: 0, prunedThrough: 0 })
      await expect(store.transaction((tx) => tx.pruneEventsBefore(T, new Date(Number.NaN)))).rejects.toThrow('olderThan must be a valid date')

      await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('1') }))
      await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'INV-2', account: ACCOUNT, amount: usdc('2') }))
      const [oldest, newest] = await store.listEvents({ tenantId: T })
      // Nothing is older than the cut-off yet, so nothing goes.
      expect(await store.transaction((tx) => tx.pruneEventsBefore(T, later(-1)))).toEqual({ deleted: 0, prunedThrough: 0 })
      expect(await store.transaction((tx) => tx.pruneEventsBefore(T, later(1)))).toEqual({ deleted: 2, prunedThrough: newest!.seq })
      expect(await store.getEventsPrunedThrough(T)).toBe(newest!.seq)

      const refused = store.listEvents({ tenantId: T, afterSeq: oldest!.seq })
      await expect(refused).rejects.toBeInstanceOf(EventHistoryPrunedError)
      await expect(refused).rejects.toMatchObject({ tenantId: T, requestedAfter: oldest!.seq, prunedThrough: newest!.seq })
      expect(await store.listEvents({ tenantId: T, afterSeq: newest!.seq })).toEqual([])
    }, () => AT)
  })

  it('refuses to rewind a consumer without a cursor from a position it never reached', async () => {
    await withStore(async (store) => {
      const input = { tenantId: T, consumer: 'erp', toSeq: 1, actor: 'ops', at: AT }
      expect(await store.transaction((tx) => tx.rewindConsumer({ ...input, expectedSeq: 3 }))).toBeNull()
      expect(await store.listRewinds({ tenantId: T })).toEqual([])

      const key = eventCursorKey(T, 'erp')
      await store.transaction((tx) => tx.setCursor(key, '3'))
      const rewind = await store.transaction((tx) => tx.rewindConsumer({ ...input, expectedSeq: 3 }))
      expect(rewind).toMatchObject({ tenantId: T, consumer: 'erp', fromSeq: 3, toSeq: 1, actor: 'ops', at: AT })
      expect(await store.getCursor(key)).toBe('1')
      expect(await store.listRewinds({ tenantId: T })).toEqual([rewind])
    })
  })
})

describe('SqliteStore refusals', () => {
  it('refuses duplicates and unknown references, and the failed transaction leaves nothing behind', async () => {
    await withStore(async (store) => {
      await store.transaction((tx) => tx.insertEntity({ tenantId: T, id: 'ops', name: 'Operations' }))
      const duplicateEntity = store.transaction((tx) => tx.insertEntity({ tenantId: T, id: 'ops', name: 'Again' }))
      await expect(duplicateEntity).rejects.toBeInstanceOf(ConstraintError)
      await expect(duplicateEntity).rejects.toMatchObject({ constraint: 'entity_duplicate' })
      expect(await store.getEntity(T, 'ops')).toMatchObject({ name: 'Operations' })

      const unknownEntity = store.transaction(async (tx) => {
        await tx.insertExpectation({ tenantId: T, reference: 'rolled-back', account: ACCOUNT, amount: usdc('1') })
        return tx.insertMovements([movement({ entityId: 'nobody' })])
      })
      await expect(unknownEntity).rejects.toMatchObject({ constraint: 'entity_unknown' })
      expect(await store.getExpectationByReference(T, 'rolled-back')).toBeNull()
      expect(await store.listMovements({ tenantId: T })).toEqual([])

      const opening = { tenantId: T, network: 'testnet', account: PAYER, ledger: 5, balances: [{ amount: xlm('3'), lastModifiedLedger: 4 }] }
      await store.transaction((tx) => tx.insertAccountOpening(opening))
      await expect(store.transaction((tx) => tx.insertAccountOpening({ ...opening, ledger: 6 }))).rejects.toMatchObject({ constraint: 'account_opening_duplicate' })
      expect((await store.getAccountOpening(T, 'testnet', PAYER))?.ledger).toBe(5)

      const nameless = store.transaction((tx) => tx.insertTenantChart({ tenantId: '', chart: { ...DEFAULT_CHART, rules: [] } }))
      await expect(nameless).rejects.toBeInstanceOf(ValidationError)
      await expect(nameless).rejects.toMatchObject({ field: 'tenantId' })
      await expect(store.transaction((tx) => tx.setClaimableBalanceStatus(T, 'testnet', 'missing', 'gone'))).rejects.toBeInstanceOf(NotFoundError)
    })
  })

  it('refuses a source record whose movement is missing or on another network', async () => {
    await withStore(async (store) => {
      const m = await insertMovement(store)
      const record = { tenantId: T, movementId: m.id, network: 'testnet', kind: 'effect' as const, id: 'effect-1', digest: 'd'.repeat(64), json: { id: 'effect-1' }, firstSeenAt: AT }
      await expect(store.transaction((tx) => tx.insertMovementSourceRecords([{ ...record, movementId: 'missing' }]))).rejects.toThrow(/movement is missing/)
      await expect(store.transaction((tx) => tx.insertMovementSourceRecords([{ ...record, network: 'public' }]))).rejects.toThrow(/movement is missing/)
      expect(await store.listMovementSourceRecords(T, m.id)).toEqual([])
      await store.transaction((tx) => tx.insertMovementSourceRecords([record]))
      expect((await store.listMovementSourceRecords(T, m.id)).map((r) => r.id)).toEqual(['effect-1'])
    })
  })

  it('refuses writes through a transaction handle after the transaction ended', async () => {
    await withStore(async (store) => {
      let leaked: StoreTx | undefined
      await store.transaction(async (tx) => {
        leaked = tx
      })
      await expect(leaked!.accrualSetMode(T, true)).rejects.toBeInstanceOf(TransactionClosedError)
      await expect(leaked!.pruneIdempotencyKeys(AT)).rejects.toBeInstanceOf(TransactionClosedError)
      await expect(leaked!.listMovements({ tenantId: T })).rejects.toBeInstanceOf(TransactionClosedError)
      expect(await store.accrualGetMode(T)).toBe(false)
    })
  })
})

describe('SqliteStore fingerprint suffixes', () => {
  it('skips suffixes that would collide with a partly paid remainder or another open amount', async () => {
    await withStore(async (store) => {
      // 20 XLM with suffix 1 is 200000001 stroops; 99999999 paid leaves 100000002, which is 10 XLM + 2.
      const first = await store.transaction((tx) =>
        tx.insertExpectation({ tenantId: T, reference: 'FP-1', account: ACCOUNT, amount: xlm('20'), fingerprintSuffix: 'allocate' }),
      )
      expect(first.fingerprintSuffix).toBe(1n)
      expect(first.amount.raw).toBe(200_000_001n)
      // An open invoice without a suffix at 10 XLM + 3.
      await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'PLAIN', account: ACCOUNT, amount: Money.fromRaw(100_000_003n, NATIVE, 7) }))
      const paid = await insertMovement(store, { amount: Money.fromRaw(99_999_999n, NATIVE, 7) })
      await store.transaction((tx) => tx.allocate({ tenantId: T, movementId: paid.id, expectationId: first.id, amount: paid.amount, strategy: 'manual' }))
      expect((await store.getExpectation(T, first.id))?.status).toBe('partially_paid')

      const next = await store.transaction((tx) =>
        tx.insertExpectation({ tenantId: T, reference: 'FP-2', account: ACCOUNT, amount: xlm('10'), fingerprintSuffix: 'allocate' }),
      )
      expect(next.fingerprintSuffix).toBe(4n)
      expect(next.amount.raw).toBe(100_000_004n)

      const amended = await store.transaction((tx) => tx.amendExpectation(T, next.id, { dueAt: AT }, 'set a due date'))
      expect(amended).toMatchObject({ fingerprintSuffix: 4n, dueAt: AT })
      expect(amended.amount.raw).toBe(100_000_004n)
    })
  })

  it('returns an expectation to partly paid when one of two allocations is reversed', async () => {
    await withStore(async (store) => {
      const invoice = await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: 'SPLIT', account: ACCOUNT, amount: xlm('10') }))
      const a = await insertMovement(store, { amount: xlm('4') })
      const b = await insertMovement(store, { amount: xlm('6') })
      const [, second] = await store.transaction(async (tx) => [
        await tx.allocate({ tenantId: T, movementId: a.id, expectationId: invoice.id, amount: xlm('4'), strategy: 'manual' }),
        await tx.allocate({ tenantId: T, movementId: b.id, expectationId: invoice.id, amount: xlm('6'), strategy: 'manual' }),
      ])
      expect((await store.getExpectation(T, invoice.id))?.status).toBe('settled')
      const reversed = await store.transaction((tx) => tx.reverseAllocation(T, second!.id, 'wrong invoice'))
      expect(reversed).toMatchObject({ id: second!.id, reversalReason: 'wrong invoice' })
      expect((await store.getExpectation(T, invoice.id))?.status).toBe('partially_paid')
      expect((await store.listAllocations({ tenantId: T, expectationId: invoice.id })).map((x) => x.movementId)).toEqual([a.id])
    })
  })
})

describe('SqliteStore movement origins and tenants', () => {
  it('reads back origins with no memo, an id memo and a hash memo', async () => {
    await withStore(async (store) => {
      const bare = await insertMovement(store, { origin: { balanceId: 'cb-1', creator: PAYER, memo: null, txHash: null, ledger: null } })
      const withId = await insertMovement(store, { origin: { balanceId: 'cb-2', creator: null, memo: { type: 'id', value: 18_446_744_073_709_551_615n }, txHash: 'a'.repeat(64), ledger: 7 } })
      const withHash = await insertMovement(store, { origin: { balanceId: null, creator: null, memo: { type: 'hash', value: 'b'.repeat(64) }, txHash: null, ledger: null } })

      expect((await store.getMovement(T, bare.id))?.origin).toEqual({ balanceId: 'cb-1', creator: PAYER, memo: null, txHash: null, ledger: null })
      expect((await store.getMovement(T, withId.id))?.origin).toEqual({ balanceId: 'cb-2', creator: null, memo: { type: 'id', value: 18_446_744_073_709_551_615n }, txHash: 'a'.repeat(64), ledger: 7 })
      expect((await store.getMovement(T, withHash.id))?.origin).toEqual({ balanceId: null, creator: null, memo: { type: 'hash', value: 'b'.repeat(64) }, txHash: null, ledger: null })
      expect((await store.findMovementByOriginBalance(T, 'testnet', 'cb-2'))?.id).toBe(withId.id)
    })
  })

  it('lists a tenant that only has a cursor, with no activity times', async () => {
    await withStore(async (store) => {
      await store.transaction((tx) => tx.setCursor({ tenantId: 'cursor-only', network: 'testnet', source: 'horizon', account: ACCOUNT }, 'now'))
      expect(await store.listTenants()).toEqual([
        { tenantId: 'cursor-only', movements: 0, journalEntries: 0, openExceptions: 0, firstActivity: null, lastActivity: null },
      ])
    })
  })
})
