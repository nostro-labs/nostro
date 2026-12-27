import { describe, expect, it } from 'vitest'
import {
  decodeAccountAddress,
  decodeContractAddress,
  encodeAccountId,
  encodeContractAddress,
  encodeContractId,
  encodeMuxedId,
  isValidAccountId,
  isValidClassicAccountId,
  isValidContractAddress,
  isValidMuxedAccountId,
  muxedAddress,
  parseMuxedAddress,
} from '../src/index.js'

// Reference vectors from js-stellar-base (same as test/strkey.test.ts).
const ACCOUNT = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ'
const MUXED_ID_0 = 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUQ'
const UINT64_MAX = (1n << 64n) - 1n

describe('strkey encoders', () => {
  it('encodes a key as G..., C... and M... and decodes it back to the same bytes', () => {
    const key = decodeAccountAddress(ACCOUNT)!
    expect(key).toHaveLength(32)
    expect(encodeAccountId(key)).toBe(ACCOUNT)
    expect(encodeMuxedId(key, 0n)).toBe(MUXED_ID_0)
    expect(parseMuxedAddress(encodeMuxedId(key, 42n))).toEqual({ account: ACCOUNT, id: 42n })
    expect(encodeMuxedId(key, UINT64_MAX)).toBe(muxedAddress(ACCOUNT, UINT64_MAX))

    const hash = new Uint8Array(32).map((_, i) => i * 7)
    const contract = encodeContractId(hash)
    expect(contract.startsWith('C')).toBe(true)
    expect(encodeContractAddress(hash)).toBe(contract)
    expect(decodeContractAddress(contract)).toEqual(hash)
    expect(isValidContractAddress(contract)).toBe(true)
    expect(isValidAccountId(contract)).toBe(true)
  })

  it('refuses payloads that are not 32 bytes', () => {
    const short = new Uint8Array(31)
    expect(() => encodeAccountId(short)).toThrow('an account id is 32 bytes')
    expect(() => encodeContractId(new Uint8Array(33))).toThrow('a contract id is 32 bytes')
    expect(() => encodeContractAddress(short)).toThrow('a contract id must be 32 bytes')
    expect(() => encodeMuxedId(short, 1n)).toThrow('a muxed account key is 32 bytes')
  })

  it('refuses a muxed id outside the uint64 range', () => {
    const key = decodeAccountAddress(ACCOUNT)!
    expect(() => encodeMuxedId(key, -1n)).toThrow('id must be a bigint in the uint64 range')
    expect(() => encodeMuxedId(key, UINT64_MAX + 1n)).toThrow('id must be a bigint in the uint64 range')
    expect(() => muxedAddress(ACCOUNT, -1n)).toThrow('id must be a bigint in the uint64 range')
    expect(() => muxedAddress(ACCOUNT, UINT64_MAX + 1n)).toThrow('id must be a bigint in the uint64 range')
    expect(() => muxedAddress(ACCOUNT, 1 as unknown as bigint)).toThrow('id must be a bigint in the uint64 range')
  })

  it('muxedAddress and parseMuxedAddress refuse the wrong kind of address', () => {
    expect(() => muxedAddress(MUXED_ID_0, 1n)).toThrow('account must be a valid G... account id')
    expect(() => muxedAddress('', 1n)).toThrow('account must be a valid G... account id')
    expect(() => parseMuxedAddress(ACCOUNT)).toThrow('m must be a valid M... muxed account id')
  })
})

describe('strkey validation', () => {
  it('tells classic, muxed and contract addresses apart', () => {
    const contract = encodeContractAddress(new Uint8Array(32).fill(9))
    expect([isValidClassicAccountId(ACCOUNT), isValidMuxedAccountId(ACCOUNT), isValidContractAddress(ACCOUNT)]).toEqual([true, false, false])
    expect([isValidClassicAccountId(MUXED_ID_0), isValidMuxedAccountId(MUXED_ID_0), isValidContractAddress(MUXED_ID_0)]).toEqual([false, true, false])
    expect([isValidClassicAccountId(contract), isValidMuxedAccountId(contract), isValidContractAddress(contract)]).toEqual([false, false, true])
    expect(decodeAccountAddress(contract)).toBeNull()
    expect(decodeContractAddress(ACCOUNT)).toBeNull()
  })

  it.each([
    ['an empty string', ''],
    ['a character outside the base32 alphabet', `${ACCOUNT.slice(0, -1)}1`],
    ['a character outside latin-1', `${ACCOUNT.slice(0, -1)}\u0100`],
    ['a high latin-1 character', `${ACCOUNT.slice(0, -1)}\u00c4`],
    ['non-canonical trailing bits', `${ACCOUNT}B`],
    ['a bad checksum', `${ACCOUNT.slice(0, -1)}A`],
    ['a truncated key', ACCOUNT.slice(0, -4)],
    ['an extended key', `${ACCOUNT}AAAA`],
    ['padding', `${ACCOUNT}====`],
    ['lower case', ACCOUNT.toLowerCase()],
  ])('refuses %s', (_label, value) => {
    expect(isValidAccountId(value)).toBe(false)
    expect(isValidClassicAccountId(value)).toBe(false)
    expect(decodeAccountAddress(value)).toBeNull()
  })

  it('refuses a non-string value', () => {
    expect(isValidAccountId(42 as unknown as string)).toBe(false)
    expect(isValidAccountId(null as unknown as string)).toBe(false)
    expect(decodeAccountAddress(undefined as unknown as string)).toBeNull()
  })
})
