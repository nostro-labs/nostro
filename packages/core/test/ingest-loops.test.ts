import { describe, expect, it } from 'vitest'
import {
  MemoryStore,
  Money,
  NATIVE,
  deliverUntilDone,
  postUntilDone,
  reconcileUntilDone,
  syncUntilCaughtUp,
} from '../src/index.js'
import type { ConfirmationResult, Movement, MovementSource, NewMovement, PullRequest, PullResult, StreamProgress } from '../src/index.js'

const T = 'acme'
const A = `G${'A'.repeat(55)}`
const B = `G${'B'.repeat(55)}`
const BROKEN = `G${'E'.repeat(55)}`
const SECRET = 's'.repeat(64)
const NOW = new Date('2026-10-22T12:00:00Z')

function movement(source: string, account: string, n: number, amount = '1'): NewMovement {
  return {
    tenantId: T,
    network: 'testnet',
    source,
    externalId: `${account}:${n}`,
    account,
    direction: 'credit',
    kind: 'transfer',
    amount: Money.parse(amount, NATIVE),
    counterparty: `G${'C'.repeat(55)}`,
    memo: null,
    ledger: 100 + n,
    occurredAt: new Date(NOW.getTime() + n * 1000),
  }
}

/** One movement per pull; an account is caught up after `pages[account]` pulls. */
class PagedSource implements MovementSource {
  readonly network = 'testnet'
  readonly requests: PullRequest[] = []
  constructor(
    readonly name: string,
    private readonly pages: Readonly<Record<string, number>>,
  ) {}
  async pull(request: PullRequest): Promise<PullResult> {
    this.requests.push(request)
    if (request.account === BROKEN) throw new Error('upstream unavailable')
    const at = request.cursor === null ? 0 : Number(request.cursor)
    const total = this.pages[request.account] ?? 0
    if (at >= total) return { movements: [], cursor: request.cursor, caughtUp: true }
    return { movements: [movement(this.name, request.account, at)], cursor: String(at + 1), caughtUp: at + 1 >= total }
  }
}

describe('syncUntilCaughtUp', () => {
  it('runs rounds until every stream is caught up, reporting each round', async () => {
    const store = new MemoryStore()
    const source = new PagedSource('paged', { [A]: 12, [B]: 3 })
    const rounds: string[][] = []
    const report = await syncUntilCaughtUp({
      store,
      tenantId: T,
      accounts: [A, B],
      sources: [source],
      onRound: async (s, streams: readonly StreamProgress[]) => {
        rounds.push(streams.map((p) => `${s.name}:${p.account === A ? 'A' : 'B'}`))
      },
    })
    expect(report.aborted).toBe(false)
    expect(rounds).toEqual([['paged:A', 'paged:B'], ['paged:A']])
    expect(report.streams).toEqual([
      { account: A, source: 'paged', inserted: 12, duplicates: 0, conflicts: 0, gaps: 0, cursor: '12', caughtUp: true, contended: false, error: null },
      { account: B, source: 'paged', inserted: 3, duplicates: 0, conflicts: 0, gaps: 0, cursor: '3', caughtUp: true, contended: false, error: null },
    ])
    expect(await store.listMovements({ tenantId: T, account: A, limit: 100 })).toHaveLength(12)
  })

  it('stops after one round when asked to, leaving the stream behind', async () => {
    const store = new MemoryStore()
    const report = await syncUntilCaughtUp({ store, tenantId: T, accounts: [A], sources: [new PagedSource('paged', { [A]: 12 })], once: true })
    expect(report.streams[0]).toMatchObject({ inserted: 10, cursor: '10', caughtUp: false })
    expect(report.aborted).toBe(false)
  })

  it('drops a failing stream from later rounds and keeps the others going', async () => {
    const store = new MemoryStore()
    const source = new PagedSource('paged', { [A]: 11 })
    const report = await syncUntilCaughtUp({ store, tenantId: T, accounts: [BROKEN, A], sources: [source], signal: new AbortController().signal, sourceRecords: false })
    expect(report.streams[0]).toMatchObject({ account: BROKEN, inserted: 0, caughtUp: false })
    expect(report.streams[0]!.error?.message).toBe('upstream unavailable')
    expect(report.streams[1]).toMatchObject({ account: A, inserted: 11, caughtUp: true, error: null })
    expect(source.requests.filter((r) => r.account === BROKEN)).toHaveLength(1)
  })

  it('syncs each source in turn', async () => {
    const store = new MemoryStore()
    const first = new PagedSource('one', { [A]: 2 })
    const second = new PagedSource('two', { [A]: 1 })
    const report = await syncUntilCaughtUp({ store, tenantId: T, accounts: [A], sources: [first, second] })
    expect(report.streams.map((s) => [s.source, s.inserted, s.caughtUp])).toEqual([['one', 2, true], ['two', 1, true]])
  })

  it('stops between rounds once the signal fires and skips the remaining sources', async () => {
    const store = new MemoryStore()
    const controller = new AbortController()
    const first = new PagedSource('one', { [A]: 25 })
    const second = new PagedSource('two', { [A]: 1 })
    const report = await syncUntilCaughtUp({
      store,
      tenantId: T,
      accounts: [A],
      sources: [first, second],
      signal: controller.signal,
      onRound: async () => controller.abort(),
    })
    expect(report.aborted).toBe(true)
    expect(report.streams).toHaveLength(1)
    // The round in progress finishes: sync() checks the signal only between pulls.
    expect(report.streams[0]).toMatchObject({ source: 'one', inserted: 10, caughtUp: false })
    expect(second.requests).toEqual([])
  })

  it('does nothing when the signal has already fired', async () => {
    const controller = new AbortController()
    controller.abort()
    const source = new PagedSource('paged', { [A]: 1 })
    const report = await syncUntilCaughtUp({ store: new MemoryStore(), tenantId: T, accounts: [A], sources: [source], signal: controller.signal })
    expect(report).toMatchObject({ aborted: true, streams: [{ account: A, inserted: 0, cursor: null }] })
    expect(source.requests).toEqual([])
  })
})

async function withMovements(count: number, amount = '1'): Promise<MemoryStore> {
  const store = new MemoryStore()
  await store.transaction((tx) => tx.insertMovements(Array.from({ length: count }, (_, i) => movement('horizon', A, i, amount))))
  return store
}

describe('reconcileUntilDone', () => {
  it('decides every pending movement over several rounds and totals the exceptions', async () => {
    const store = await withMovements(5)
    const report = await reconcileUntilDone({ store, tenantId: T, limit: 2 })
    expect(report.aborted).toBe(false)
    expect(report.decided).toBe(5)
    expect(Object.values(report.exceptions).reduce((n, v) => n + (v ?? 0), 0)).toBe(5)
    expect(report.errors.size).toBe(0)
    expect(await store.listMovements({ tenantId: T, disposition: 'pending', limit: 10 })).toEqual([])
  })

  it('returns at once, deciding nothing, when the signal has already fired', async () => {
    const store = await withMovements(2)
    const controller = new AbortController()
    controller.abort()
    expect(await reconcileUntilDone({ store, tenantId: T, signal: controller.signal })).toMatchObject({ aborted: true, decided: 0 })
    expect(await store.listMovements({ tenantId: T, disposition: 'pending', limit: 10 })).toHaveLength(2)
  })

  it('asks the confirmer once per run and leaves an unconfirmed movement waiting', async () => {
    const store = await withMovements(1, '50')
    const asked: Movement[] = []
    const confirmer = {
      horizon: 'second.horizon.test',
      async confirm(m: Movement): Promise<ConfirmationResult> {
        asked.push(m)
        return { status: 'absent', horizon: 'second.horizon.test', checkedAt: NOW, evidence: null }
      },
    }
    const report = await reconcileUntilDone({ store, tenantId: T, confirmer, confirmAbove: [{ asset: 'native', amount: '10' }], network: 'testnet' })
    expect(report).toMatchObject({ aborted: false, decided: 0 })
    expect(asked.map((m) => m.externalId)).toEqual([`${A}:0`])
    expect(await store.listMovements({ tenantId: T, disposition: 'pending', limit: 10 })).toHaveLength(1)
  })
})

describe('postUntilDone', () => {
  it('pages through the decided movements with the given limit', async () => {
    const store = await withMovements(3)
    await reconcileUntilDone({ store, tenantId: T })
    const report = await postUntilDone({ store, tenantId: T, limit: 1 })
    expect(report.aborted).toBe(false)
    expect(report.examined).toBe(3)
    expect(report.errors).toEqual([])
    expect(await postUntilDone({ store, tenantId: T })).toMatchObject({ aborted: false })
  })

  it('returns at once when the signal has already fired', async () => {
    const store = await withMovements(1)
    const controller = new AbortController()
    controller.abort()
    expect(await postUntilDone({ store, tenantId: T, signal: controller.signal })).toEqual({
      examined: 0,
      posted: { initial: 0, reclass: 0, correction: 0, conversion: 0, manual: 0, opening: 0, accrual: 0 },
      errors: [],
      aborted: true,
    })
  })
})

describe('deliverUntilDone', () => {
  async function withEvents(count: number): Promise<MemoryStore> {
    const store = new MemoryStore()
    for (let i = 0; i < count; i++) {
      await store.transaction((tx) => tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: A, detail: `e${i}` }))
    }
    return store
  }
  const receiver = (statuses: number[] = []) => {
    let posts = 0
    const fetch = (async () => {
      posts += 1
      return new Response(null, { status: statuses.shift() ?? 204 })
    }) as typeof globalThis.fetch
    return { fetch, posts: () => posts }
  }

  it('delivers round after round until nothing is left', async () => {
    const store = await withEvents(5)
    const { fetch, posts } = receiver()
    const report = await deliverUntilDone({ store, tenantId: T, url: 'https://hooks.test/n', secret: SECRET, fetch, limit: 2, now: () => NOW })
    expect(report).toEqual({ delivered: 5, failure: null, contended: false, aborted: false })
    expect(posts()).toBe(5)
  })

  it('stops at the first failure with what it delivered so far', async () => {
    const store = await withEvents(4)
    const events = await store.listEvents({ tenantId: T })
    const { fetch } = receiver([204, 204, 500])
    const report = await deliverUntilDone({ store, tenantId: T, url: 'https://hooks.test/n', secret: SECRET, fetch, limit: 2, now: () => NOW })
    expect(report).toEqual({ delivered: 2, failure: { eventId: events[2]!.id, reason: 'HTTP 500' }, contended: false, aborted: false })
  })

  it('returns at once when the signal has already fired', async () => {
    const store = await withEvents(1)
    const controller = new AbortController()
    controller.abort()
    const { fetch, posts } = receiver()
    expect(await deliverUntilDone({ store, tenantId: T, url: 'https://hooks.test/n', secret: SECRET, fetch, signal: controller.signal })).toEqual({
      delivered: 0,
      failure: null,
      contended: false,
      aborted: true,
    })
    expect(posts()).toBe(0)
  })
})
