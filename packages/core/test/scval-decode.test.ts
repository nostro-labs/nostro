import { describe, expect, it } from 'vitest'
import {
  ScValDecodeError,
  decodeAmount,
  decodeScVal,
  decodeTopic,
  decodeTopics,
  encodeAccountId,
  encodeContractId,
  encodeMuxedId,
  isSep11AssetTopic,
  ledgerOfEventId,
} from '../src/index.js'

// ─── A tiny XDR ScVal writer ────────────────────────────────────────────────

const u32 = (v: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(v >>> 0)
  return b
}
const u64 = (v: bigint) => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64BE(v)
  return b
}
const i64 = (v: bigint) => {
  const b = Buffer.alloc(8)
  b.writeBigInt64BE(v)
  return b
}
const padded = (bytes: Buffer) => Buffer.concat([u32(bytes.length), bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)])

const sc = {
  bool: (v: boolean) => Buffer.concat([u32(0), u32(v ? 1 : 0)]),
  void: () => u32(1),
  error: (type: number, code: number) => Buffer.concat([u32(2), u32(type), u32(code)]),
  u32: (v: number) => Buffer.concat([u32(3), u32(v)]),
  i32: (v: number) => Buffer.concat([u32(4), u32(v)]),
  u64: (v: bigint) => Buffer.concat([u32(5), u64(v)]),
  i64: (v: bigint) => Buffer.concat([u32(6), i64(v)]),
  timepoint: (v: number) => Buffer.concat([u32(7), u32(v)]),
  duration: (v: number) => Buffer.concat([u32(8), u32(v)]),
  u128: (hi: bigint, lo: bigint) => Buffer.concat([u32(9), u64(hi), u64(lo)]),
  i128: (hi: bigint, lo: bigint) => Buffer.concat([u32(10), i64(hi), u64(lo)]),
  u256: () => Buffer.concat([u32(11), Buffer.alloc(32, 1)]),
  i256: () => Buffer.concat([u32(12), Buffer.alloc(32, 2)]),
  bytes: (hex: string) => Buffer.concat([u32(13), padded(Buffer.from(hex, 'hex'))]),
  string: (s: string) => Buffer.concat([u32(14), padded(Buffer.from(s, 'utf8'))]),
  symbol: (s: string) => Buffer.concat([u32(15), padded(Buffer.from(s, 'ascii'))]),
  vec: (items: Buffer[] | null) =>
    items === null ? Buffer.concat([u32(16), u32(0)]) : Buffer.concat([u32(16), u32(1), u32(items.length), ...items]),
  map: (entries: [Buffer, Buffer][] | null) =>
    entries === null
      ? Buffer.concat([u32(17), u32(0)])
      : Buffer.concat([u32(17), u32(1), u32(entries.length), ...entries.flat()]),
  account: (key: Buffer) => Buffer.concat([u32(18), u32(0), key]),
  contract: (hash: Buffer) => Buffer.concat([u32(18), u32(1), hash]),
  muxed: (id: bigint, key: Buffer) => Buffer.concat([u32(18), u32(2), u64(id), key]),
}

const b64 = (b: Buffer) => b.toString('base64')
const decode = (b: Buffer) => decodeScVal(b64(b))
const KEY = Buffer.alloc(32, 0x44)
const HASH = Buffer.alloc(32, 0x55)

describe('decodeScVal', () => {
  it('reads every scalar type the token events use', () => {
    expect(decode(sc.bool(true))).toEqual({ type: 'bool', value: true })
    expect(decode(sc.bool(false))).toEqual({ type: 'bool', value: false })
    expect(decode(sc.void())).toEqual({ type: 'void' })
    expect(decode(sc.error(1, 7))).toEqual({ type: 'number', value: 0n })
    expect(decode(sc.u32(4_000_000_000))).toEqual({ type: 'number', value: 4_000_000_000n })
    expect(decode(sc.i32(-2))).toEqual({ type: 'number', value: -2n })
    expect(decode(sc.i32(2_147_483_647))).toEqual({ type: 'number', value: 2_147_483_647n })
    expect(decode(sc.u64((1n << 64n) - 1n))).toEqual({ type: 'number', value: (1n << 64n) - 1n })
    expect(decode(sc.i64(-9n))).toEqual({ type: 'number', value: -9n })
    expect(decode(sc.timepoint(1_700_000_000))).toEqual({ type: 'number', value: 1_700_000_000n })
    expect(decode(sc.duration(60))).toEqual({ type: 'number', value: 60n })
    expect(decode(sc.u128(1n, 2n))).toEqual({ type: 'number', value: (1n << 64n) + 2n })
    expect(decode(sc.i128(-1n, (1n << 64n) - 5n))).toEqual({ type: 'number', value: -5n })
    expect(decode(sc.u256())).toEqual({ type: 'bytes', value: '' })
    expect(decode(sc.i256())).toEqual({ type: 'bytes', value: '' })
  })

  it('reads bytes, strings and symbols with XDR padding', () => {
    expect(decode(sc.bytes('deadbeef01'))).toEqual({ type: 'bytes', value: 'deadbeef01' })
    expect(decode(sc.string('héllo'))).toEqual({ type: 'string', value: 'héllo' })
    expect(decode(sc.symbol('transfer'))).toEqual({ type: 'symbol', value: 'transfer' })
  })

  it('reads vecs and maps, present or absent', () => {
    expect(decode(sc.vec([sc.u32(1), sc.symbol('x')]))).toEqual({
      type: 'vec',
      value: [{ type: 'number', value: 1n }, { type: 'symbol', value: 'x' }],
    })
    expect(decode(sc.vec(null))).toEqual({ type: 'vec', value: [] })
    expect(decode(sc.map([[sc.symbol('k'), sc.bool(true)]]))).toEqual({
      type: 'map',
      value: [{ key: { type: 'symbol', value: 'k' }, value: { type: 'bool', value: true } }],
    })
    expect(decode(sc.map(null))).toEqual({ type: 'map', value: [] })
  })

  it('reads account, contract and muxed addresses as strkeys', () => {
    expect(decode(sc.account(KEY))).toEqual({ type: 'address', value: encodeAccountId(KEY) })
    expect(decode(sc.contract(HASH))).toEqual({ type: 'address', value: encodeContractId(HASH) })
    expect(decode(sc.muxed(77n, KEY))).toEqual({ type: 'address', value: encodeMuxedId(KEY, 77n) })
  })

  it('fails closed on anything it cannot read', () => {
    const fails = (value: string, message: string | RegExp) => {
      expect(() => decodeScVal(value)).toThrow(ScValDecodeError)
      expect(() => decodeScVal(value)).toThrow(message)
    }
    fails('', 'expected a base64 XDR value')
    fails('   ', 'expected a base64 XDR value')
    fails(42 as unknown as string, 'expected a base64 XDR value')
    fails('@@not base64@@', 'invalid base64 XDR value')
    fails(b64(u32(3)), 'truncated XDR value')
    fails(b64(Buffer.concat([u32(14), u32(10), Buffer.from('abc')])), 'truncated XDR value')
    fails(b64(u32(99)), 'unsupported ScVal type 99')
    fails(b64(Buffer.concat([u32(18), u32(3), KEY])), 'unsupported ScAddress type 3')
    fails(b64(Buffer.concat([u32(16), u32(1), u32(10_001)])), 'unreasonable ScVec length')
    fails(b64(Buffer.concat([u32(17), u32(1), u32(10_001)])), 'unreasonable ScMap length')
  })

  it('accepts surrounding whitespace in the base64', () => {
    expect(decodeScVal(` ${b64(sc.u32(5))}\n`)).toEqual({ type: 'number', value: 5n })
  })
})

describe('decodeTopic', () => {
  it('renders each topic type in the form the normaliser compares', () => {
    expect(decodeTopic(b64(sc.symbol('mint')))).toBe('mint')
    expect(decodeTopic(b64(sc.string('USDC:GA...')))).toBe('USDC:GA...')
    expect(decodeTopic(b64(sc.account(KEY)))).toBe(encodeAccountId(KEY))
    expect(decodeTopic(b64(sc.bytes('00ff')))).toBe('0x00ff')
    expect(decodeTopic(b64(sc.i128(0n, 9n)))).toBe('9')
    expect(decodeTopics([b64(sc.symbol('burn')), b64(sc.contract(HASH))])).toEqual(['burn', encodeContractId(HASH)])
  })

  it('refuses a topic that is a bool, void, vec or map', () => {
    for (const value of [sc.bool(true), sc.void(), sc.vec([]), sc.map([])]) {
      expect(() => decodeTopic(b64(value))).toThrow(/^unsupported topic ScVal (bool|void|vec|map)$/)
    }
  })
})

describe('decodeAmount', () => {
  it('reads a bare i128 amount', () => {
    expect(decodeAmount(b64(sc.i128(0n, 1_000n)))).toEqual({ amount: 1_000n, toMuxedId: null })
  })

  it('reads a CAP-67 map with a u64 to_muxed_id and ignores other keys', () => {
    const value = sc.map([
      [sc.symbol('amount'), sc.i128(0n, 250n)],
      [sc.symbol('extra'), sc.u32(1)],
      [sc.u32(7), sc.u32(8)],
      [sc.string('to_muxed_id'), sc.u64(99n)],
    ])
    expect(decodeAmount(b64(value))).toEqual({ amount: 250n, toMuxedId: 99n })
  })

  it('leaves out a to_muxed_id that is a hash or text memo or out of range', () => {
    for (const memo of [sc.bytes('ab'.repeat(32)), sc.string('invoice 7'), sc.i64(-1n), sc.u128(1n, 0n)]) {
      const value = sc.map([[sc.symbol('amount'), sc.i128(0n, 1n)], [sc.symbol('to_muxed_id'), memo]])
      expect(decodeAmount(b64(value))).toEqual({ amount: 1n, toMuxedId: null })
    }
  })

  it('refuses a value that is not an amount', () => {
    expect(() => decodeAmount(b64(sc.symbol('x')))).toThrow('event value is not an i128 or a map')
    expect(() => decodeAmount(b64(sc.map([[sc.symbol('to_muxed_id'), sc.u64(1n)]])))).toThrow(
      'event map is missing the amount field',
    )
    expect(() => decodeAmount(b64(sc.map([[sc.symbol('amount'), sc.string('5')]])))).toThrow(
      'event amount is a string, not an integer',
    )
    expect(() => decodeAmount(b64(sc.i128(-1n, (1n << 64n) - 1n)))).toThrow('event amount is negative')
  })
})

describe('event id helpers', () => {
  it('reads the ledger out of a toid event id', () => {
    const toid = (123_456n << 32n) + 5n
    expect(ledgerOfEventId(`${toid}-0000000001`)).toBe(123_456)
    expect(ledgerOfEventId(String(toid))).toBe(123_456)
  })

  it('returns null for an id without a usable ledger', () => {
    expect(ledgerOfEventId('')).toBeNull()
    expect(ledgerOfEventId('abc-1')).toBeNull()
    expect(ledgerOfEventId('5-1')).toBeNull()
    expect(ledgerOfEventId(`${1n << 90n}-1`)).toBeNull()
  })

  it('recognises SEP-11 asset topics only', () => {
    expect(isSep11AssetTopic('native')).toBe(true)
    expect(isSep11AssetTopic(`USDC:${encodeAccountId(KEY)}`)).toBe(true)
    expect(isSep11AssetTopic(`usdc:${encodeAccountId(KEY)}`)).toBe(false)
    expect(isSep11AssetTopic('USDC')).toBe(false)
    expect(isSep11AssetTopic(encodeAccountId(KEY))).toBe(false)
  })
})
