import { describe, expect, it } from 'vitest'
import {
  Money,
  RpcTokenEventsSource,
  contractAsset,
  encodeAccountId,
  encodeContractAddress,
  muxedAddress,
} from '../src/index.js'
import type { GetEventsParams, GetEventsResult, GetHealthResult, RpcEvent, StellarRpcLike, TokenConfig } from '../src/index.js'
import { UnknownEventError, normalizeTokenEvents } from '../src/sources/events/normalize.js'
import type { NormalizeEventContext, RawContractEvent } from '../src/sources/events/normalize.js'

const A = encodeAccountId(new Uint8Array(32).fill(0x0a))
const B = encodeAccountId(new Uint8Array(32).fill(0x0b))
const ADMIN = encodeAccountId(new Uint8Array(32).fill(0x0c))
const TOKEN_ID = encodeContractAddress(new Uint8Array(32).fill(0x70))
const TOKEN = contractAsset(TOKEN_ID)
const OCCURRED = new Date('2026-11-18T10:00:00Z')

// ─── normalizeTokenEvents ───────────────────────────────────────────────────

const ctx: NormalizeEventContext = { tenantId: 't1', network: 'testnet', source: 'rpc', account: A, assetId: TOKEN, decimals: 7 }

function raw(topics: string[], extra: Partial<RawContractEvent> = {}): RawContractEvent {
  return { id: '0000429496729600-0000000001', contractId: TOKEN_ID, topics, amount: 1_000n, ledger: 100, txHash: 'ab'.repeat(32), occurredAt: OCCURRED, ...extra }
}

describe('normalizeTokenEvents', () => {
  it('turns a transfer into the watched side, with the other party as counterparty', () => {
    const [debit] = normalizeTokenEvents([raw(['transfer', A, B])], ctx)
    expect(debit).toEqual({
      tenantId: 't1',
      network: 'testnet',
      source: 'rpc',
      externalId: '0000429496729600-0000000001:debit',
      account: A,
      direction: 'debit',
      kind: 'transfer',
      amount: Money.fromRaw(1_000n, TOKEN, 7),
      counterparty: B,
      muxedId: null,
      memo: null,
      ledger: 100,
      txHash: 'ab'.repeat(32),
      operationId: null,
      occurredAt: OCCURRED,
      enrichment: 'complete',
    })
    const [credit] = normalizeTokenEvents([raw(['transfer', B, A], { toMuxedId: 9n })], ctx)
    expect(credit).toMatchObject({ direction: 'credit', counterparty: B, muxedId: 9n, externalId: '0000429496729600-0000000001:credit' })
  })

  it('emits both sides of a transfer to oneself and nothing for other accounts', () => {
    const both = normalizeTokenEvents([raw(['transfer', A, A], { toMuxedId: 4n })], ctx)
    expect(both.map((m) => [m.direction, m.muxedId])).toEqual([['debit', null], ['credit', 4n]])
    expect(normalizeTokenEvents([raw(['transfer', B, ADMIN])], ctx)).toEqual([])
  })

  it('records an amount as its magnitude, the direction carrying the sign', () => {
    const [m] = normalizeTokenEvents([raw(['transfer', B, A], { amount: -250n, toMuxedId: null })], ctx)
    expect(m!.amount.raw).toBe(250n)
    expect(m!.muxedId).toBeNull()
  })

  it('credits a three-topic mint with the admin as counterparty', () => {
    expect(normalizeTokenEvents([raw(['mint', ADMIN, A])], ctx)).toEqual([
      expect.objectContaining({ direction: 'credit', kind: 'mint', counterparty: ADMIN, externalId: '0000429496729600-0000000001:credit' }),
    ])
    expect(normalizeTokenEvents([raw(['mint', ADMIN, B])], ctx)).toEqual([])
  })

  it('debits a burn with no counterparty, and ignores another account’s burn', () => {
    expect(normalizeTokenEvents([raw(['burn', A])], ctx)).toEqual([
      expect.objectContaining({ direction: 'debit', kind: 'burn', counterparty: null, muxedId: null }),
    ])
    expect(normalizeTokenEvents([raw(['burn', B])], ctx)).toEqual([])
  })

  it('debits a three-topic clawback with the admin as counterparty', () => {
    expect(normalizeTokenEvents([raw(['clawback', ADMIN, A], { toMuxedId: 3n })], ctx)).toEqual([
      expect.objectContaining({ direction: 'debit', kind: 'clawback', counterparty: ADMIN, muxedId: null }),
    ])
    expect(normalizeTokenEvents([raw(['clawback', ADMIN, B])], ctx)).toEqual([])
  })

  it.each([
    [['transfer', A], 'transfer event 0000429496729600-0000000001 missing from/to topics'],
    [['transfer'], 'transfer event 0000429496729600-0000000001 missing from/to topics'],
    [['mint'], 'mint event 0000429496729600-0000000001 missing to topic'],
    [['burn'], 'burn event 0000429496729600-0000000001 missing from topic'],
    [['clawback'], 'clawback event 0000429496729600-0000000001 missing from topic'],
    [['approve', A, B], 'Unrecognised contract event kind "approve" in event 0000429496729600-0000000001. Known kinds: transfer, mint, burn, clawback.'],
    [[], 'Unrecognised contract event kind undefined in event 0000429496729600-0000000001. Known kinds: transfer, mint, burn, clawback.'],
  ])('refuses %j instead of dropping it', (topics, message) => {
    const event = raw(topics)
    const failure = (() => {
      try {
        normalizeTokenEvents([raw(['transfer', A, B]), event], ctx)
      } catch (err) {
        return err
      }
      return null
    })()
    expect(failure).toBeInstanceOf(UnknownEventError)
    expect(failure).toMatchObject({ code: 'UNKNOWN_EVENT', name: 'UnknownEventError', message, event })
  })
})

// ─── RpcTokenEventsSource over hand-built XDR events ────────────────────────

const u32 = (v: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(v)
  return b
}
const padded = (bytes: Buffer) => Buffer.concat([u32(bytes.length), bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)])
const symbol = (s: string) => Buffer.concat([u32(15), padded(Buffer.from(s, 'ascii'))]).toString('base64')
const string = (s: string) => Buffer.concat([u32(14), padded(Buffer.from(s, 'utf8'))]).toString('base64')
const account = (key: number) => Buffer.concat([u32(18), u32(0), Buffer.alloc(32, key)]).toString('base64')
const muxed = (id: bigint, key: number) => {
  const idBytes = Buffer.alloc(8)
  idBytes.writeBigUInt64BE(id)
  return Buffer.concat([u32(18), u32(2), idBytes, Buffer.alloc(32, key)]).toString('base64')
}
const i128 = (v: bigint) => {
  const b = Buffer.alloc(20)
  b.writeUInt32BE(10, 0)
  b.writeBigUInt64BE(v, 12)
  return b.toString('base64')
}

const TOPIC_A = account(0x0a)
const TOPIC_B = account(0x0b)
const TOPIC_ADMIN = account(0x0c)

function eventId(ledger: number, n: number): string {
  return `${(BigInt(ledger) << 32n) + BigInt(n)}-${String(n).padStart(10, '0')}`
}

function rpcEvent(ledger: number, n: number, topic: string[], extra: Partial<RpcEvent> = {}): RpcEvent {
  return {
    id: eventId(ledger, n),
    type: 'contract',
    ledger,
    ledgerClosedAt: OCCURRED.toISOString(),
    contractId: TOKEN_ID,
    txHash: 'cd'.repeat(32),
    transactionIndex: 1,
    operationIndex: 0,
    topic,
    value: i128(500n),
    ...extra,
  }
}

class ScriptedRpc implements StellarRpcLike {
  readonly requests: GetEventsParams[] = []
  constructor(
    private readonly result: Partial<GetEventsResult>,
    private readonly health: Partial<GetHealthResult> = {},
  ) {}
  async getHealth(): Promise<GetHealthResult> {
    return { status: 'healthy', latestLedger: 200, oldestLedger: 10, ledgerRetentionWindow: 190, ...this.health }
  }
  async getEvents(params: GetEventsParams): Promise<GetEventsResult> {
    this.requests.push(params)
    return { events: [], cursor: null, ...this.result }
  }
}

const TOKEN_CONFIG: TokenConfig = { id: TOKEN_ID, decimals: 7 }

function source(client: StellarRpcLike, extra: { tokens?: TokenConfig[]; onWarning?: (m: string) => void; source?: string } = {}) {
  return new RpcTokenEventsSource({ client, network: 'testnet', tokens: extra.tokens ?? [TOKEN_CONFIG], ...(extra.onWarning ? { onWarning: extra.onWarning } : {}), ...(extra.source ? { source: extra.source } : {}) })
}

const pull = (s: RpcTokenEventsSource, extra: { cursor?: string | null; limit?: number; account?: string } = {}) =>
  s.pull({ tenantId: 't1', account: extra.account ?? A, cursor: extra.cursor ?? null, limit: extra.limit ?? 10 })

describe('RpcTokenEventsSource construction', () => {
  it('refuses bad token ids, decimals and too many tokens', () => {
    const client = new ScriptedRpc({})
    expect(() => source(client, { tokens: [{ id: 'not-a-contract', decimals: 7 }] })).toThrow('invalid token contract id: not-a-contract')
    for (const decimals of [-1, 19, 1.5]) {
      expect(() => source(client, { tokens: [{ id: TOKEN_ID, decimals }] })).toThrow(`invalid decimals for ${TOKEN_ID}: ${decimals}`)
    }
    expect(
      () => new RpcTokenEventsSource({ client, network: 'testnet', tokens: [TOKEN_CONFIG, { id: encodeContractAddress(new Uint8Array(32).fill(1)), decimals: 7 }], maxTokens: 1 }),
    ).toThrow('too many tokens: at most 1 per RPC source')
  })

  it('has nothing to pull without tokens and does not call RPC', async () => {
    const client = new ScriptedRpc({})
    expect(await pull(source(client, { tokens: [] }), { cursor: 'kept' })).toEqual({ movements: [], cursor: 'kept', caughtUp: true })
    expect(client.requests).toEqual([])
  })
})

describe('RpcTokenEventsSource.pull', () => {
  it('starts at the earliest token history floor within RPC retention, five contracts per filter', async () => {
    const tokens = Array.from({ length: 6 }, (_, i) => ({ id: encodeContractAddress(new Uint8Array(32).fill(i + 1)), decimals: 7, historyStartLedger: 50 + i }))
    const client = new ScriptedRpc({})
    await pull(source(client, { tokens }))
    expect(client.requests[0]).toMatchObject({ startLedger: 50, xdrFormat: 'base64', pagination: { limit: 10 } })
    expect(client.requests[0]!.filters!.map((f) => f.contractIds!.length)).toEqual([5, 1])
    expect(client.requests[0]!.filters![0]!.topics).toHaveLength(5)

    const floorBelowRetention = new ScriptedRpc({})
    await pull(source(floorBelowRetention, { tokens: [{ ...TOKEN_CONFIG, historyStartLedger: 3 }] }))
    expect(floorBelowRetention.requests[0]!.startLedger).toBe(10)
  })

  it('continues from a cursor without a start ledger', async () => {
    const client = new ScriptedRpc({ cursor: eventId(160, 0) })
    const cursor = eventId(150, 2)
    const result = await pull(source(client), { cursor })
    expect(client.requests[0]).not.toHaveProperty('startLedger')
    expect(client.requests[0]!.pagination).toEqual({ cursor, limit: 10 })
    // An empty page moves on to RPC's own cursor; ledger 160 is still short of the tip.
    expect(result).toEqual({ movements: [], cursor: eventId(160, 0), caughtUp: false })
  })

  it('refuses a cursor that is not an RPC event id', async () => {
    await expect(pull(source(new ScriptedRpc({})), { cursor: 'abc' })).rejects.toThrow('invalid RPC cursor: abc')
  })

  it('skips other contracts, unrelated events and other accounts, moving the cursor past them', async () => {
    const other = encodeContractAddress(new Uint8Array(32).fill(0x99))
    const events = [
      rpcEvent(150, 1, [symbol('transfer'), TOPIC_A, TOPIC_B], { contractId: other }),
      rpcEvent(150, 2, [symbol('approve'), TOPIC_A, TOPIC_B]),
      rpcEvent(150, 3, []),
      rpcEvent(150, 4, [symbol('transfer'), TOPIC_B, TOPIC_ADMIN], { value: 'AAAAAQ==' }),
      rpcEvent(150, 5, [symbol('transfer'), TOPIC_B, TOPIC_A]),
      rpcEvent(150, 6, [symbol('burn'), TOPIC_B]),
    ]
    const client = new ScriptedRpc({ events, cursor: 'rpc-cursor', latestLedger: 150 })
    const result = await pull(source(client, { source: 'soroban' }))
    expect(result.movements).toEqual([
      expect.objectContaining({ direction: 'credit', kind: 'transfer', counterparty: B, account: A, source: 'soroban', externalId: `${eventId(150, 5)}:credit` }),
    ])
    expect(result.movements[0]!.amount.raw).toBe(500n)
    expect(result.cursor).toBe(eventId(150, 6))
    expect(result.caughtUp).toBe(true)
  })

  it('reads muxed topics as their base account, for the request account too', async () => {
    const events = [rpcEvent(150, 1, [symbol('transfer'), muxed(7n, 0x0a), muxed(8n, 0x0b)])]
    const result = await pull(source(new ScriptedRpc({ events })), { account: muxedAddress(A, 7n) })
    expect(result.movements).toEqual([expect.objectContaining({ direction: 'debit', account: A, counterparty: B })])
    // RPC's tip comes from getHealth when the page does not say: 150 < 200.
    expect(result.caughtUp).toBe(false)
  })

  it('stops at the page limit and never splits the two sides of a transfer', async () => {
    const events = [
      rpcEvent(150, 1, [symbol('mint'), TOPIC_ADMIN, TOPIC_A]),
      rpcEvent(150, 2, [symbol('transfer'), TOPIC_B, TOPIC_A]),
    ]
    const limited = await pull(source(new ScriptedRpc({ events, cursor: 'rpc-cursor' })), { limit: 1 })
    expect(limited.movements.map((m) => m.kind)).toEqual(['mint'])
    expect(limited.cursor).toBe(eventId(150, 1))

    // A transfer to oneself is two movements: both or neither go into the page.
    const withSelf = [rpcEvent(150, 1, [symbol('mint'), TOPIC_ADMIN, TOPIC_A]), rpcEvent(150, 2, [symbol('transfer'), TOPIC_A, TOPIC_A])]
    const split = await pull(source(new ScriptedRpc({ events: withSelf, cursor: 'rpc-cursor' })), { limit: 2 })
    expect(split.movements.map((m) => m.kind)).toEqual(['mint'])
    expect(split.cursor).toBe(eventId(150, 1))
    const whole = await pull(source(new ScriptedRpc({ events: withSelf })), { limit: 3 })
    expect(whole.movements.map((m) => `${m.kind}:${m.direction}`)).toEqual(['mint:credit', 'transfer:credit', 'transfer:debit'])
  })

  it('sorts the page by external id', async () => {
    const events = [
      rpcEvent(150, 2, [symbol('transfer'), TOPIC_A, TOPIC_B]),
      rpcEvent(150, 1, [symbol('burn'), TOPIC_A]),
    ]
    const result = await pull(source(new ScriptedRpc({ events })))
    expect(result.movements.map((m) => m.externalId)).toEqual([`${eventId(150, 1)}:debit`, `${eventId(150, 2)}:debit`])
  })

  it('warns once per token about SAC transfers and skips them, even without a warning handler', async () => {
    const asset = string(`USDC:${ADMIN}`)
    const events = [
      rpcEvent(150, 1, [symbol('transfer'), TOPIC_B, TOPIC_A, asset]),
      rpcEvent(150, 2, [symbol('transfer'), TOPIC_A, TOPIC_B, asset]),
    ]
    const warnings: string[] = []
    const result = await pull(source(new ScriptedRpc({ events }), { onWarning: (m) => warnings.push(m) }))
    expect(result.movements).toEqual([])
    expect(result.cursor).toBe(eventId(150, 2))
    expect(warnings).toEqual([`transfer events for ${TOKEN_ID} include a SEP-11 asset topic; Horizon records these`])

    expect((await pull(source(new ScriptedRpc({ events })))).movements).toEqual([])
  })

  it.each([
    ['a transfer with a 4th topic that is not an asset', [symbol('transfer'), TOPIC_B, TOPIC_A, symbol('extra')], 'transfer event has an unreadable 4th topic: extra'],
    ['a transfer without its second address', [symbol('transfer'), TOPIC_A], 'transfer event is missing an address topic'],
    ['a transfer whose second topic is not an address', [symbol('transfer'), TOPIC_A, symbol('nobody')], 'event has an unreadable address topic: nobody'],
    ['a transfer whose first topic is not an address', [symbol('transfer'), symbol('nobody'), TOPIC_A], 'event has an unreadable address topic: nobody'],
  ])('fails closed on %s', async (_label, topic, message) => {
    const result = pull(source(new ScriptedRpc({ events: [rpcEvent(150, 1, topic)] })))
    await expect(result).rejects.toBeInstanceOf(UnknownEventError)
    await expect(pull(source(new ScriptedRpc({ events: [rpcEvent(150, 1, topic)] })))).rejects.toThrow(message)
  })
})

// ─── The cursor never passes an event that was not ingested ─────────────────

/** Pages like RPC: at most `limit` events after the cursor, and a cursor at the last one returned. */
class PagedRpc implements StellarRpcLike {
  constructor(
    private readonly events: readonly RpcEvent[],
    private readonly tip: number,
  ) {}
  async getHealth(): Promise<GetHealthResult> {
    return { status: 'healthy', latestLedger: this.tip, oldestLedger: 10, ledgerRetentionWindow: 190 }
  }
  async getEvents(params: GetEventsParams): Promise<GetEventsResult> {
    const cursor = params.pagination?.cursor
    const page = this.events.filter((e) => cursor === undefined || e.id > cursor).slice(0, params.pagination?.limit ?? 100)
    return { events: page, cursor: page.at(-1)?.id ?? cursor ?? null, latestLedger: this.tip }
  }
}

describe('RpcTokenEventsSource cursor', () => {
  it('returns a transfer to oneself whole when it alone is more than the page limit', async () => {
    const events = [
      rpcEvent(150, 1, [symbol('transfer'), TOPIC_A, TOPIC_A]),
      rpcEvent(150, 2, [symbol('mint'), TOPIC_ADMIN, TOPIC_A]),
    ]
    // RPC's own cursor points past the whole page.
    const result = await pull(source(new ScriptedRpc({ events, cursor: eventId(150, 2), latestLedger: 150 })), { limit: 1 })
    expect(result.movements.map((m) => `${m.kind}:${m.direction}`)).toEqual(['transfer:credit', 'transfer:debit'])
    expect(result.cursor).toBe(eventId(150, 1))
    // The mint is still to be read, even though its ledger is the tip.
    expect(result.caughtUp).toBe(false)
  })

  it('is not caught up when RPC returned a full page', async () => {
    const events = [rpcEvent(150, 1, [symbol('transfer'), TOPIC_B, TOPIC_ADMIN]), rpcEvent(150, 2, [symbol('transfer'), TOPIC_B, TOPIC_ADMIN])]
    const full = await pull(source(new ScriptedRpc({ events, cursor: eventId(150, 2), latestLedger: 150 })), { limit: 2 })
    expect(full).toEqual({ movements: [], cursor: eventId(150, 2), caughtUp: false })
    const short = await pull(source(new ScriptedRpc({ events, cursor: eventId(150, 2), latestLedger: 150 })), { limit: 3 })
    expect(short).toEqual({ movements: [], cursor: eventId(150, 2), caughtUp: true })
  })

  it.each([1, 2, 3, 4, 5, 10])('reads every movement exactly once with a page limit of %i', async (limit) => {
    const events = [
      rpcEvent(150, 1, [symbol('transfer'), TOPIC_A, TOPIC_A]),
      rpcEvent(150, 2, [symbol('transfer'), TOPIC_B, TOPIC_ADMIN]),
      rpcEvent(150, 3, [symbol('mint'), TOPIC_ADMIN, TOPIC_A]),
      rpcEvent(150, 4, [symbol('transfer'), TOPIC_A, TOPIC_A]),
      rpcEvent(150, 5, [symbol('approve'), TOPIC_A, TOPIC_B]),
      rpcEvent(150, 6, [symbol('transfer'), TOPIC_A, TOPIC_A]),
      rpcEvent(150, 7, [symbol('burn'), TOPIC_A]),
      rpcEvent(150, 8, [symbol('transfer'), TOPIC_B, TOPIC_A]),
    ]
    const s = source(new PagedRpc(events, 150))
    const seen: string[] = []
    let cursor: string | null = null
    for (let round = 0; ; round++) {
      expect(round).toBeLessThan(50)
      const page = await pull(s, { cursor, limit })
      seen.push(...page.movements.map((m) => m.externalId))
      if (page.caughtUp) break
      expect(page.movements.length > 0 || page.cursor !== cursor).toBe(true)
      cursor = page.cursor
    }
    const all = (await pull(source(new PagedRpc(events, 150)), { limit: 100 })).movements.map((m) => m.externalId)
    expect(all).toHaveLength(9)
    expect(seen.sort()).toEqual([...all].sort())
  })
})

// ─── SAC supply events and events between other accounts ────────────────────

describe('RpcTokenEventsSource SAC supply events', () => {
  const asset = string(`USDC:${ADMIN}`)
  /** A protocol 23 claimable-balance address (ScAddress type 3), which the decoder does not read. */
  const balance = Buffer.concat([u32(18), u32(3), u32(0), Buffer.alloc(32, 0x0d)]).toString('base64')

  it.each([
    ['a CAP-67 mint', [symbol('mint'), TOPIC_A, asset]],
    ['a CAP-46-6 mint', [symbol('mint'), TOPIC_ADMIN, TOPIC_A, asset]],
    ['a burn', [symbol('burn'), TOPIC_A, asset]],
    ['a CAP-67 clawback', [symbol('clawback'), TOPIC_A, asset]],
    ['a CAP-46-6 clawback', [symbol('clawback'), TOPIC_ADMIN, TOPIC_A, asset]],
    ['a transfer to a claimable balance', [symbol('transfer'), TOPIC_A, balance, asset]],
  ])('skips %s with a trailing asset topic, warning once, and reads on', async (_label, topic) => {
    const events = [rpcEvent(150, 1, topic), rpcEvent(150, 2, [symbol('transfer'), TOPIC_B, TOPIC_A])]
    const warnings: string[] = []
    const result = await pull(source(new ScriptedRpc({ events, latestLedger: 150 }), { onWarning: (m) => warnings.push(m) }))
    expect(result.movements).toEqual([expect.objectContaining({ kind: 'transfer', direction: 'credit', externalId: `${eventId(150, 2)}:credit` })])
    expect(result.cursor).toBe(eventId(150, 2))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(new RegExp(`^\\w+ events for ${TOKEN_ID} include a SEP-11 asset topic; Horizon records these$`))
  })

  it('skips an event between other accounts even when one of its topics cannot be read', async () => {
    const events = [
      rpcEvent(150, 1, [symbol('transfer'), TOPIC_B, balance, asset]),
      rpcEvent(150, 2, [symbol('transfer'), TOPIC_B, balance]),
      rpcEvent(150, 3, [symbol('mint'), balance]),
      rpcEvent(150, 4, [symbol('burn'), TOPIC_B, asset]),
      rpcEvent(150, 5, [symbol('transfer'), TOPIC_B, TOPIC_A]),
    ]
    const result = await pull(source(new ScriptedRpc({ events, latestLedger: 150 })))
    expect(result.movements.map((m) => m.externalId)).toEqual([`${eventId(150, 5)}:credit`])
    expect(result.cursor).toBe(eventId(150, 5))
  })

  it.each([
    ['a SEP-41 transfer to an address it cannot read', [symbol('transfer'), TOPIC_A, balance], /unreadable address topic/],
    ['a burn with a 3rd topic that is not an asset', [symbol('burn'), TOPIC_A, symbol('extra')], /unreadable address topic: extra/],
    ['a mint with a 4th topic that is not an asset', [symbol('mint'), TOPIC_ADMIN, TOPIC_A, symbol('extra')], /mint event has an unreadable 4th topic: extra/],
  ])('still fails closed on %s for the watched account', async (_label, topic, message) => {
    await expect(pull(source(new ScriptedRpc({ events: [rpcEvent(150, 1, topic)] })))).rejects.toThrow(message)
  })
})
