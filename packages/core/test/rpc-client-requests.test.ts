import { afterEach, describe, expect, it, vi } from 'vitest'
import { StellarRpcClient, StellarRpcError } from '../src/index.js'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers })
}

/** A client whose fetch answers from a script and records each JSON-RPC request body. */
function scripted(...replies: Response[]) {
  const sent: { method: string; params: Record<string, unknown> }[] = []
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> })
    const next = replies.shift()
    if (next === undefined) throw new Error('no scripted reply left')
    return next
  })
  const client = new StellarRpcClient({ url: 'https://rpc.test', fetch: fetch as unknown as typeof globalThis.fetch, maxRetries: 2 })
  return { client, sent, fetch }
}

describe('StellarRpcClient.getEvents request validation', () => {
  it.each([
    ['a cursor with an end ledger', { endLedger: 9, pagination: { cursor: 'c' } }, 'cursor cannot be combined with startLedger or endLedger'],
    ['a zero limit', { pagination: { limit: 0 } }, 'pagination.limit must be an integer from 1 to 10000'],
    ['a fractional limit', { pagination: { limit: 1.5 } }, 'pagination.limit must be an integer from 1 to 10000'],
    ['a limit over 10000', { pagination: { limit: 10_001 } }, 'pagination.limit must be an integer from 1 to 10000'],
    ['six filters', { filters: Array.from({ length: 6 }, () => ({ type: 'contract' as const })) }, 'at most 5 event filters are allowed per request'],
    ['six contract ids in one filter', { filters: [{ contractIds: ['1', '2', '3', '4', '5', '6'] }] }, 'at most 5 contract ids are allowed per filter'],
    ['six topic filters', { filters: [{ topics: Array.from({ length: 6 }, () => ['*']) }] }, 'at most 5 topic filters are allowed per event filter'],
  ])('refuses %s before sending anything', async (_label, params, message) => {
    const { client, fetch } = scripted()
    const failure = client.getEvents(params)
    await expect(failure).rejects.toBeInstanceOf(StellarRpcError)
    await expect(client.getEvents(params)).rejects.toThrow(`Stellar RPC error -32602: ${message}`)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sends only the parameters that were given, and the requested xdr format', async () => {
    const filters = [{ type: 'contract' as const, contractIds: ['C1', 'C2', 'C3', 'C4', 'C5'], topics: [['*'], ['*', '**']] }]
    const { client, sent } = scripted(
      json({ result: { events: [], cursor: 'next', latestLedger: 200, oldestLedger: 100 } }),
      json({ result: { cursor: null } }),
    )
    expect(await client.getEvents({ startLedger: 100, endLedger: 150, filters, xdrFormat: 'json', pagination: { limit: 10_000 } })).toEqual({
      latestLedger: 200,
      oldestLedger: 100,
      events: [],
      cursor: 'next',
    })
    expect(sent[0]).toMatchObject({
      method: 'getEvents',
      params: { startLedger: 100, endLedger: 150, filters, xdrFormat: 'json', pagination: { limit: 10_000 } },
    })
    // A result without events reads as an empty page.
    expect(await client.getEvents({ filters: [{}] })).toEqual({ events: [], cursor: null })
    expect(sent[1]!.params).toEqual({ filters: [{}], xdrFormat: 'base64' })
  })

  it('drops tip and retention values that are not ledger numbers', async () => {
    for (const [latestLedger, oldestLedger] of [[0, -1], [1.5, 'x'], [2 ** 32, null]] as const) {
      const { client } = scripted(json({ result: { events: [], cursor: null, latestLedger, oldestLedger } }))
      expect(await client.getEvents({})).toEqual({ events: [], cursor: null })
    }
    const { client } = scripted(json({ result: { events: [], cursor: null, latestLedger: 0xffffffff, oldestLedger: 1 } }))
    expect(await client.getEvents({})).toEqual({ events: [], cursor: null, latestLedger: 0xffffffff, oldestLedger: 1 })
  })
})

describe('StellarRpcClient responses', () => {
  it('posts simulateTransaction as a JSON-RPC call and returns its result', async () => {
    const { client, sent } = scripted(json({ jsonrpc: '2.0', id: 1, result: { results: [{ xdr: 'AAAAAw==' }] } }))
    expect(await client.simulateTransaction({ transaction: 'AAAA' })).toEqual({ results: [{ xdr: 'AAAAAw==' }] })
    expect(sent).toEqual([{ jsonrpc: '2.0', id: 1, method: 'simulateTransaction', params: { transaction: 'AAAA' } }])
  })

  it('turns a JSON-RPC error into a StellarRpcError carrying its code', async () => {
    const { client } = scripted(json({ error: { code: -32600, message: 'bad request' } }))
    const failure = await client.getHealth().catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(StellarRpcError)
    expect(failure).toMatchObject({ rpcCode: -32600, code: 'RPC_ERROR', name: 'StellarRpcError', message: 'Stellar RPC error -32600: bad request' })
  })

  it('fails on a non-retryable HTTP status without retrying', async () => {
    const { client, fetch } = scripted(json({ message: 'nope' }, 400))
    await expect(client.getHealth()).rejects.toMatchObject({ rpcCode: 400, message: 'Stellar RPC error 400: HTTP 400' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('gives up after maxRetries server errors and reports the last status', async () => {
    const { client, fetch } = scripted(
      json({}, 503, { 'Retry-After': '0' }),
      json({}, 502, { 'Retry-After': '0' }),
      json({}, 500, { 'Retry-After': '0' }),
    )
    await expect(client.getHealth()).rejects.toMatchObject({ rpcCode: 500, message: 'Stellar RPC error 500: HTTP 500' })
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('waits one second when Retry-After is missing or unreadable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    for (const headers of [{}, { 'Retry-After': 'soon' }, { 'Retry-After': '-3' }]) {
      const { client, fetch } = scripted(json({}, 429, headers), json({ result: { status: 'healthy' } }))
      const health = client.getHealth()
      await vi.advanceTimersByTimeAsync(999)
      expect(fetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(await health).toEqual({ status: 'healthy' })
      expect(fetch).toHaveBeenCalledTimes(2)
    }
  })

  it('uses the global fetch when none is injected', async () => {
    const fetch = vi.fn(async () => json({ result: { status: 'healthy', latestLedger: 5, oldestLedger: 1, ledgerRetentionWindow: 4 } }))
    vi.stubGlobal('fetch', fetch)
    const client = new StellarRpcClient({ url: 'https://rpc.default' })
    expect(await client.getHealth()).toMatchObject({ status: 'healthy', latestLedger: 5 })
    expect(fetch).toHaveBeenCalledWith('https://rpc.default', expect.objectContaining({ method: 'POST' }))
  })
})
