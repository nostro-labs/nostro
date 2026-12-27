import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  StellarRpcClient,
  StellarRpcError,
  encodeAccountId,
  encodeContractAddress,
  readTokenBalance,
  readTokenDecimals,
  readTokenMetadata,
  readTokenName,
  readTokenSymbol,
} from '../src/index.js'

const CONTRACT_HASH = Buffer.alloc(32, 0x11)
const CONTRACT = encodeContractAddress(CONTRACT_HASH)
const HOLDER_KEY = Buffer.alloc(32, 0x22)
const HOLDER = encodeAccountId(HOLDER_KEY)
const OTHER_CONTRACT_HASH = Buffer.alloc(32, 0x33)
const OTHER_CONTRACT = encodeContractAddress(OTHER_CONTRACT_HASH)

// ─── SCVal builders for simulated return values ─────────────────────────────

function int32(value: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeInt32BE(value)
  return b
}

function scU32(value: number): string {
  const b = Buffer.alloc(8)
  b.writeInt32BE(3, 0)
  b.writeUInt32BE(value, 4)
  return b.toString('base64')
}

function scI32(value: number): string {
  const b = Buffer.alloc(8)
  b.writeInt32BE(4, 0)
  b.writeInt32BE(value, 4)
  return b.toString('base64')
}

function scStringLike(tag: number, text: string): string {
  const bytes = Buffer.from(text, 'utf8')
  const pad = (4 - (bytes.length % 4)) % 4
  return Buffer.concat([int32(tag), int32(bytes.length), bytes, Buffer.alloc(pad)]).toString('base64')
}

function scI128(value: bigint): string {
  const b = Buffer.alloc(20)
  b.writeInt32BE(10, 0)
  b.writeBigInt64BE(value >> 64n, 4)
  b.writeBigUInt64BE(value & ((1n << 64n) - 1n), 12)
  return b.toString('base64')
}

// ─── Envelope reader: what the client actually sends ────────────────────────

interface SentCall {
  readonly contractHash: Buffer
  readonly method: string
  readonly args: readonly Buffer[]
  readonly raw: Buffer
}

/** Offset of the contract address type inside the unsigned envelope. */
const CONTRACT_ADDRESS_OFFSET = 4 + 4 + 32 + 4 + 8 + 4 + 4 + 4 + 4 + 4 + 4

function readEnvelope(base64: string): SentCall {
  const raw = Buffer.from(base64, 'base64')
  expect(raw.readInt32BE(0)).toBe(2) // ENVELOPE_TYPE_TX
  expect(raw.readInt32BE(4 + 4 + 32 + 4 + 8 + 4 + 4 + 4 + 4)).toBe(24) // invoke_host_function
  expect(raw.readInt32BE(CONTRACT_ADDRESS_OFFSET)).toBe(1) // SC_ADDRESS_TYPE_CONTRACT
  const contractHash = raw.subarray(CONTRACT_ADDRESS_OFFSET + 4, CONTRACT_ADDRESS_OFFSET + 36)
  let at = CONTRACT_ADDRESS_OFFSET + 36
  const length = raw.readInt32BE(at)
  at += 4
  const method = raw.subarray(at, at + length).toString('ascii')
  at += length + ((4 - (length % 4)) % 4)
  const argc = raw.readInt32BE(at)
  at += 4
  const args: Buffer[] = []
  for (let i = 0; i < argc; i++) {
    // Only SCV_ADDRESS arguments are ever sent: tag, address type, then the key.
    expect(raw.readInt32BE(at)).toBe(18)
    const addressType = raw.readInt32BE(at + 4)
    const size = addressType === 0 ? 4 + 4 + 4 + 32 : 4 + 4 + 32
    args.push(raw.subarray(at, at + size))
    at += size
  }
  // auth, Transaction.ext and signatures are all empty.
  expect(raw.subarray(at)).toEqual(Buffer.alloc(12))
  return { contractHash, method, args, raw }
}

type Reply = { result?: unknown; error?: { code: number; message: string } }

function rpcClient(reply: (call: SentCall) => Reply) {
  const calls: SentCall[] = []
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { method: string; params: { transaction: string } }
    expect(body.method).toBe('simulateTransaction')
    const call = readEnvelope(body.params.transaction)
    calls.push(call)
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...reply(call) }), { status: 200 })
  })
  const client = new StellarRpcClient({ url: 'https://rpc.test', fetch: fetch as unknown as typeof globalThis.fetch })
  return { client, calls }
}

function returning(xdr: string | undefined): Reply {
  return { result: { results: [xdr === undefined ? {} : { xdr }] } }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('token metadata over simulateTransaction', () => {
  it('reads decimals, symbol and name in one round and sends unsigned envelopes', async () => {
    const { client, calls } = rpcClient((call) => {
      if (call.method === 'decimals') return returning(scU32(7))
      if (call.method === 'symbol') return returning(scStringLike(14, 'USDC'))
      return returning(scStringLike(14, 'USD Coin'))
    })
    const meta = await readTokenMetadata({ client, contractId: CONTRACT })
    expect(meta).toEqual({ contractId: CONTRACT, decimals: 7, symbol: 'USDC', name: 'USD Coin' })
    expect(calls.map((c) => c.method).sort()).toEqual(['decimals', 'name', 'symbol'])
    for (const call of calls) {
      expect(call.contractHash).toEqual(CONTRACT_HASH)
      expect(call.args).toEqual([])
    }
  })

  it('accepts decimals returned as an i32 and the 0 and 38 edges', async () => {
    for (const [xdr, expected] of [[scI32(6), 6], [scU32(0), 0], [scU32(38), 38]] as const) {
      const { client } = rpcClient(() => returning(xdr))
      expect(await readTokenDecimals({ client, contractId: CONTRACT })).toBe(expected)
    }
  })

  it.each([
    ['a negative i32', scI32(-1)],
    ['more than 38 places', scU32(39)],
    ['a value of the wrong type', scStringLike(14, '7')],
    ['a truncated value', Buffer.from([0, 0, 0, 3]).toString('base64')],
    ['an empty xdr', ''],
  ])('refuses decimals() that returns %s', async (_label, xdr) => {
    const { client } = rpcClient(() => returning(xdr))
    await expect(readTokenDecimals({ client, contractId: CONTRACT })).rejects.toThrow(
      `${CONTRACT} did not return a usable decimals() value.`,
    )
  })

  it('refuses decimals() when the simulation returns no result entry', async () => {
    for (const result of [{}, { results: [] }, { results: [{}] }]) {
      const { client } = rpcClient(() => ({ result }))
      await expect(readTokenDecimals({ client, contractId: CONTRACT })).rejects.toThrow('did not return a usable decimals()')
    }
  })

  it('decodes symbol and name from string, symbol and bytes values', async () => {
    const cases = [
      [scStringLike(15, 'XLM'), 'XLM'],
      [scStringLike(13, 'EURC'), 'EURC'],
      [scStringLike(14, 'Lumens of Stellar'), 'Lumens of Stellar'],
      [scStringLike(14, ''), ''],
    ] as const
    for (const [xdr, expected] of cases) {
      const { client, calls } = rpcClient(() => returning(xdr))
      expect(await readTokenSymbol({ client, contractId: CONTRACT })).toBe(expected)
      expect(await readTokenName({ client, contractId: CONTRACT })).toBe(expected)
      expect(calls.map((c) => c.method)).toEqual(['symbol', 'name'])
    }
  })

  it('falls back to an empty display string for unreadable symbol and name values', async () => {
    const negativeLength = Buffer.concat([int32(14), int32(-4)]).toString('base64')
    const overlong = Buffer.concat([int32(14), int32(64), Buffer.from('short')]).toString('base64')
    const unreadable = [undefined, '', scU32(5), Buffer.from([0, 0, 0, 14]).toString('base64'), negativeLength, overlong]
    for (const xdr of unreadable) {
      const { client } = rpcClient(() => returning(xdr))
      expect(await readTokenSymbol({ client, contractId: CONTRACT })).toBe('')
      expect(await readTokenName({ client, contractId: CONTRACT })).toBe('')
    }
  })

  it('reads the balance of a G... account as an i128', async () => {
    const big = (1n << 70n) + 12_345n
    const { client, calls } = rpcClient(() => returning(scI128(big)))
    expect(await readTokenBalance({ client, contractId: CONTRACT, address: HOLDER })).toBe(big)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe('balance')
    const [arg] = calls[0]!.args
    expect(arg!.readInt32BE(4)).toBe(0) // SC_ADDRESS_TYPE_ACCOUNT
    expect(arg!.readInt32BE(8)).toBe(0) // PUBLIC_KEY_TYPE_ED25519
    expect(arg!.subarray(12)).toEqual(HOLDER_KEY)
  })

  it('reads the balance of a C... contract holder and a negative i128', async () => {
    const { client, calls } = rpcClient(() => returning(scI128(-5n)))
    expect(await readTokenBalance({ client, contractId: CONTRACT, address: OTHER_CONTRACT })).toBe(-5n)
    const [arg] = calls[0]!.args
    expect(arg!.readInt32BE(4)).toBe(1) // SC_ADDRESS_TYPE_CONTRACT
    expect(arg!.subarray(8)).toEqual(OTHER_CONTRACT_HASH)
  })

  it('reads a missing, short or mistyped balance as zero', async () => {
    const shortI128 = Buffer.concat([int32(10), Buffer.alloc(8)]).toString('base64')
    const u64Sized = Buffer.concat([int32(5), Buffer.alloc(16, 0x01)]).toString('base64')
    for (const xdr of [undefined, '', shortI128, u64Sized]) {
      const { client } = rpcClient(() => returning(xdr))
      expect(await readTokenBalance({ client, contractId: CONTRACT, address: HOLDER })).toBe(0n)
    }
  })

  it('refuses a balance holder that is not a G... or C... address', async () => {
    const { client, calls } = rpcClient(() => returning(scI128(1n)))
    await expect(readTokenBalance({ client, contractId: CONTRACT, address: 'not-an-address' })).rejects.toThrow(
      '"not-an-address" is not a valid Stellar G... or C... address.',
    )
    expect(calls).toHaveLength(0)
  })

  it('refuses a contract id that is not a C... address before calling RPC', async () => {
    const { client, calls } = rpcClient(() => returning(scU32(7)))
    await expect(readTokenDecimals({ client, contractId: HOLDER })).rejects.toThrow(
      `${JSON.stringify(HOLDER)} is not a contract address.`,
    )
    await expect(readTokenMetadata({ client, contractId: 'CBAD' })).rejects.toThrow('"CBAD" is not a contract address.')
    expect(calls).toHaveLength(0)
  })

  it('reports a simulation error with the method and contract', async () => {
    const { client } = rpcClient(() => ({ result: { error: 'HostError: Error(Contract, #2)' } }))
    await expect(readTokenSymbol({ client, contractId: CONTRACT })).rejects.toThrow(
      `simulating symbol() on ${CONTRACT} failed: HostError: Error(Contract, #2)`,
    )
  })

  it('surfaces a JSON-RPC error from the server as a StellarRpcError', async () => {
    const { client } = rpcClient(() => ({ error: { code: -32602, message: 'invalid transaction' } }))
    const failure = readTokenName({ client, contractId: CONTRACT })
    await expect(failure).rejects.toBeInstanceOf(StellarRpcError)
    await expect(readTokenName({ client, contractId: CONTRACT })).rejects.toThrow('Stellar RPC error -32602: invalid transaction')
  })
})
