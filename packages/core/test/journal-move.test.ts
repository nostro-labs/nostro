/**
 * `moveAccount()` (issue #55): moves every open balance of one account code to
 * another in one reclass entry per asset, and refuses what must not move.
 */
import { describe, expect, it } from 'vitest'
import type { JournalEntry, NewMovement, Store } from '../src/index.js'
import {
  DEFAULT_CHART,
  MemoryStore,
  Money,
  NATIVE,
  accountMovesFromEntries,
  asset,
  closePeriod,
  moveAccount,
  reconcile,
} from '../src/index.js'

const T = 'mover'
const ACCOUNT = `G${'A'.repeat(55)}`
const OUTSIDE = `G${'D'.repeat(55)}`
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)
const xlm = (v: string) => Money.parse(v, NATIVE)
const OCCURRED = new Date('2026-10-05T12:00:00Z')
const LATER = new Date('2026-10-20T00:00:00Z')

let n = 0
function payment(over: Partial<NewMovement> = {}): NewMovement {
  n += 1
  return {
    tenantId: T,
    network: 'testnet',
    source: 'horizon',
    externalId: `move-${n}`,
    account: ACCOUNT,
    direction: 'credit',
    kind: 'transfer',
    amount: usdc('10'),
    ledger: 1000 + n,
    occurredAt: OCCURRED,
    txHash: n.toString(16).padStart(64, '0'),
    ...over,
  }
}

/** Net debit-positive balance of `account` per asset. */
async function balanceOf(store: Store, account: string): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>()
  for (const e of await store.listJournalEntries({ tenantId: T })) {
    for (const l of e.lines) {
      if (l.account !== account) continue
      out.set(l.amount.asset, (out.get(l.amount.asset) ?? 0n) + (l.side === 'debit' ? l.amount.raw : -l.amount.raw))
    }
  }
  return out
}

async function reclasses(store: Store): Promise<JournalEntry[]> {
  return (await store.listJournalEntries({ tenantId: T })).filter((e) => e.kind === 'reclass')
}

/** 30 USDC and 2 XLM of unexplained receipts (credit balances), 4 USDC of suspense (a debit balance). */
async function books() {
  const store = new MemoryStore({ now: () => OCCURRED })
  await store.transaction((tx) =>
    tx.insertMovements([
      payment({ amount: usdc('30') }),
      payment({ amount: xlm('2') }),
      payment({ direction: 'debit', amount: usdc('4'), counterparty: OUTSIDE }),
    ]),
  )
  await reconcile({ store, tenantId: T })
  return store
}

describe('moveAccount', () => {
  it('moves a credit balance in every asset, one reclass entry each, dated and described as asked', async () => {
    const store = await books()
    expect(await balanceOf(store, 'liabilities:unapplied-receipts')).toEqual(new Map([[USDC, -300_000_000n], [NATIVE, -20_000_000n]]))

    const result = await moveAccount({
      store,
      tenantId: T,
      from: 'liabilities:unapplied-receipts',
      to: 'liabilities:unapplied-stellar',
      effectiveAt: LATER,
      entityId: 'acme-ltd',
    })
    expect(result).toEqual({ moved: 2, assets: [USDC, NATIVE] })

    expect(await balanceOf(store, 'liabilities:unapplied-receipts')).toEqual(new Map([[USDC, 0n], [NATIVE, 0n]]))
    expect(await balanceOf(store, 'liabilities:unapplied-stellar')).toEqual(new Map([[USDC, -300_000_000n], [NATIVE, -20_000_000n]]))

    const entries = await reclasses(store)
    expect(entries).toHaveLength(2)
    for (const e of entries) {
      expect(e).toMatchObject({
        kind: 'reclass',
        movementId: null,
        postingNo: null,
        effectiveAt: LATER,
        description: 'Account migration: liabilities:unapplied-receipts → liabilities:unapplied-stellar',
      })
      // A credit balance is moved by debiting `from` and crediting `to`.
      expect(e.lines.map((l) => [l.account, l.side, l.role, l.entityId])).toEqual([
        ['liabilities:unapplied-receipts', 'debit', 'other', 'acme-ltd'],
        ['liabilities:unapplied-stellar', 'credit', 'other', 'acme-ltd'],
      ])
    }
    expect(entries.map((e) => e.lines[0]!.amount)).toEqual([usdc('30'), xlm('2')])
  })

  it('moves a debit balance by crediting the old account, with a custom note and no entity', async () => {
    const store = await books()
    const result = await moveAccount({ store, tenantId: T, from: 'assets:suspense', to: 'assets:suspense-review', note: 'review suspense', effectiveAt: LATER })
    expect(result).toEqual({ moved: 1, assets: [USDC] })
    const [entry] = await reclasses(store)
    expect(entry!.description).toBe('review suspense')
    expect(entry!.lines.map((l) => [l.account, l.side, l.amount, l.entityId])).toEqual([
      ['assets:suspense', 'credit', usdc('4'), null],
      ['assets:suspense-review', 'debit', usdc('4'), null],
    ])
    expect(await balanceOf(store, 'assets:suspense-review')).toEqual(new Map([[USDC, 40_000_000n]]))
    // A custom note is not an account migration, so it does not rewrite later postings.
    expect(accountMovesFromEntries([entry!])).toEqual(new Map())
  })

  it('posts nothing when the balance is already zero or the account was never used', async () => {
    const store = await books()
    const from = 'liabilities:unapplied-receipts'
    expect((await moveAccount({ store, tenantId: T, from, to: 'liabilities:x', effectiveAt: LATER })).moved).toBe(2)
    const before = (await store.listJournalEntries({ tenantId: T })).length
    expect(await moveAccount({ store, tenantId: T, from, to: 'liabilities:x', effectiveAt: LATER })).toEqual({ moved: 0, assets: [] })
    expect(await moveAccount({ store, tenantId: T, from: 'liabilities:never-used', to: 'liabilities:x' })).toEqual({ moved: 0, assets: [] })
    expect((await store.listJournalEntries({ tenantId: T })).length).toBe(before)
  })

  it('dates the move now when no date is given', async () => {
    const store = await books()
    const start = Date.now()
    await moveAccount({ store, tenantId: T, from: 'assets:suspense', to: 'assets:suspense-2' })
    const [entry] = await reclasses(store)
    expect(entry!.effectiveAt.getTime()).toBeGreaterThanOrEqual(start)
    expect(entry!.effectiveAt.getTime()).toBeLessThanOrEqual(Date.now())
  })

  it('refuses a date inside a closed period, and accepts one after the close', async () => {
    const store = await books()
    const through = new Date('2026-10-10T00:00:00Z')
    await closePeriod({ store, tenantId: T, through, acceptOpen: 'unexplained money is reviewed later' })
    await expect(
      moveAccount({ store, tenantId: T, from: 'assets:suspense', to: 'assets:suspense-2', effectiveAt: through }),
    ).rejects.toThrow(
      'moveAccount: effective date 2026-10-10T00:00:00.000Z is inside the closed period (through 2026-10-10T00:00:00.000Z).',
    )
    expect(await reclasses(store)).toEqual([])
    expect((await moveAccount({ store, tenantId: T, from: 'assets:suspense', to: 'assets:suspense-2', effectiveAt: LATER })).moved).toBe(1)
  })

  it('refuses moving an account to itself and moving a cash account', async () => {
    const store = await books()
    await expect(moveAccount({ store, tenantId: T, from: 'assets:suspense', to: 'assets:suspense' })).rejects.toThrow(
      'moveAccount: "from" and "to" must be different account codes.',
    )
    await expect(
      moveAccount({ store, tenantId: T, from: `assets:stellar:testnet:${ACCOUNT}`, to: 'assets:other' }),
    ).rejects.toThrow(/is a cash account/)
    // Nor may a balance move into a cash account, by prefix or by the chart's own cash accounts.
    await expect(
      moveAccount({ store, tenantId: T, from: 'assets:suspense', to: `assets:stellar:testnet:${ACCOUNT}`, effectiveAt: LATER }),
    ).rejects.toThrow(/is a cash account/)
    await expect(
      moveAccount({ store, tenantId: T, from: 'assets:suspense', to: '1000-wallet', cashAccounts: ['1000-wallet'], effectiveAt: LATER }),
    ).rejects.toThrow(/is a cash account/)
    expect(await reclasses(store)).toEqual([])
    // A code merely listed among other cash accounts is still movable when it is neither `from` nor `to`.
    expect((await moveAccount({ store, tenantId: T, from: 'assets:suspense', to: 'assets:s2', cashAccounts: ['1000-wallet'], effectiveAt: LATER })).moved).toBe(1)
  })

  it('refuses moving into or out of a custom chart\'s cash account, found by its cash lines', async () => {
    const store = new MemoryStore({ now: () => OCCURRED })
    await store.transaction((tx) => tx.insertTenantChart({ tenantId: T, chart: { ...DEFAULT_CHART, cash: 'cash:{account}', rules: [] } }))
    await store.transaction((tx) => tx.insertMovements([payment({ amount: usdc('30') })]))
    await reconcile({ store, tenantId: T })
    const cash = `cash:${ACCOUNT}`
    const lines = (await store.listJournalEntries({ tenantId: T })).flatMap((e) => e.lines)
    expect(lines.some((l) => l.role === 'cash' && l.account === cash)).toBe(true)
    await expect(moveAccount({ store, tenantId: T, from: cash, to: 'assets:other', effectiveAt: LATER })).rejects.toThrow(/is a cash account/)
    await expect(moveAccount({ store, tenantId: T, from: 'liabilities:unapplied-receipts', to: cash, effectiveAt: LATER })).rejects.toThrow(/is a cash account/)
    expect(await reclasses(store)).toEqual([])
  })

  it('reads every page of a long journal', async () => {
    const store = new MemoryStore({ now: () => OCCURRED })
    // 501 manual entries, more than one 500-entry page.
    await store.transaction(async (tx) => {
      for (let i = 0; i < 501; i += 1) {
        await tx.postJournalEntry({
          tenantId: T,
          kind: 'manual',
          description: `deposit ${i}`,
          effectiveAt: OCCURRED,
          lines: [
            { account: 'assets:bank', role: 'other', side: 'debit', amount: usdc('1'), expectationId: null, exceptionId: null },
            { account: 'liabilities:deposits', role: 'other', side: 'credit', amount: usdc('1'), expectationId: null, exceptionId: null },
          ],
        })
      }
    })
    expect(await moveAccount({ store, tenantId: T, from: 'liabilities:deposits', to: 'liabilities:u2', effectiveAt: LATER })).toEqual({ moved: 1, assets: [USDC] })
    expect(await balanceOf(store, 'liabilities:u2')).toEqual(new Map([[USDC, -5_010_000_000n]]))
    expect(await balanceOf(store, 'liabilities:deposits')).toEqual(new Map([[USDC, 0n]]))
  })
})

describe('accountMovesFromEntries', () => {
  it('ignores entries that are not migration reclasses or lack one side', async () => {
    const store = await books()
    await moveAccount({ store, tenantId: T, from: 'assets:suspense', to: 'assets:s2', effectiveAt: LATER })
    const all = await store.listJournalEntries({ tenantId: T })
    // Initial entries are skipped; the migration reclass of a debit balance is read as from → to.
    expect(accountMovesFromEntries(all)).toEqual(new Map([['assets:suspense', 'assets:s2']]))
    const migration = all.find((e) => e.kind === 'reclass')!
    const oneSided: JournalEntry = { ...migration, lines: migration.lines.filter((l) => l.side === 'debit') }
    expect(accountMovesFromEntries([oneSided])).toEqual(new Map())
  })

  it('reads a moved credit balance, such as a liability, as from → to too', async () => {
    const store = await books()
    const from = 'liabilities:unapplied-receipts'
    const to = 'liabilities:unapplied-stellar'
    expect((await moveAccount({ store, tenantId: T, from, to, effectiveAt: LATER })).moved).toBe(2)
    const all = await store.listJournalEntries({ tenantId: T })
    expect(accountMovesFromEntries(all)).toEqual(new Map([[from, to]]))
  })

  it('reads moves of both kinds of balance from one journal', async () => {
    const store = await books()
    await moveAccount({ store, tenantId: T, from: 'assets:suspense', to: 'assets:s2', effectiveAt: LATER })
    await moveAccount({ store, tenantId: T, from: 'liabilities:unapplied-receipts', to: 'liabilities:u2', effectiveAt: LATER })
    expect(accountMovesFromEntries(await store.listJournalEntries({ tenantId: T }))).toEqual(
      new Map([['assets:suspense', 'assets:s2'], ['liabilities:unapplied-receipts', 'liabilities:u2']]),
    )
  })
})
