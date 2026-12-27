import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  DUMP_FORMAT_VERSION,
  MemoryStore,
  Money,
  NATIVE,
  deliverWebhooks,
  doctor,
  dumpTenant,
  loadTenant,
  reconcile,
} from '../src/index.js'

const T = 'acme'
const A = `G${'A'.repeat(55)}`
const B = `G${'B'.repeat(55)}`

async function collect(iter: AsyncIterable<string>): Promise<string[]> {
  const lines: string[] = []
  for await (const l of iter) lines.push(l)
  return lines
}

/** A dump of these records whose header, counts and checksum are all in order. */
function sealed(records: readonly { readonly kind: string; readonly data: unknown }[]): string[] {
  const lines = [{ kind: 'header', version: DUMP_FORMAT_VERSION, tenantId: T, omittedApiKeys: 0 }, ...records].map((r) => `${JSON.stringify(r)}\n`)
  const counts: Record<string, number> = {}
  for (const r of records) counts[r.kind] = (counts[r.kind] ?? 0) + 1
  const sha256 = createHash('sha256').update(lines.join(''), 'utf8').digest('hex')
  return [...lines, `${JSON.stringify({ kind: 'footer', counts, sha256 })}\n`]
}

describe('dumpTenant and loadTenant (#233)', () => {
  it('round-trips a tenant with decisions, journal, and webhooks without missing or duplicating events', async () => {
    const src = new MemoryStore()
    await src.transaction(async (tx) => {
      await tx.insertApiKey({ id: 'k1', tenantId: T, label: 'prod', digest: 'd'.repeat(64), scopes: ['read'], createdAt: new Date('2026-10-01T00:00:00Z') })
      await tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: A, amount: Money.parse('10', NATIVE) })
      await tx.insertExpectation({ tenantId: T, reference: 'INV-2', account: A, amount: Money.parse('20', NATIVE) })
      await tx.insertMovements([
        {
          tenantId: T,
          network: 'testnet',
          source: 'horizon',
          externalId: 'e1',
          account: A,
          direction: 'credit',
          kind: 'transfer',
          amount: Money.parse('10', NATIVE),
          counterparty: B,
          memo: { type: 'text', value: 'INV-1' },
          ledger: 100,
          occurredAt: new Date('2026-10-01T00:00:00Z'),
        },
      ])
    })
    await reconcile({ store: src, tenantId: T })

    // Deliver existing events to webhook consumer before dump
    const deliveredIds: string[] = []
    const mockFetch = (async (_url: unknown, init?: RequestInit) => {
      deliveredIds.push(JSON.parse(String(init?.body)).id)
      return new Response('ok', { status: 200 })
    }) as typeof globalThis.fetch
    await deliverWebhooks({ store: src, tenantId: T, url: 'https://hooks.example/wh', secret: 's'.repeat(64), fetch: mockFetch })
    expect(deliveredIds.length).toBeGreaterThan(0)

    const lines = await collect(dumpTenant({ store: src, tenantId: T }))
    const dst = new MemoryStore()
    const summary = await loadTenant({ store: dst, source: lines })

    expect(summary.tenantId).toBe(T)
    expect(summary.omittedApiKeys).toBe(1)
    expect(await dst.listApiKeys(T)).toEqual([])
    expect((await dst.listMovements({ tenantId: T })).map((m) => m.id)).toEqual(
      (await src.listMovements({ tenantId: T })).map((m) => m.id),
    )
    expect((await dst.listExpectations({ tenantId: T })).map((e) => e.reference)).toEqual(['INV-1', 'INV-2'])
    expect((await dst.listJournalEntries({ tenantId: T })).length).toBe(
      (await src.listJournalEntries({ tenantId: T })).length,
    )
    const doc = await doctor({ store: dst, tenantId: T })
    expect(doc.findings).toEqual([])

    // Webhook consumer continues on target: 0 already-delivered events re-sent, only new events delivered
    const beforeCount = deliveredIds.length
    await deliverWebhooks({ store: dst, tenantId: T, url: 'https://hooks.example/wh', secret: 's'.repeat(64), fetch: mockFetch })
    expect(deliveredIds.length).toBe(beforeCount)

    await dst.transaction((tx) => tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: A, detail: 'after-load' }))
    await deliverWebhooks({ store: dst, tenantId: T, url: 'https://hooks.example/wh', secret: 's'.repeat(64), fetch: mockFetch })
    expect(deliveredIds.length).toBe(beforeCount + 1)
  })

  it('refuses a cut file, a changed line, a non-empty target tenant, and a newer format version', async () => {
    const src = new MemoryStore()
    await src.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: A, amount: Money.parse('10', NATIVE) }),
    )
    const lines = await collect(dumpTenant({ store: src, tenantId: T }))

    // Cut file (missing footer)
    const dstCut = new MemoryStore()
    await expect(loadTenant({ store: dstCut, source: lines.slice(0, -1) })).rejects.toThrow(/missing footer/)
    expect(await dstCut.listExpectations({ tenantId: T })).toEqual([])

    // Changed line (checksum mismatch)
    const tampered = [...lines]
    tampered[1] = tampered[1]!.replace('INV-1', 'INV-X')
    const dstTampered = new MemoryStore()
    await expect(loadTenant({ store: dstTampered, source: tampered })).rejects.toThrow(/checksum mismatch/)
    expect(await dstTampered.listExpectations({ tenantId: T })).toEqual([])

    // Non-empty target tenant
    const dstExisting = new MemoryStore()
    await dstExisting.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'EXISTING', account: A, amount: Money.parse('5', NATIVE) }),
    )
    await expect(loadTenant({ store: dstExisting, source: lines })).rejects.toThrow(/already exists/)

    // Newer format version
    const newer = [...lines]
    newer[0] = newer[0]!.replace(`"version":${DUMP_FORMAT_VERSION}`, '"version":99')
    expect(newer[0]).toContain('"version":99')
    await expect(loadTenant({ store: new MemoryStore(), source: newer })).rejects.toThrow(/version 99/)
  })

  it('refuses discovery, wallet limit, claimable balance and confirmation rows that could not have been written', async () => {
    const at = '2026-10-01T00:00:00.000Z'
    const rule = { id: 'r1', sponsor: B, maxAccounts: 10, lastRunAt: null, lastCount: null, lastError: null, createdAt: at, updatedAt: at }
    const limit = { id: 'l1', account: A, asset: 'native', minAmount: '1.0000000', maxAmount: null, createdAt: at, updatedAt: at }
    const balance = {
      id: 'c1', seq: 1, network: 'testnet', account: A, balanceId: '00000000'.padEnd(72, 'a'), amount: '5.0000000', asset: 'native',
      creator: null, memo: null, txHash: null, ledger: null, claimableFrom: null, claimableUntil: null, conditions: null,
      status: 'waiting', createdAt: at, updatedAt: at,
    }
    const confirmation = { movementId: 'm1', status: 'confirmed', horizon: 'h2.example', checkedAt: at, firstAttemptAt: at, attempts: 1, evidence: null }
    const cases: readonly [string, unknown, RegExp][] = [
      ['discovery_rule', { ...rule, maxAccounts: 0 }, /^maxAccounts: /],
      ['discovery_rule', { ...rule, maxAccounts: undefined }, /^maxAccounts: /],
      ['discovery_rule', { ...rule, sponsor: 'nobody' }, /^sponsor: /],
      ['ignored_discovered_account', {}, /ignored_discovered_account record has no account/],
      ['wallet_limit', { ...limit, maxAmount: '0.5000000' }, /^minAmount: cannot exceed maxAmount/],
      ['wallet_limit', { ...limit, minAmount: null }, /^limit: at least one/],
      ['claimable_balance', { ...balance, status: 'lost' }, /^status: /],
      ['claimable_balance', { ...balance, amount: '0.0000000' }, /^amount: must be positive/],
      ['movement_confirmation', { ...confirmation, status: 'maybe' }, /^status: /],
      ['movement_confirmation', { ...confirmation, attempts: 0 }, /positive number of attempts/],
      ['movement_confirmation', { ...confirmation, horizon: undefined }, /needs a movementId, a horizon/],
    ]
    for (const [kind, data, error] of cases) {
      const dst = new MemoryStore()
      await expect(loadTenant({ store: dst, source: sealed([{ kind, data }]) }), `${kind} ${JSON.stringify(data)}`).rejects.toThrow(error)
      expect(await dst.listDiscoveryRules(T)).toEqual([])
      expect(await dst.listWalletLimits({ tenantId: T })).toEqual([])
      expect(await dst.listClaimableBalances({ tenantId: T })).toEqual([])
    }
    // The same rows, as written, load; a confirmation still needs its movement in the dump.
    const dst = new MemoryStore()
    await loadTenant({ store: dst, source: sealed([{ kind: 'discovery_rule', data: rule }, { kind: 'wallet_limit', data: limit }, { kind: 'claimable_balance', data: balance }]) })
    expect((await dst.listDiscoveryRules(T)).map((r) => [r.sponsor, r.lastRunAt])).toEqual([[B, null]])
    expect((await dst.listWalletLimits({ tenantId: T })).map((l) => [l.minAmount?.toString(), l.maxAmount])).toEqual([['1.0000000', null]])
    expect((await dst.listClaimableBalances({ tenantId: T })).map((c) => c.amount.toString())).toEqual(['5.0000000'])
    await expect(loadTenant({ store: new MemoryStore(), source: sealed([{ kind: 'movement_confirmation', data: confirmation }]) }))
      .rejects.toThrow(/refers to movement "m1", which is not earlier in the dump/)
  })

  // About 15 seconds of work, and more on a busy machine: twice the package timeout.
  it('streams 50,000 movements page by page', async () => {
    const src = new MemoryStore()
    const batch = Array.from({ length: 50_000 }, (_, i) => ({
      tenantId: T,
      network: 'testnet',
      source: 'horizon',
      externalId: `bulk-${i}`,
      account: A,
      direction: 'credit' as const,
      kind: 'transfer' as const,
      amount: Money.parse('1', NATIVE),
      ledger: 100 + i,
      occurredAt: new Date('2026-10-01T00:00:00Z'),
    }))
    await src.transaction((tx) => tx.insertMovements(batch))

    const dst = new MemoryStore()
    const summary = await loadTenant({ store: dst, source: dumpTenant({ store: src, tenantId: T, pageSize: 500 }) })
    expect(summary.counts.movement).toBe(50_000)
  }, 60_000)
})
