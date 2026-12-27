import { describe, expect, it } from 'vitest'
import {
  AssetMismatchError,
  InvalidAssetError,
  Money,
  NATIVE,
  PrecisionError,
  asset,
  contractAddressOf,
  contractAsset,
  contractIdOf,
  moneyFromJson,
  parseAsset,
  passphraseOf,
  poolAsset,
  poolIdOf,
} from '../src/index.js'

const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', ISSUER)
const POOL_ID = 'ab'.repeat(32)
const CONTRACT = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'
const PUBLIC = 'Public Global Stellar Network ; September 2015'

describe('asset id helpers', () => {
  it('reads the pool id back out of a pool share asset, and nothing out of other forms', () => {
    expect(poolIdOf(poolAsset(POOL_ID))).toBe(POOL_ID)
    expect(poolIdOf(USDC)).toBeNull()
    expect(poolIdOf(NATIVE)).toBeNull()
    expect(() => poolAsset('AB'.repeat(32))).toThrow(InvalidAssetError)
    expect(parseAsset(`pool:${POOL_ID}`)).toBe(poolAsset(POOL_ID))
  })

  it('reads the contract address back out of a contract asset only', () => {
    expect(contractAddressOf(contractAsset(CONTRACT))).toBe(CONTRACT)
    expect(contractAddressOf(USDC)).toBeNull()
    expect(contractAddressOf(NATIVE)).toBeNull()
  })

  it('knows the passphrases of the public network and testnet and no others', () => {
    expect(passphraseOf('public')).toBe(PUBLIC)
    expect(passphraseOf('testnet')).toBe('Test SDF Network ; September 2015')
    expect(passphraseOf('futurenet')).toBeNull()
    expect(passphraseOf('')).toBeNull()
  })

  it('gives a contract id for classic and contract assets, none for native, pool shares or an unreadable issuer', () => {
    // The pinned vector from the contractIdOf documentation.
    expect(contractIdOf(USDC, PUBLIC)).toBe(CONTRACT)
    expect(contractIdOf(contractAsset(CONTRACT), PUBLIC)).toBe(CONTRACT)
    expect(contractIdOf(NATIVE, PUBLIC)).toBeNull()
    expect(contractIdOf(poolAsset(POOL_ID), PUBLIC)).toBeNull()
    // Passes asset()'s shape check, but its checksum is wrong, so it names no account.
    const badChecksum = asset('USDC', `G${'A'.repeat(55)}`)
    expect(contractIdOf(badChecksum, PUBLIC)).toBeNull()
  })
})

describe('moneyFromJson', () => {
  it('takes the precision from the fraction, and none when there is no fraction', () => {
    const seven = moneyFromJson('25.0000000', USDC)
    expect(seven.decimals).toBe(7)
    expect(seven.toString()).toBe('25.0000000')
    const whole = moneyFromJson(' 25 ', USDC)
    expect(whole.decimals).toBe(0)
    expect(whole.toString()).toBe('25')
  })

  it('refuses a value that is not a string, and leaves a malformed string to Money.parse', () => {
    expect(() => moneyFromJson(25 as unknown as string, USDC)).toThrow(PrecisionError)
    expect(() => moneyFromJson(25 as unknown as string, USDC)).toThrow(/requires a decimal string, received number/)
    expect(() => moneyFromJson('2.5e3', USDC)).toThrow(PrecisionError)
  })
})

describe('mixing assets', () => {
  it('names both assets, with no issuer hint when the codes differ', () => {
    const usdc = Money.parse('1', USDC, 7)
    const xlm = Money.parse('1', NATIVE, 7)
    let err: unknown
    try {
      usdc.add(xlm)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(AssetMismatchError)
    expect((err as Error).message).toBe(`Cannot add ${USDC} and native.`)
  })
})
