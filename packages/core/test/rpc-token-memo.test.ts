/**
 * CAP-67 events carry the destination's memo in to_muxed_id, as a u64, bytes
 * or a string. Only the u64 form is a muxed id, and an event between two
 * other accounts must never stop a watched account's sync.
 */
import { expect, it } from 'vitest'
import type { RpcEvent, StellarRpcLike } from '../src/sources/rpc/client.js'
import { ScValDecodeError, decodeAmount } from '../src/sources/rpc/scval.js'
import { RpcTokenEventsSource } from '../src/sources/rpc/token-events-source.js'
import { encodeAccountId, encodeContractId } from '../src/strkey.js'

const u32 = (n: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}
const pad = (n: number) => Buffer.alloc((4 - (n % 4)) % 4)
const sym = (s: string) => Buffer.concat([u32(15), u32(s.length), Buffer.from(s), pad(s.length)])
const str = (s: string) => Buffer.concat([u32(14), u32(s.length), Buffer.from(s), pad(s.length)])
const bytes = (b: Buffer) => Buffer.concat([u32(13), u32(b.length), b, pad(b.length)])
const u64 = (v: bigint) => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64BE(v)
  return Buffer.concat([u32(5), b])
}
const i128 = (v: bigint) => {
  const b = Buffer.alloc(16)
  b.writeBigInt64BE(v >> 64n)
  b.writeBigUInt64BE(v & ((1n << 64n) - 1n), 8)
  return Buffer.concat([u32(10), b])
}
const map = (...entries: [Buffer, Buffer][]) => Buffer.concat([u32(17), u32(1), u32(entries.length), ...entries.flat()])
const address = (seed: number) => Buffer.concat([u32(18), u32(0), Buffer.alloc(32, seed)])
const b64 = (b: Buffer) => b.toString('base64')

it('reads only a u64 to_muxed_id as a muxed id', () => {
  expect(decodeAmount(b64(map([sym('amount'), i128(5n)], [sym('to_muxed_id'), u64(42n)])))).toEqual({ amount: 5n, toMuxedId: 42n })
  expect(decodeAmount(b64(map([sym('amount'), i128(5n)], [sym('to_muxed_id'), str('invoice 42')])))).toEqual({ amount: 5n, toMuxedId: null })
  expect(decodeAmount(b64(map([sym('amount'), i128(5n)], [sym('to_muxed_id'), bytes(Buffer.alloc(32, 1))])))).toEqual({ amount: 5n, toMuxedId: null })
})

it('refuses an amount that is not a non-negative integer', () => {
  expect(() => decodeAmount(b64(map([sym('amount'), str('5')])))).toThrow(ScValDecodeError)
  expect(() => decodeAmount(b64(i128(-5n)))).toThrow(ScValDecodeError)
})

it('skips a transfer between two other accounts without decoding its value', async () => {
  const me = encodeAccountId(new Uint8Array(32).fill(1))
  const token = encodeContractId(new Uint8Array(32).fill(9))
  const event: RpcEvent = {
    id: `${(100n << 32n).toString().padStart(19, '0')}-0000000001`,
    contractId: token,
    ledger: 100,
    txHash: 'a'.repeat(64),
    ledgerClosedAt: '2026-12-01T00:00:00Z',
    topic: [b64(sym('transfer')), b64(address(7)), b64(address(8))],
    value: b64(map([sym('amount'), str('not a number')])),
  } as RpcEvent
  const client = {
    getHealth: async () => ({ status: 'healthy', oldestLedger: 1, latestLedger: 200 }),
    getEvents: async () => ({ events: [event], cursor: event.id, latestLedger: 200 }),
  } as unknown as StellarRpcLike
  const source = new RpcTokenEventsSource({ client, tokens: [{ id: token, decimals: 7 }], network: 'test' })
  const page = await source.pull({ tenantId: 't', account: me, cursor: null, limit: 100 })
  expect(page.movements).toEqual([])
})
