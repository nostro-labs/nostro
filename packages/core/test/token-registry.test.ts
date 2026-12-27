import { describe, expect, it } from 'vitest'
import {
  MemoryStore,
  Money,
  NATIVE,
  NETWORK_PASSPHRASES,
  UnregisteredTokenError,
  asset,
  canonicalAssetOf,
  contractAsset,
  contractIdOf,
  encodeContractAddress,
  registerMovementsTokens,
  registerToken,
  resolveAssetForAmount,
} from '../src/index.js'
import type { AssetId, NewMovement } from '../src/index.js'

const CIRCLE = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const CIRCLE_USDC_SAC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'
const USDC = asset('USDC', CIRCLE)
const TOKEN_ID = encodeContractAddress(new Uint8Array(32).fill(0xb0))
const TOKEN = contractAsset(TOKEN_ID)
const OTHER_ID = encodeContractAddress(new Uint8Array(32).fill(0xd0))
const OTHER = contractAsset(OTHER_ID)
const ACCOUNT = `G${'A'.repeat(55)}`
const PUBLIC = NETWORK_PASSPHRASES.public!

function movement(amount: Money, n: number): NewMovement {
  return {
    tenantId: 't',
    network: 'public',
    source: 'rpc',
    externalId: `m-${n}`,
    account: ACCOUNT,
    direction: 'credit',
    kind: 'transfer',
    amount,
    ledger: n,
    occurredAt: new Date('2026-10-01T00:00:00Z'),
  }
}

describe('registerToken', () => {
  it('registers XLM once with seven decimals', async () => {
    const store = new MemoryStore()
    expect(await registerToken(NATIVE, { store, network: 'public' })).toBe(true)
    expect(await registerToken(NATIVE, { store, network: 'public' })).toBe(false)
    expect(await store.getTokenRegistration('public', NATIVE)).toMatchObject({ asset: NATIVE, decimals: 7, canonicalAsset: null })
  })

  it('registers a classic asset with its SAC alias pointing back at it', async () => {
    const store = new MemoryStore()
    expect(await registerToken(USDC, { store, network: 'public', passphrase: PUBLIC })).toBe(true)
    expect(await store.getTokenRegistration('public', USDC)).toMatchObject({ contractId: CIRCLE_USDC_SAC, decimals: 7, canonicalAsset: null })
    expect(await store.getTokenRegistration('public', contractAsset(CIRCLE_USDC_SAC))).toMatchObject({
      canonicalAsset: USDC,
      contractId: CIRCLE_USDC_SAC,
      decimals: 7,
    })
    // Registering again only refreshes the rows.
    expect(await registerToken(USDC, { store, network: 'public', passphrase: PUBLIC })).toBe(false)
  })

  it('registers a classic asset without a SAC alias when the passphrase is unknown', async () => {
    for (const passphrase of [undefined, null]) {
      const store = new MemoryStore()
      expect(await registerToken(USDC, { store, network: 'public', ...(passphrase === undefined ? {} : { passphrase }) })).toBe(true)
      expect(await store.getTokenRegistration('public', USDC)).toMatchObject({ contractId: null, decimals: 7 })
      expect(await store.getTokenRegistration('public', contractAsset(CIRCLE_USDC_SAC))).toBeNull()
    }
  })

  it('registers a contract token only with declared decimals, keyed by either id form', async () => {
    const store = new MemoryStore()
    expect(await registerToken(TOKEN, { store, network: 'public' })).toBe(false)
    expect(await store.getTokenRegistration('public', TOKEN)).toBeNull()

    expect(await registerToken(TOKEN, { store, network: 'public', contractDecimals: { [TOKEN]: 18 } })).toBe(true)
    expect(await store.getTokenRegistration('public', TOKEN)).toMatchObject({ contractId: TOKEN_ID, decimals: 18, canonicalAsset: null })
    // The first registration wins: other decimals later change nothing.
    expect(await registerToken(TOKEN, { store, network: 'public', contractDecimals: { [TOKEN]: 6 } })).toBe(false)
    expect((await store.getTokenRegistration('public', TOKEN))!.decimals).toBe(18)

    expect(await registerToken(OTHER, { store, network: 'public', contractDecimals: { [OTHER_ID]: 6 } })).toBe(true)
    expect((await store.getTokenRegistration('public', OTHER))!.decimals).toBe(6)
  })

  it('registers each distinct asset the movements name and counts the new ones', async () => {
    const store = new MemoryStore()
    const movements = [
      movement(Money.parse('1', NATIVE), 1),
      movement(Money.parse('2', USDC), 2),
      movement(Money.parse('3', USDC), 3),
      movement(Money.parse('4', TOKEN, 18), 4),
      movement(Money.parse('5', OTHER, 6), 5),
    ]
    const options = { store, network: 'public', passphrase: PUBLIC, contractDecimals: { [TOKEN]: 18 } }
    expect(await registerMovementsTokens(movements, options)).toBe(3)
    expect(await registerMovementsTokens(movements, options)).toBe(0)
    expect(await store.getTokenRegistration('public', OTHER)).toBeNull()
  })
})

describe('canonicalAssetOf', () => {
  it('maps a SAC alias to its classic asset and leaves everything else alone', async () => {
    const store = new MemoryStore()
    await registerToken(USDC, { store, network: 'public', passphrase: PUBLIC })
    await registerToken(TOKEN, { store, network: 'public', contractDecimals: { [TOKEN]: 18 } })
    expect(await canonicalAssetOf(store, 'public', contractAsset(CIRCLE_USDC_SAC))).toBe(USDC)
    expect(await canonicalAssetOf(store, 'public', USDC)).toBe(USDC)
    expect(await canonicalAssetOf(store, 'public', NATIVE)).toBe(NATIVE)
    expect(await canonicalAssetOf(store, 'public', TOKEN)).toBe(TOKEN)
    expect(await canonicalAssetOf(store, 'public', OTHER)).toBe(OTHER)
    expect(await canonicalAssetOf(store, 'testnet', contractAsset(CIRCLE_USDC_SAC))).toBe(contractAsset(CIRCLE_USDC_SAC))
  })
})

describe('resolveAssetForAmount', () => {
  async function registered(entries: { network: string; asset: AssetId; decimals: number; canonicalAsset?: AssetId }[]) {
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      for (const e of entries) {
        await tx.upsertTokenRegistration({ network: e.network, asset: e.asset, decimals: e.decimals, contractId: e.asset.slice('contract:'.length), ...(e.canonicalAsset === undefined ? {} : { canonicalAsset: e.canonicalAsset }) })
      }
    })
    return store
  }

  it('reads XLM in its usual spellings and classic assets with seven decimals', async () => {
    const store = new MemoryStore()
    for (const raw of [undefined, 'native', 'XLM', 'xlm']) {
      expect(await resolveAssetForAmount(store, raw)).toEqual({ asset: NATIVE, decimals: 7 })
    }
    expect(await resolveAssetForAmount(store, `USDC:${CIRCLE}`)).toEqual({ asset: USDC, decimals: 7 })
  })

  it('resolves a bare or prefixed contract id against the registry', async () => {
    const store = await registered([{ network: 'public', asset: TOKEN, decimals: 18 }])
    expect(await resolveAssetForAmount(store, TOKEN_ID, 'public')).toEqual({ asset: TOKEN, decimals: 18 })
    expect(await resolveAssetForAmount(store, TOKEN, 'public')).toEqual({ asset: TOKEN, decimals: 18 })
  })

  it('without a network, uses the one registration or several that agree', async () => {
    const one = await registered([{ network: 'public', asset: TOKEN, decimals: 18 }])
    expect(await resolveAssetForAmount(one, TOKEN_ID)).toEqual({ asset: TOKEN, decimals: 18 })

    const agreeing = await registered([
      { network: 'public', asset: TOKEN, decimals: 18 },
      { network: 'testnet', asset: TOKEN, decimals: 18 },
    ])
    expect(await resolveAssetForAmount(agreeing, TOKEN)).toEqual({ asset: TOKEN, decimals: 18 })

    const sac = contractAsset(contractIdOf(USDC, PUBLIC)!)
    const aliases = await registered([
      { network: 'public', asset: sac, decimals: 7, canonicalAsset: USDC },
      { network: 'testnet', asset: sac, decimals: 7, canonicalAsset: USDC },
    ])
    expect(await resolveAssetForAmount(aliases, sac)).toEqual({ asset: USDC, decimals: 7 })
  })

  it('without a network, refuses registrations that disagree on decimals or canonical asset', async () => {
    const decimals = await registered([
      { network: 'public', asset: TOKEN, decimals: 18 },
      { network: 'testnet', asset: TOKEN, decimals: 6 },
    ])
    await expect(resolveAssetForAmount(decimals, TOKEN)).rejects.toThrow(UnregisteredTokenError)

    const canonical = await registered([
      { network: 'public', asset: TOKEN, decimals: 7, canonicalAsset: USDC },
      { network: 'testnet', asset: TOKEN, decimals: 7 },
    ])
    await expect(resolveAssetForAmount(canonical, TOKEN)).rejects.toThrow(UnregisteredTokenError)
  })

  it('names the command to run for an unregistered token, with the network when known', async () => {
    const store = new MemoryStore()
    const withNetwork = await resolveAssetForAmount(store, TOKEN_ID, 'testnet').catch((e: unknown) => e)
    expect(withNetwork).toBeInstanceOf(UnregisteredTokenError)
    expect(withNetwork).toMatchObject({
      code: 'UNREGISTERED_TOKEN',
      name: 'UnregisteredTokenError',
      asset: TOKEN,
      network: 'testnet',
      message: `Contract token ${TOKEN} is not registered; run "nostro token add ${TOKEN_ID} --network testnet" first.`,
    })
    await expect(resolveAssetForAmount(store, TOKEN)).rejects.toThrow(
      `Contract token ${TOKEN} is not registered; run "nostro token add ${TOKEN_ID}" first.`,
    )
    expect(new UnregisteredTokenError(USDC, null).message).toBe(
      `Contract token ${USDC} is not registered; run "nostro token add ${USDC}" first.`,
    )
  })
})
