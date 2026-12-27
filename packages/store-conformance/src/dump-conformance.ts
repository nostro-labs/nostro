/**
 * Tenant dump and load (#233), as executable tests every store runs.
 *
 * A tenant that touches every record kind the dump carries is dumped, loaded
 * into a fresh store of the same kind, and dumped again: apart from the
 * store-assigned sequence numbers, the two dumps must say the same thing, and a
 * webhook consumer must carry on from where it was without a resend.
 */
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Store } from '@nostro-labs/nostro'
import {
  DUMP_FORMAT_VERSION,
  Money,
  NATIVE,
  asset,
  deliverWebhooks,
  doctor,
  dumpTenant,
  eventCursorKey,
  loadTenant,
  postJournal,
  reconcile,
  generateExpectations,
  rewindConsumer,
} from '@nostro-labs/nostro'
import type { ConformanceOptions } from './contract.js'
import { assertContractVersion } from './contract.js'

const T = 'dump-tenant'
const OTHER_TENANT = 'dump-bystander'
const ACCOUNT = `G${'A'.repeat(55)}`
const OTHER_ACCOUNT = `G${'C'.repeat(55)}`
const PAYER = `G${'B'.repeat(55)}`
const SPONSOR = `G${'D'.repeat(55)}`
const DISCOVERED = `G${'E'.repeat(55)}`
const WAITING_BALANCE = '00000000'.padEnd(72, 'a')
const CLAIMED_BALANCE = '00000000'.padEnd(72, 'f')
const CIRCLE = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', CIRCLE)
const usdc = (v: string) => Money.parse(v, USDC)
const AT = new Date('2026-10-01T12:00:00Z')
const SECRET = 's'.repeat(64)

/** Store-assigned positions: a load renumbers them, so they are left out of the comparison. */
const RENUMBERED = new Set(['seq', 'eventSeq', 'fromSeq', 'toSeq', 'firstSeq', 'lastSeq', 'prunedThrough'])

async function collect(lines: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = []
  for await (const line of lines) out.push(line)
  return out
}

/** A well-formed dump of these record lines: header first, then a footer whose counts and checksum match them. */
function sealed(version: number, records: readonly string[]): string[] {
  const header = JSON.stringify({ kind: 'header', version, tenantId: T, omittedApiKeys: 0 })
  const body = [header, ...records].map((line) => `${line.replace(/\n$/, '')}\n`)
  const counts: Record<string, number> = {}
  for (const line of records) {
    const { kind } = JSON.parse(line) as { kind: string }
    counts[kind] = (counts[kind] ?? 0) + 1
  }
  const sha256 = createHash('sha256').update(body.join(''), 'utf8').digest('hex')
  return [...body, `${JSON.stringify({ kind: 'footer', counts, sha256 })}\n`]
}

/** The record kinds dump format 2 added; a version 1 dump never has them. */
const SINCE_VERSION_2 = ['discovery_rule', 'ignored_discovered_account', 'wallet_limit', 'claimable_balance', 'movement_confirmation']

/** A claimable balance's seq is assigned by the store that holds it. */
const unnumbered = <R extends { readonly seq: number }>(rows: readonly R[]) => rows.map((row) => ({ ...row, seq: 0 }))

function comparable(lines: readonly string[]): unknown[] {
  const outbox = eventCursorKey(T, '')
  return lines.map((line) => {
    const parsed = JSON.parse(line) as { kind: string; data?: Record<string, unknown> }
    if (parsed.kind === 'footer') return { kind: 'footer', counts: (parsed as unknown as { counts: unknown }).counts }
    // The second dump omits no keys: the load never copied them.
    if (parsed.kind === 'header') return { ...parsed, omittedApiKeys: undefined }
    if (parsed.data === undefined) return parsed
    const data: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(parsed.data)) if (!RENUMBERED.has(k)) data[k] = v
    if (parsed.kind === 'cursor' && data.network === outbox.network && data.source === outbox.source) delete data.value
    return { kind: parsed.kind, data }
  })
}

export function describeDumpLoadConformance(
  name: string,
  makeStore: () => Store | Promise<Store>,
  options: ConformanceOptions,
): void {
  assertContractVersion(options.contractVersion)
  describe(`Dump and load: ${name}`, () => {
    const opened: Store[] = []
    const open = async () => {
      const store = await makeStore()
      opened.push(store)
      return store
    }
    let src: Store

    beforeEach(async () => {
      src = await open()
    })
    afterEach(async () => {
      for (const store of opened.splice(0)) await store.close()
    })

    async function populate(store: Store): Promise<string[]> {
      const delivered: string[] = []
      const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
        delivered.push((JSON.parse(String(init?.body)) as { id: string }).id)
        return new Response('ok', { status: 200 })
      }) as typeof globalThis.fetch

      await store.transaction(async (tx) => {
        await tx.insertApiKey({ id: 'dump-key', tenantId: T, label: 'prod', digest: 'd'.repeat(64), scopes: ['read'], createdAt: AT })
        await tx.insertEntity({ tenantId: T, id: 'ops', name: 'Operations' })
        await tx.assignAccountEntity({ tenantId: T, network: 'testnet', account: ACCOUNT, entityId: 'ops' })
        await tx.assignAccountEntity({ tenantId: T, network: 'testnet', account: OTHER_ACCOUNT, entityId: 'ops' })
        await tx.insertAccountOpening({
          tenantId: T, network: 'testnet', account: ACCOUNT, ledger: 1, occurredAt: new Date('2026-09-01T00:00:00Z'),
          balances: [{ amount: usdc('5'), lastModifiedLedger: 1 }], note: 'migrated',
        })
        await tx.addWatchedAccount({ tenantId: T, account: ACCOUNT, source: 'api', addedAt: AT })
        await tx.addDiscoveryRule({ tenantId: T, sponsor: SPONSOR, maxAccounts: 50 })
        await tx.recordDiscoveryRun(T, SPONSOR, { at: AT, count: 1, error: null })
        // Found through the sponsor, then dropped by hand: discovery must not add it back after a load.
        await tx.addWatchedAccount({ tenantId: T, account: DISCOVERED, source: 'discovered', addedAt: AT })
        await tx.removeWatchedAccount(T, DISCOVERED)
        await tx.setWalletLimit({ tenantId: T, account: ACCOUNT, asset: USDC, minAmount: usdc('1'), maxAmount: usdc('1000') })
        await tx.setWalletLimit({ tenantId: T, account: ACCOUNT, asset: NATIVE, maxAmount: Money.parse('50', NATIVE) })
        await tx.upsertClaimableBalance({
          tenantId: T, network: 'testnet', account: ACCOUNT, balanceId: WAITING_BALANCE, asset: USDC, amount: usdc('12.5'),
          creator: PAYER, memo: { type: 'text', value: 'INV-2' }, txHash: '5'.repeat(64), ledger: 99, claimableFrom: AT,
          claimableUntil: new Date('2026-11-01T00:00:00Z'), conditions: { and: [{ abs_before: '2026-11-01T00:00:00Z' }] },
        }, { announce: true })
        await tx.upsertClaimableBalance({
          tenantId: T, network: 'testnet', account: ACCOUNT, balanceId: CLAIMED_BALANCE, asset: NATIVE,
          amount: Money.parse('2', NATIVE), memo: { type: 'id', value: 42n },
        })
        await tx.setClaimableBalanceStatus(T, 'testnet', CLAIMED_BALANCE, 'claimed')
        await tx.recordSyncState({
          tenantId: T, network: 'testnet', source: 'horizon', account: ACCOUNT, cursor: '1234-1',
          lastAttemptAt: AT, lastSuccessAt: AT, caughtUp: true, lastError: null, lastErrorAt: null,
        })
        await tx.setCursor({ tenantId: T, network: 'testnet', source: 'horizon', account: ACCOUNT }, '1234-1')
        await tx.insertSchedule({
          tenantId: T, referencePattern: 'RENT-{YYYY}-{MM}', account: ACCOUNT, amount: usdc('100'),
          memo: { type: 'text', value: 'rent' }, payers: [PAYER], cadence: { type: 'monthly', dayOfMonth: 1 }, startAt: AT,
        })
        await tx.insertExpectations([
          { tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('10'), payers: [PAYER], dueAt: new Date('2026-10-15T00:00:00Z') },
          { tenantId: T, reference: 'INV-2', account: ACCOUNT, amount: usdc('20'), memo: { type: 'text', value: 'second invoice' } },
        ])
        await tx.insertMovements([
          {
            tenantId: T, network: 'testnet', source: 'horizon', externalId: 'pay-1', account: ACCOUNT, direction: 'credit',
            kind: 'transfer', amount: usdc('10'), counterparty: PAYER, memo: { type: 'text', value: 'INV-1' }, ledger: 100,
            txHash: '1'.repeat(64), occurredAt: AT,
          },
          {
            tenantId: T, network: 'testnet', source: 'horizon', externalId: 'stray', account: ACCOUNT, direction: 'credit',
            kind: 'transfer', amount: usdc('7'), counterparty: PAYER, ledger: 101, txHash: '2'.repeat(64), occurredAt: AT,
          },
          {
            tenantId: T, network: 'testnet', source: 'horizon', externalId: 'xlm-in', account: ACCOUNT, direction: 'credit',
            kind: 'transfer', amount: Money.parse('3', NATIVE), counterparty: PAYER, ledger: 102, txHash: '3'.repeat(64), occurredAt: AT,
          },
          {
            tenantId: T, network: 'testnet', source: 'horizon', externalId: 'xlm-back', account: ACCOUNT, direction: 'debit',
            kind: 'transfer', amount: Money.parse('3', NATIVE), counterparty: PAYER, memo: { type: 'return', value: '3'.repeat(64) },
            ledger: 103, txHash: '4'.repeat(64), occurredAt: new Date('2026-10-02T12:00:00Z'),
          },
          {
            // The claim of a claimable balance, with who created it and the memo they wrote (#179).
            tenantId: T, network: 'testnet', source: 'horizon', externalId: 'claim-1', account: ACCOUNT, direction: 'credit',
            kind: 'transfer', amount: Money.parse('2', NATIVE), counterparty: PAYER, ledger: 104, txHash: '6'.repeat(64),
            occurredAt: new Date('2026-10-02T13:00:00Z'),
            origin: { balanceId: CLAIMED_BALANCE, creator: PAYER, memo: { type: 'id', value: 42n }, txHash: '7'.repeat(64), ledger: 98 },
          },
        ])
      })
      // Someone else's books in the same store must neither leak into the dump nor block the load.
      await store.transaction(async (tx) => {
        await tx.insertExpectation({ tenantId: OTHER_TENANT, reference: 'INV-1', account: ACCOUNT, amount: usdc('1') })
        await tx.addDiscoveryRule({ tenantId: OTHER_TENANT, sponsor: SPONSOR, maxAccounts: 5 })
        await tx.setWalletLimit({ tenantId: OTHER_TENANT, account: ACCOUNT, asset: USDC, maxAmount: usdc('3') })
        await tx.upsertClaimableBalance({
          tenantId: OTHER_TENANT, network: 'testnet', account: ACCOUNT, balanceId: WAITING_BALANCE, asset: USDC, amount: usdc('9'),
        })
      })

      expect((await reconcile({ store, tenantId: T })).errors).toEqual([])
      expect((await postJournal({ store, tenantId: T })).errors).toEqual([])

      const movements = await store.listMovements({ tenantId: T })
      const paid = movements[0]
      await store.transaction(async (tx) => {
        // A second Horizon's answers about the first movement and the last, which a two-row page puts on different pages.
        await tx.recordMovementConfirmation({
          tenantId: T, movementId: paid!.id, status: 'unavailable', horizon: 'horizon-2.example', checkedAt: AT, evidence: { reason: 'timeout' },
        })
        await tx.recordMovementConfirmation({
          tenantId: T, movementId: paid!.id, status: 'confirmed', horizon: 'horizon-2.example', checkedAt: new Date('2026-10-01T12:16:00Z'),
          evidence: { ledger: 100 },
        })
        await tx.recordMovementConfirmation({
          tenantId: T, movementId: movements.at(-1)!.id, status: 'different', horizon: 'horizon-2.example',
          checkedAt: new Date('2026-10-01T12:30:00Z'),
        })
      })
      await store.transaction(async (tx) => {
        await tx.insertValuations([{
          tenantId: T, movementId: paid!.id, reportingAsset: USDC, value: usdc('10'), priceNumerator: 1n, priceDenominator: 1n,
          priceSource: 'manual', priceTimestamp: AT, valuedAt: AT,
        }])
        await tx.insertMovementSourceRecords([{
          tenantId: T, movementId: paid!.id, network: 'testnet', kind: 'effect', id: 'effect-pay-1', digest: 'd'.repeat(64),
          json: { id: 'effect-pay-1', type: 'account_credited', amount: '10.0000000' }, firstSeenAt: AT,
        }])
        await tx.closeJournalPeriod(T, new Date('2026-09-30T23:59:59Z'), 'September closed')
      })
      const entries = await store.listJournalEntries({ tenantId: T })
      expect(entries.length).toBeGreaterThan(0)
      expect(await store.exportClaimBatch({
        tenantId: T, destination: 'ledger.csv', number: 1, format: 'csv', firstSeq: entries[0]!.seq,
        lastSeq: entries.at(-1)!.seq, entityId: null, lineCount: entries.length, totals: { [USDC]: '10.0000000' }, checksum: 'c'.repeat(64),
      })).not.toBeNull()

      await deliverWebhooks({ store, tenantId: T, url: 'https://hooks.example/wh', secret: SECRET, fetch })
      expect(delivered.length).toBeGreaterThan(1)
      const position = await store.getLatestEventSeq(T)
      const events = await store.listEvents({ tenantId: T })
      await rewindConsumer(store, { tenantId: T, consumer: 'webhook', expectedSeq: position, toSeq: events.at(-2)!.seq, actor: 'ops', at: AT })
      await deliverWebhooks({ store, tenantId: T, url: 'https://hooks.example/wh', secret: SECRET, fetch })
      // A second destination that keeps failing: its backoff and a parked event travel with the tenant.
      await store.transaction(async (tx) => {
        await tx.setWebhookRetryState(T, 'billing', {
          tenantId: T, consumer: 'billing', consecutiveFailures: 3, nextAttemptAt: AT, lastFailureReason: 'http_503: Service Unavailable',
        })
        await tx.parkEvent(T, 'billing', events[0]!.seq, 'refusal_after_3_attempts_http_422: Unprocessable Entity')
      })
      return delivered
    }

    it('preserves generated periods and schedule offsets on restore', async () => {
      const sc = await src.transaction(tx => tx.insertSchedule({
        tenantId: T, account: ACCOUNT, referencePattern: 'SUB-{period}', amount: usdc('10'),
        cadence: { type: 'daily' }, startAt: AT, dueAfterDays: 2, expiresAfterDays: 7,
      }))
      await generateExpectations({ store: src, tenantId: T, until: AT })
      const dst = await open()
      await loadTenant({ store: dst, source: await collect(dumpTenant({ store: src, tenantId: T })) })
      const restored = await dst.getSchedule(T, sc.id)
      expect(restored?.generatedThrough).toBeInstanceOf(Date)
      expect(restored).toEqual(await src.getSchedule(T, sc.id))
      const [invoice] = await dst.listExpectations({ tenantId: T })
      expect(invoice?.scheduleId).toBe(sc.id)
      expect(invoice?.schedulePeriod).toBe(AT.toISOString().slice(0, 10))
    })

    it('loads a dump into an empty store so that it dumps the same books again', async () => {
      const delivered = await populate(src)
      const first = await collect(dumpTenant({ store: src, tenantId: T, pageSize: 2 }))
      const kinds = new Set(first.map((line) => (JSON.parse(line) as { kind: string }).kind))
      for (const kind of [
        'entity', 'account_entity', 'account_opening', 'watched_account', 'sync_state', 'cursor', 'schedule', 'expectation',
        'movement', 'allocation', 'movement_source_record', 'exception', 'decision', 'refund_link', 'movement_valuation', 'journal_period',
        'journal_entry', 'export_batch', 'event', 'delivery_attempt', 'rewind', 'webhook_retry_state', 'parked_event',
        ...SINCE_VERSION_2,
      ]) {
        expect(kinds, kind).toContain(kind)
      }

      const dst = await open()
      // The target may hold other tenants: only this one has to be empty.
      await dst.transaction((tx) =>
        tx.insertExpectation({ tenantId: OTHER_TENANT, reference: 'INV-1', account: ACCOUNT, amount: usdc('1') }),
      )
      const summary = await loadTenant({ store: dst, source: first })
      expect(summary).toMatchObject({ tenantId: T, version: DUMP_FORMAT_VERSION, omittedApiKeys: 1 })
      expect(await dst.listApiKeys(T)).toEqual([])

      const second = await collect(dumpTenant({ store: dst, tenantId: T, pageSize: 2 }))
      expect(comparable(second)).toEqual(comparable(first))
      expect((await doctor({ store: dst, tenantId: T })).findings).toEqual((await doctor({ store: src, tenantId: T })).findings)
      expect(await dst.getJournalPeriod(T)).toEqual(await src.getJournalPeriod(T))
      expect(await dst.getWebhookRetryState(T, 'billing')).toEqual(await src.getWebhookRetryState(T, 'billing'))
      const [parkedSrc] = await src.getParkedEvents(T, 'billing')
      const [parkedDst] = await dst.getParkedEvents(T, 'billing')
      expect(parkedDst).toMatchObject({ id: parkedSrc!.id, parkedReason: parkedSrc!.parkedReason, parkedAt: parkedSrc!.parkedAt })
      // The parked seq follows its event into the new store's numbering.
      const [firstDst] = await dst.listEvents({ tenantId: T, limit: 1 })
      expect(parkedDst!.eventSeq).toBe(firstDst!.seq)
      const [paidSrc] = await src.listMovements({ tenantId: T, limit: 1 })
      expect(await dst.listMovementSourceRecords(T, paidSrc!.id)).toEqual(await src.listMovementSourceRecords(T, paidSrc!.id))
      expect(await dst.exportGetMark(T, 'ledger.csv')).toBe(String((await dst.listJournalEntries({ tenantId: T })).at(-1)!.seq))

      // A claim keeps its origin, so the claimed balance still leads to the movement that settled it.
      const claim = (await src.listMovements({ tenantId: T })).find((m) => m.origin !== null)
      expect(claim?.origin).toEqual({
        balanceId: CLAIMED_BALANCE, creator: PAYER, memo: { type: 'id', value: 42n }, txHash: '7'.repeat(64), ledger: 98,
      })
      expect((await dst.getMovement(T, claim!.id))?.origin).toEqual(claim!.origin)
      expect((await dst.findMovementByOriginBalance(T, 'testnet', CLAIMED_BALANCE))?.id).toBe(claim!.id)

      // Discovery, wallet limits, waiting balances and second-Horizon answers come back as they were.
      const rules = await src.listDiscoveryRules(T)
      expect(rules).toHaveLength(1)
      expect(rules[0]!.lastRunAt).toEqual(AT)
      expect(await dst.listDiscoveryRules(T)).toEqual(rules)
      expect(await src.listIgnoredDiscoveredAccounts(T)).toEqual([DISCOVERED])
      expect(await dst.listIgnoredDiscoveredAccounts(T)).toEqual([DISCOVERED])
      const limits = await src.listWalletLimits({ tenantId: T })
      expect(limits).toHaveLength(2)
      expect(await dst.listWalletLimits({ tenantId: T })).toEqual(limits)
      const balances = await src.listClaimableBalances({ tenantId: T })
      expect(balances.map((b) => [b.balanceId, b.status])).toEqual([[WAITING_BALANCE, 'waiting'], [CLAIMED_BALANCE, 'claimed']])
      const restored = await dst.listClaimableBalances({ tenantId: T })
      expect(unnumbered(restored)).toEqual(unnumbered(balances))
      expect(restored[0]!.seq).toBeLessThan(restored[1]!.seq)
      const confirmations = await src.listMovementConfirmations({ tenantId: T })
      expect(confirmations.map((c) => [c.status, c.attempts])).toEqual([['confirmed', 2], ['different', 1]])
      expect(await dst.listMovementConfirmations({ tenantId: T })).toEqual(confirmations)
      // The bystander's rows stayed behind.
      expect(await dst.listDiscoveryRules(OTHER_TENANT)).toEqual([])
      expect(await dst.listWalletLimits({ tenantId: OTHER_TENANT })).toEqual([])
      expect(await dst.listClaimableBalances({ tenantId: OTHER_TENANT })).toEqual([])

      // The webhook consumer resumes where it stopped: nothing is resent, and new events are delivered.
      const resent: string[] = []
      const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
        resent.push((JSON.parse(String(init?.body)) as { id: string }).id)
        return new Response('ok', { status: 200 })
      }) as typeof globalThis.fetch
      await deliverWebhooks({ store: dst, tenantId: T, url: 'https://hooks.example/wh', secret: SECRET, fetch })
      expect(resent).toEqual([])
      const later = await dst.transaction((tx) => tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: ACCOUNT, detail: 'after load' }))
      await deliverWebhooks({ store: dst, tenantId: T, url: 'https://hooks.example/wh', secret: SECRET, fetch })
      expect(resent).toHaveLength(1)
      expect(delivered).not.toContain(resent[0])
      expect((await dst.listEvents({ tenantId: T })).at(-1)!.subjectId).toBe(later.id)
    })

    it('refuses a tenant that already has records, and leaves nothing behind when a dump is cut or changed', async () => {
      await populate(src)
      const lines = await collect(dumpTenant({ store: src, tenantId: T }))

      await expect(loadTenant({ store: src, source: lines })).rejects.toThrow(/already exists/)
      // Settings alone make a tenant non-empty: a load would otherwise merge into them.
      const configured = await open()
      await configured.transaction((tx) => tx.setWalletLimit({ tenantId: T, account: ACCOUNT, asset: USDC, maxAmount: usdc('5') }))
      await expect(loadTenant({ store: configured, source: lines })).rejects.toThrow(/already exists/)
      expect(await configured.listMovements({ tenantId: T })).toEqual([])
      const discovering = await open()
      await discovering.transaction((tx) => tx.addDiscoveryRule({ tenantId: T, sponsor: SPONSOR }))
      await expect(loadTenant({ store: discovering, source: lines })).rejects.toThrow(/already exists/)

      const cut = await open()
      await expect(loadTenant({ store: cut, source: lines.slice(0, -1) })).rejects.toThrow(/missing footer/)
      expect(await cut.listMovements({ tenantId: T })).toEqual([])
      expect(await cut.listEvents({ tenantId: T })).toEqual([])
      expect(await cut.exportListBatches(T)).toEqual([])
      expect(await cut.listDiscoveryRules(T)).toEqual([])
      expect(await cut.listIgnoredDiscoveredAccounts(T)).toEqual([])
      expect(await cut.listWalletLimits({ tenantId: T })).toEqual([])
      expect(await cut.listClaimableBalances({ tenantId: T })).toEqual([])
      expect(await cut.listMovementConfirmations({ tenantId: T })).toEqual([])

      const changed = [...lines]
      const at = changed.findIndex((line) => line.includes('"kind":"movement"'))
      changed[at] = changed[at]!.replace('pay-1', 'pay-X')
      const tampered = await open()
      await expect(loadTenant({ store: tampered, source: changed })).rejects.toThrow(/checksum mismatch/)
      expect(await tampered.listMovements({ tenantId: T })).toEqual([])
      expect(await tampered.listExpectations({ tenantId: T })).toEqual([])
    })

    it("refuses a dump whose rows refer to ids it does not contain, such as another tenant's movement", async () => {
      const { inserted } = await src.transaction((tx) => tx.insertMovements([{
        tenantId: OTHER_TENANT, network: 'testnet', source: 'horizon', externalId: 'theirs', account: ACCOUNT, direction: 'credit',
        kind: 'transfer', amount: usdc('4'), counterparty: PAYER, ledger: 200, txHash: '9'.repeat(64), occurredAt: AT,
      }]))
      const theirs = inserted[0]!
      // A well-formed dump, checksum and counts included, whose one record names that movement.
      const header = JSON.stringify({ kind: 'header', version: 1, tenantId: T, omittedApiKeys: 0 })
      const decision = JSON.stringify({ kind: 'decision', data: { movementId: theirs.id, seq: 1, decidedAt: AT.toISOString(), snapshot: {} } })
      const sha256 = createHash('sha256').update(`${header}\n${decision}\n`, 'utf8').digest('hex')
      const footer = JSON.stringify({ kind: 'footer', counts: { decision: 1 }, sha256 })

      await expect(loadTenant({ store: src, source: [header, decision, footer].map((l) => `${l}\n`) }))
        .rejects.toThrow(/refers to movement .* not earlier in the dump/)
      expect(await src.listDecisions({ tenantId: T })).toEqual([])
      expect(await src.listDecisions({ tenantId: OTHER_TENANT })).toEqual([])
      // The owner's own decision for the movement is still free to be made.
      expect((await reconcile({ store: src, tenantId: OTHER_TENANT })).errors).toEqual([])
      expect((await src.listDecisions({ tenantId: OTHER_TENANT })).map((d) => d.movementId)).toEqual([theirs.id])

      // A second Horizon's answer must name a movement in the dump too.
      const confirmation = JSON.stringify({
        kind: 'movement_confirmation',
        data: {
          movementId: theirs.id, status: 'confirmed', horizon: 'horizon-2.example', checkedAt: AT.toISOString(),
          firstAttemptAt: AT.toISOString(), attempts: 1, evidence: null,
        },
      })
      await expect(loadTenant({ store: src, source: sealed(DUMP_FORMAT_VERSION, [confirmation]) }))
        .rejects.toThrow(/movement_confirmation record refers to movement .* not earlier in the dump/)
      expect(await src.listMovementConfirmations({ tenantId: T })).toEqual([])
      expect(await src.getMovementConfirmation(OTHER_TENANT, theirs.id)).toBeNull()
    })

    it('loads a version 1 dump, written before discovery, wallet limits, claimable balances and confirmations were dumped', async () => {
      await populate(src)
      const current = await collect(dumpTenant({ store: src, tenantId: T }))
      expect(JSON.parse(current[0]!)).toMatchObject({ kind: 'header', version: DUMP_FORMAT_VERSION })
      // What an older nostro wrote for the same tenant: the same records, less the sections it did not have.
      const records = current.slice(1, -1).filter((line) => !SINCE_VERSION_2.includes((JSON.parse(line) as { kind: string }).kind))
      expect(records.length).toBeLessThan(current.length - 2)
      const old = sealed(1, records)

      const dst = await open()
      const summary = await loadTenant({ store: dst, source: old })
      expect(summary.version).toBe(1)
      for (const kind of SINCE_VERSION_2) expect(summary.counts[kind], kind).toBeUndefined()
      expect((await dst.listMovements({ tenantId: T })).map((m) => m.id)).toEqual((await src.listMovements({ tenantId: T })).map((m) => m.id))
      expect((await doctor({ store: dst, tenantId: T })).findings).toEqual((await doctor({ store: src, tenantId: T })).findings)
      // The sections it lacks load as empty.
      expect(await dst.listDiscoveryRules(T)).toEqual([])
      expect(await dst.listIgnoredDiscoveredAccounts(T)).toEqual([])
      expect(await dst.listWalletLimits({ tenantId: T })).toEqual([])
      expect(await dst.listClaimableBalances({ tenantId: T })).toEqual([])
      expect(await dst.listMovementConfirmations({ tenantId: T })).toEqual([])
      // Dumped again, it is the current dump less those sections.
      const again = await collect(dumpTenant({ store: dst, tenantId: T }))
      expect(comparable(again.slice(1, -1))).toEqual(comparable(records))
    })
  })
}
