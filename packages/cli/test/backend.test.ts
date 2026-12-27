import { copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AssetId, NewExpectation } from '@nostro-labs/nostro'
import { Money, NATIVE, encodeContractId, reconcile } from '@nostro-labs/nostro'
import { exceptionJson, expectationJson, movementJson } from '@nostro-labs/nostro/json'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import type { Args } from '../src/args.js'
import type { Backend } from '../src/backend.js'
import { problemError, remote, withBackend } from '../src/backend.js'
import { CliError, UsageError } from '../src/errors.js'
import type { Io } from '../src/io.js'
import { A, B, SERVE_KEY, migrated, startServe, workspace } from './helpers.js'

/** A registered SEP-41 token with 6 decimals, a registered Stellar Asset Contract for USDC, and one never registered. */
const TOKEN = 'CDPA6UK4WBQREP3JQIPZPNTG7W7M7ICX3B3JMMUKSVSUAQJ3EZ6IWWHA'
const SAC = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'
const OTHER = encodeContractId(new Uint8Array(32).fill(9))
const USDC = `USDC:${B}`
const KEY = { NOSTRO_API_KEY: SERVE_KEY }

const args = (values: Record<string, string> = {}): Args => ({ values, positionals: [], argv: [] })
const io = (cwd: string, env: Record<string, string> = {}): Io => ({
  stdout: { write: () => true },
  stderr: { write: () => true },
  env,
  cwd,
})
const xlm = (amount: string) => Money.parse(amount, NATIVE)
const usdc = (amount: string) => Money.parse(amount, USDC as never)
const expectation = (reference: string, amount: Money, extra: Partial<NewExpectation> = {}): NewExpectation => ({
  tenantId: 'default',
  reference,
  account: A,
  amount,
  ...extra,
})

/** Whatever a promise rejected with, so its class and message can both be checked. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (err) {
    return err as Error
  }
  throw new Error('expected a rejection')
}

function thrown(fn: () => unknown): Error {
  try {
    fn()
  } catch (err) {
    return err as Error
  }
  throw new Error('expected a throw')
}

/**
 * A database with INV-1 (25 XLM) overpaid by a 30 XLM credit, two unmatched credits on ledger 11,
 * an exception about the account alone, and two registered contract tokens.
 */
async function seed(): Promise<string> {
  const cwd = await migrated()
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  await store.transaction(async (tx) => {
    await tx.insertExpectation(expectation('INV-1', xlm('25')))
    const movement = (externalId: string, amount: string, memo: string, ledger: number) => ({
      tenantId: 'default',
      network: 'testnet',
      source: 'horizon',
      externalId,
      account: A,
      direction: 'credit' as const,
      kind: 'transfer' as const,
      amount: xlm(amount),
      counterparty: B,
      memo: { type: 'text' as const, value: memo },
      ledger,
      occurredAt: new Date(Date.UTC(2026, 0, ledger)),
    })
    await tx.insertMovements([movement('p-1', '30', 'INV-1', 10), movement('p-2', '7', 'nothing', 11), movement('p-3', '8', 'nothing', 11)])
    await tx.openException({ tenantId: 'default', code: 'SOURCE_GAP_DETECTED', account: A, detail: 'Horizon skipped ledgers 5 to 9' })
    await tx.upsertTokenRegistration({ network: 'testnet', asset: `contract:${TOKEN}` as AssetId, contractId: TOKEN, decimals: 6, symbol: 'TKN' })
    await tx.upsertTokenRegistration({ network: 'testnet', asset: `contract:${SAC}` as AssetId, canonicalAsset: USDC as AssetId, contractId: SAC, decimals: 7 })
  })
  await reconcile({ store, tenantId: 'default' })
  await store.close()
  return cwd
}

const local = <T>(cwd: string, fn: (backend: Backend) => Promise<T>) => withBackend(args(), io(cwd), fn)

/** The seeded database twice: one copy opened directly, one served over HTTP by `nostro serve`. */
async function pair() {
  const db = await seed()
  const apiDir = workspace()
  copyFileSync(join(db, 'nostro.db'), join(apiDir, 'nostro.db'))
  const server = await startServe(apiDir, [], { env: { NOSTRO_API_KEYS: `default:${SERVE_KEY}` } })
  const api = <T>(fn: (backend: Backend) => Promise<T>, env: Record<string, string> = KEY) =>
    withBackend(args({ api: server.address }), io(workspace(), env), fn)
  return { db, server, api, local: <T>(fn: (backend: Backend) => Promise<T>) => local(db, fn) }
}

describe('remote()', () => {
  it('is local mode without --api or NOSTRO_API_URL, and reads the URL from either', () => {
    const cwd = workspace()
    expect(remote(args(), io(cwd, KEY))).toBeUndefined()
    expect(remote(args({ api: 'https://api.example/base' }), io(cwd, { NOSTRO_API_KEY: 'k1' }))).toEqual({ url: 'https://api.example/base', key: 'k1' })
    expect(remote(args(), io(cwd, { NOSTRO_API_URL: 'http://localhost:8080', NOSTRO_API_KEY: 'k2' }))).toEqual({ url: 'http://localhost:8080/', key: 'k2' })
    expect(remote(args({ api: 'http://nostro.localhost:9' }), io(cwd, KEY))?.url).toBe('http://nostro.localhost:9/')
    expect(remote(args({ api: 'http://[::1]:9' }), io(cwd, KEY))?.url).toBe('http://[::1]:9/')
  })

  it('refuses a missing key, a bare host, another scheme, credentials and plain http to another host', () => {
    const cwd = workspace()
    for (const env of [{}, { NOSTRO_API_KEY: '' }]) {
      const err = thrown(() => remote(args({ api: 'https://api.example' }), io(cwd, env)))
      expect(err).toBeInstanceOf(CliError)
      expect(err.message).toBe('Remote mode needs NOSTRO_API_KEY; the key is never a flag.')
    }
    for (const [url, message] of [
      ['api.example', '--api must be a URL, not a bare host.'],
      ['ftp://api.example', '--api must be an http(s) URL.'],
      ['https://user:pw@api.example', '--api must not contain credentials; put the key in NOSTRO_API_KEY.'],
      ['http://api.example', 'http:// is only allowed for localhost; use https:// for a remote API.'],
    ] as const) {
      const err = thrown(() => remote(args({ api: url }), io(cwd, KEY)))
      expect(err, url).toBeInstanceOf(UsageError)
      expect(err.message, url).toBe(message)
    }
  })
})

describe('problemError()', () => {
  it('passes through anything that is not a problem document', () => {
    const plain = new Error('boom')
    expect(problemError(plain)).toBe(plain)
    expect(problemError('boom')).toBe('boom')
    expect(problemError(null)).toBeNull()
    const partial = { code: 'invalid_request', status: 400 }
    expect(problemError(partial)).toBe(partial)
  })

  it("maps the caller's mistakes to usage errors and the rest to failures, with the code", () => {
    for (const code of ['invalid_request', 'invalid_expectation', 'invalid_account', 'invalid_resolution', 'invalid_replay']) {
      const err = problemError({ code, status: 422, detail: 'bad input' }) as Error
      expect(err, code).toBeInstanceOf(UsageError)
      expect(err.message).toBe(`${code}: bad input`)
    }
    const failed = problemError({ code: 'conflict', status: 409, detail: 'taken' }) as Error
    expect(failed).toBeInstanceOf(CliError)
    expect(failed).not.toBeInstanceOf(UsageError)
    expect(failed.message).toBe('conflict: taken')
  })
})

describe('the local backend', () => {
  it('resolves assets against the token registry, and lets an unreadable asset through unchanged', async () => {
    await local(await seed(), async (b) => {
      expect(b.kind).toBe('local')
      expect(await b.resolveAsset(undefined)).toEqual({ asset: NATIVE, decimals: 7 })
      expect(await b.resolveAsset('xlm')).toEqual({ asset: NATIVE, decimals: 7 })
      expect(await b.resolveAsset(USDC)).toEqual({ asset: USDC, decimals: 7 })
      expect(await b.resolveAsset(TOKEN, 'testnet')).toEqual({ asset: `contract:${TOKEN}`, decimals: 6 })
      expect(await b.resolveAsset(`contract:${SAC}`)).toEqual({ asset: USDC, decimals: 7 })
      const unregistered = await rejection(b.resolveAsset(TOKEN, 'public'))
      expect(unregistered).toBeInstanceOf(UsageError)
      expect(unregistered.message).toBe(`Contract token contract:${TOKEN} is not registered; run "nostro token add ${TOKEN} --network public" first.`)
      const unreadable = await rejection(b.resolveAsset('USDC'))
      expect(unreadable).not.toBeInstanceOf(UsageError)
      expect(unreadable.message).toMatch(/^Invalid asset id "USDC"/)
    })
  }, 30_000)

  it('filters expectations and movements by a classic asset and amount', async () => {
    await local(await seed(), async (b) => {
      await b.createExpectation(expectation('USD-1', usdc('5')))
      await b.createExpectation(expectation('USD-2', usdc('6')))
      const found = await b.listExpectations({ tenantId: 'default', limit: 10, asset: USDC, minAmount: '5', maxAmount: '5.5' })
      expect(found.map((e) => e.reference)).toEqual(['USD-1'])
      expect(await b.listMovements({ tenantId: 'default', limit: 10, asset: USDC })).toEqual([])
      const sevens = await b.listMovements({ tenantId: 'default', limit: 10, asset: 'native', amount: '7' })
      expect(sevens.map((m) => m.externalId)).toEqual(['p-2'])
      const all = await b.listMovements({ tenantId: 'default', limit: 10 })
      expect(all.map((m) => m.externalId)).toEqual(['p-1', 'p-2', 'p-3'])
    })
  }, 30_000)

  it('reports a taken muxed id or amount suffix, an empty reason and an unknown reference as CLI errors', async () => {
    await local(await seed(), async (b) => {
      await b.createExpectation(expectation('MUX-1', xlm('1'), { muxedId: 5n }))
      const muxed = await rejection(b.createExpectation(expectation('MUX-2', xlm('2'), { muxedId: 5n })))
      expect(muxed).toBeInstanceOf(CliError)
      expect(muxed.message).toMatch(new RegExp(`^expectation_muxed_id_unique: .*muxed id 5 is already used on account ${A}$`))

      await b.createExpectation(expectation('FP-1', xlm('1'), { fingerprintSuffix: 3n }))
      const suffix = await rejection(b.createExpectation(expectation('FP-2', xlm('1'), { fingerprintSuffix: 3n })))
      expect(suffix).toBeInstanceOf(CliError)
      expect(suffix.message).toMatch(/that amount suffix is already used on this account and asset$/)

      const reason = await rejection(b.cancelExpectation('default', 'MUX-1', ' '))
      expect(reason).toBeInstanceOf(UsageError)
      expect(reason.message).toMatch(/reason/)
      expect((await b.getExpectationByReference('default', 'MUX-1'))?.status).toBe('open')

      const unknown = await rejection(b.amendExpectation('default', 'NOPE', 'typo', { amount: xlm('2') }))
      expect(unknown).toBeInstanceOf(CliError)
      expect(unknown.message).toBe('No expectation NOPE.')
    })
  }, 30_000)

  it('reads an exception that has no movement or expectation, and pages exceptions after a seq', async () => {
    await local(await seed(), async (b) => {
      const exceptions = await b.listExceptions({ tenantId: 'default', limit: 10 })
      const gap = exceptions.find((x) => x.code === 'SOURCE_GAP_DETECTED')!
      expect(await b.getException('default', gap.id)).toEqual({ exception: gap, movement: null, expectation: null })
      const over = exceptions.find((x) => x.code === 'OVERPAYMENT')!
      const detail = (await b.getException('default', over.id))!
      expect(detail.movement?.externalId).toBe('p-1')
      expect(detail.expectation?.reference).toBe('INV-1')
      const after = await b.listExceptions({ tenantId: 'default', limit: 10, afterSeq: exceptions[1]!.seq })
      expect(after.map((x) => x.seq)).toEqual(exceptions.slice(2).map((x) => x.seq))
      const empty = await rejection(b.resolveExceptions('default', [], 'row'))
      expect(empty).toBeInstanceOf(UsageError)
      expect(empty.message).toMatch(/decisions/)
    })
  }, 30_000)

  it('checks an import against the batch and the store, and writes nothing while a row conflicts', async () => {
    const cwd = await seed()
    const rows = [
      expectation('INV-1', xlm('25'), { direction: 'credit' }),
      expectation('NEW-1', xlm('2')),
      expectation('NEW-1', xlm('2')),
      expectation('INV-1', xlm('25'), { account: B }),
      expectation('INV-1', xlm('25'), { direction: 'debit' }),
      expectation('INV-1', xlm('26')),
      expectation('NEW-2', usdc('5')),
      expectation('NEW-2', xlm('5')),
    ]
    const reason = 'differs from the recorded expectation; the recorded expectation is unchanged'
    const checked = {
      created: 0,
      wouldCreate: 2,
      skipped: 2,
      conflicts: [4, 5, 6, 8].map((line) => ({ line, reference: rows[line - 1]!.reference, reason })),
      refused: [],
    }
    await local(cwd, async (b) => {
      expect(await b.importExpectations('default', rows, true)).toEqual({ dryRun: true, ...checked })
      expect(await b.importExpectations('default', rows, false)).toEqual({ dryRun: false, ...checked })
      expect(await b.getExpectationByReference('default', 'NEW-1')).toBeNull()
      expect(await b.importExpectations('default', rows.slice(0, 3), false)).toEqual({
        dryRun: false,
        created: 1,
        wouldCreate: 1,
        skipped: 2,
        conflicts: [],
        refused: [],
      })
      expect((await b.getExpectationByReference('default', 'NEW-1'))?.amount.toString()).toBe('2.0000000')
    })
  }, 30_000)
})

describe('the API backend, against nostro serve', () => {
  it('resolves assets through the token registry the server lists', async () => {
    const { server, api } = await pair()
    try {
      await api(async (b) => {
        expect(b.kind).toBe('remote')
        for (const raw of [undefined, 'native', 'xlm']) expect(await b.resolveAsset(raw)).toEqual({ asset: NATIVE, decimals: 7 })
        expect(await b.resolveAsset(USDC)).toEqual({ asset: USDC, decimals: 7 })
        expect(await b.resolveAsset(TOKEN, 'testnet')).toEqual({ asset: `contract:${TOKEN}`, decimals: 6 })
        expect(await b.resolveAsset(`contract:${SAC}`)).toEqual({ asset: USDC, decimals: 7 })
        const onPublic = await rejection(b.resolveAsset(TOKEN, 'public'))
        expect(onPublic).toBeInstanceOf(UsageError)
        expect(onPublic.message).toBe(`Contract token contract:${TOKEN} is not registered; run "nostro token add ${TOKEN} --network public" first.`)
        const never = await rejection(b.resolveAsset(OTHER))
        expect(never).toBeInstanceOf(UsageError)
        expect(never.message).toBe(`Contract token contract:${OTHER} is not registered; run "nostro token add ${OTHER}" first.`)
      })
    } finally {
      await server.stop()
    }
  }, 60_000)

  it('creates expectations with every optional field, then amends and cancels them', async () => {
    const { server, api } = await pair()
    try {
      await api(async (b) => {
        const issued = await b.createExpectation(
          expectation('API-1', xlm('12.5'), {
            muxedId: 'issue',
            payers: [B],
            dueAt: new Date('2027-01-01T00:00:00Z'),
            expiresAt: new Date('2027-02-01T00:00:00Z'),
            metadata: { po: '7' },
          }),
        )
        expect(issued).toMatchObject({ reference: 'API-1', direction: 'credit', muxedId: 1n, payers: [B], metadata: { po: '7' }, status: 'open' })
        expect(issued.dueAt?.toISOString()).toBe('2027-01-01T00:00:00.000Z')
        expect(issued.expiresAt?.toISOString()).toBe('2027-02-01T00:00:00.000Z')
        const fixed = await b.createExpectation(expectation('API-2', xlm('3'), { direction: 'debit', muxedId: 77n }))
        expect(fixed).toMatchObject({ direction: 'debit', muxedId: 77n, memo: null })
        const fingerprinted = await b.createExpectation(
          expectation('API-3', xlm('3'), { memo: { type: 'id', value: 123n } as never, fingerprintSuffix: 'allocate' }),
        )
        expect(fingerprinted.memo).toEqual({ type: 'id', value: 123n })
        expect(fingerprinted.fingerprintSuffix).toBe(1n)
        expect(fingerprinted.amount.toString()).toBe('3.0000001')

        const cleared = await b.amendExpectation('default', 'API-1', 'move to a memo', {
          muxedId: null,
          memo: { type: 'text', value: 'NEW' },
          payers: [],
          dueAt: null,
          expiresAt: null,
          metadata: {},
        })
        expect(cleared.expectation).toMatchObject({ muxedId: null, memo: { type: 'text', value: 'NEW' }, payers: [], dueAt: null, expiresAt: null, metadata: {} })
        expect(cleared.expectation.amount.toString()).toBe('12.5000000')
        expect(cleared.paid.toString()).toBe('0.0000000')
        const set = await b.amendExpectation('default', 'API-1', 'back to muxed', {
          amount: xlm('13'),
          muxedId: 78n,
          memo: null,
          payers: [B],
          dueAt: new Date('2027-03-01T00:00:00Z'),
          expiresAt: new Date('2027-04-01T00:00:00Z'),
          metadata: { a: 'b' },
        })
        expect(set.expectation).toMatchObject({ muxedId: 78n, memo: null, payers: [B], metadata: { a: 'b' } })
        expect(set.expectation.amount.toString()).toBe('13.0000000')
        expect(set.expectation.expiresAt?.toISOString()).toBe('2027-04-01T00:00:00.000Z')

        // A part-paid expectation keeps what was allocated to it when its amount changes.
        await b.createExpectation(expectation('TEN', xlm('10')))
        const unmatched = (await b.listExceptions({ tenantId: 'default', limit: 10, code: 'UNMATCHED_NO_CANDIDATE' })).find((x) => x.amount?.toString() === '7.0000000')!
        const applied = await b.resolveException('default', unmatched.id, { action: 'apply', allocations: [{ reference: 'TEN' }], note: 'part of TEN' })
        expect(applied.allocations.map((a) => a.amount.toString())).toEqual(['7.0000000'])
        expect(applied.closed.map((x) => x.id)).toEqual([unmatched.id])
        expect(applied.journalEntry?.kind).toBe('reclass')
        const paid = await b.amendExpectation('default', 'TEN', 'price rise', { amount: xlm('12') })
        expect(paid.paid.toString()).toBe('7.0000000')
        expect(paid.expectation.status).toBe('partially_paid')
        const allocations = await b.listAllocations('default', paid.expectation.id)
        expect(allocations.map((a) => a.amount.toString())).toEqual(['7.0000000'])

        const cancelled = await b.cancelExpectation('default', 'API-2', 'not needed')
        expect(cancelled.expectation.status).toBe('cancelled')
        expect(cancelled.paid.toString()).toBe('0.0000000')
        for (const attempt of [b.cancelExpectation('default', 'NOPE', 'typo'), b.amendExpectation('default', 'NOPE', 'typo', { amount: xlm('1') })]) {
          const err = await rejection(attempt)
          expect(err).toBeInstanceOf(CliError)
          expect(err.message).toBe('No expectation NOPE.')
        }
        expect(await b.getExpectation('default', randomUUID())).toBeNull()
      })
    } finally {
      await server.stop()
    }
  }, 60_000)

  it('lists the same movements as the database, newest first, by disposition and memo', async () => {
    const { server, api, local: db } = await pair()
    try {
      const filters = [
        { tenantId: 'default', limit: 2, order: 'newest' as const },
        { tenantId: 'default', limit: 10 },
        { tenantId: 'default', limit: 10, disposition: 'exception', memo: 'nothing' },
      ]
      for (const filter of filters) {
        const there = await api((b) => b.listMovements(filter))
        const here = await db((b) => b.listMovements(filter))
        expect(there.map((m) => [m.externalId, m.amount.toString()]), JSON.stringify(filter)).toEqual(here.map((m) => [m.externalId, m.amount.toString()]))
      }
      expect((await api((b) => b.listMovements(filters[0]!))).map((m) => m.externalId)).toEqual(['p-3', 'p-2'])
      const [first] = await api((b) => b.listMovements(filters[1]!))
      expect(await api((b) => b.listSourceRecords('default', first!.id))).toEqual(await db((b) => b.listSourceRecords('default', first!.id)))
    } finally {
      await server.stop()
    }
  }, 60_000)

  it('reads one exception with its movement and expectation, or with neither', async () => {
    const { server, api } = await pair()
    try {
      await api(async (b) => {
        const exceptions = await b.listExceptions({ tenantId: 'default', limit: 10, code: 'SOURCE_GAP_DETECTED' })
        expect(exceptions.map((x) => x.detail)).toEqual(['Horizon skipped ledgers 5 to 9'])
        expect(await b.getException('default', exceptions[0]!.id)).toMatchObject({ movement: null, expectation: null, exception: { code: 'SOURCE_GAP_DETECTED' } })
        const [over] = await b.listExceptions({ tenantId: 'default', limit: 10, code: 'OVERPAYMENT' })
        const detail = (await b.getException('default', over!.id))!
        expect(detail.movement?.externalId).toBe('p-1')
        expect(detail.expectation?.reference).toBe('INV-1')
        const later = await b.listExceptions({ tenantId: 'default', limit: 10, afterSeq: over!.seq })
        expect(later.map((x) => x.code)).toEqual(['UNMATCHED_NO_CANDIDATE', 'UNMATCHED_NO_CANDIDATE'])
        expect(await b.getException('default', randomUUID())).toBeNull()
      })
    } finally {
      await server.stop()
    }
  }, 60_000)

  it('checks an import as the database does on a dry run, and reports each row of a real one', async () => {
    const { server, api, local: db } = await pair()
    try {
      const rows = [
        expectation('INV-1', xlm('25'), { direction: 'credit' }),
        expectation('NEW-1', xlm('2')),
        expectation('NEW-1', xlm('2')),
        expectation('INV-1', xlm('25'), { account: B }),
        expectation('INV-1', xlm('25'), { direction: 'debit' }),
        expectation('INV-1', xlm('26')),
        expectation('NEW-2', usdc('5')),
        expectation('NEW-2', xlm('5')),
      ]
      const dry = await api((b) => b.importExpectations('default', rows, true))
      expect(dry).toEqual(await db((b) => b.importExpectations('default', rows, true)))
      expect(dry).toMatchObject({ dryRun: true, wouldCreate: 2, skipped: 2 })
      expect(dry.conflicts.map((c) => c.line)).toEqual([4, 5, 6, 8])

      const real = await api((b) =>
        b.importExpectations('default', [rows[0]!, rows[1]!, rows[5]!, expectation('BAD', xlm('1'), { account: 'GBAD' })], false),
      )
      expect(real).toEqual({
        dryRun: false,
        created: 1,
        wouldCreate: 1,
        skipped: 1,
        conflicts: [{ line: 3, reference: 'INV-1', reason: 'differs from the recorded expectation; the recorded expectation is unchanged' }],
        refused: [{ line: 4, error: 'item.account has the wrong format.' }],
      })
      expect((await api((b) => b.getExpectationByReference('default', 'NEW-1')))?.amount.toString()).toBe('2.0000000')
    } finally {
      await server.stop()
    }
  }, 60_000)

  it('resolves a batch row by row, and refuses an empty batch as a usage error', async () => {
    const { server, api } = await pair()
    try {
      await api(async (b) => {
        const exceptions = await b.listExceptions({ tenantId: 'default', limit: 10 })
        const gap = exceptions.find((x) => x.code === 'SOURCE_GAP_DETECTED')!
        const unmatched = exceptions.find((x) => x.code === 'UNMATCHED_NO_CANDIDATE')!
        const missing = randomUUID()
        const report = await b.resolveExceptions(
          'default',
          [
            { exceptionId: gap.id, decision: { action: 'close', note: 'gap refilled' } },
            { exceptionId: missing, decision: { action: 'ignore', note: 'n/a' } },
            { exceptionId: unmatched.id, decision: { action: 'ignore', note: 'a test payment' } },
          ],
          'row',
        )
        expect(report).toMatchObject({ applied: 2, errors: 1 })
        expect(report.results.map((r) => r.index)).toEqual([0, 1, 2])
        expect(report.results[0]!.result).toMatchObject({ movement: null, allocations: [], opened: null, journalEntry: null, alreadyApplied: false })
        expect(report.results[0]!.result!.closed.map((x) => [x.id, x.status, x.resolutionNote])).toEqual([[gap.id, 'resolved', 'gap refilled']])
        expect(report.results[0]).not.toHaveProperty('error')
        expect(report.results[1]).toEqual({ index: 1, exceptionId: missing, error: { code: 'not_found', detail: `No exception ${missing}.` } })
        expect(report.results[2]!.result!.movement?.disposition).toBe('ignored')

        const again = await b.resolveException('default', gap.id, { action: 'close', note: 'gap refilled' })
        expect(again.alreadyApplied).toBe(true)
        const empty = await rejection(b.resolveExceptions('default', [], 'atomic'))
        expect(empty).toBeInstanceOf(UsageError)
        expect(empty.message).toMatch(/^invalid_request: /)
      })
    } finally {
      await server.stop()
    }
  }, 60_000)

  it('exports the same journal CSV as the database, for every filter', async () => {
    const { server, api, local: db } = await pair()
    try {
      const filters = [
        { tenantId: 'default' },
        { tenantId: 'default', from: new Date('2020-01-01T00:00:00Z'), to: new Date('2100-01-01T00:00:00Z') },
        { tenantId: 'default', from: new Date('2100-01-01T00:00:00Z') },
        { tenantId: 'default', entityId: 'no-such-entity' },
        { tenantId: 'default', dimensions: ['project', 'region'] },
      ]
      const texts: string[] = []
      for (const filter of filters) {
        const there = await api((b) => b.journalCsv(filter))
        expect(there, JSON.stringify(filter)).toBe(await db((b) => b.journalCsv(filter)))
        texts.push(there)
      }
      const lines = (text: string) => text.trimEnd().split(/\r?\n/)
      expect(lines(texts[0]!).length).toBeGreaterThan(1)
      expect(texts[1]).toBe(texts[0])
      expect(lines(texts[2]!)).toEqual([lines(texts[0]!)[0]])
      expect(lines(texts[4]!)[0]).toBe(`${lines(texts[0]!)[0]},project,region`)
    } finally {
      await server.stop()
    }
  }, 60_000)

  it('reports a refused key as a CLI error from every call', async () => {
    const { server, api } = await pair()
    try {
      const wrong = { NOSTRO_API_KEY: 'w'.repeat(64) }
      const calls: ((b: Backend) => Promise<unknown>)[] = [
        (b) => b.getExpectation('default', randomUUID()),
        (b) => b.getExpectationByReference('default', 'INV-1'),
        (b) => b.getMovement('default', randomUUID()),
        (b) => b.listSourceRecords('default', randomUUID()),
        (b) => b.getException('default', randomUUID()),
        (b) => b.createExpectation(expectation('W-1', xlm('1'))),
        (b) => b.cancelExpectation('default', 'INV-1', 'no'),
        (b) => b.resolveException('default', randomUUID(), { action: 'ignore', note: 'no' }),
        (b) => b.resolveExceptions('default', [{ exceptionId: randomUUID(), decision: { action: 'ignore', note: 'no' } }], 'row'),
      ]
      for (const call of calls) {
        const err = await rejection(api(call, wrong))
        expect(err).toBeInstanceOf(CliError)
        expect(err).not.toBeInstanceOf(UsageError)
        expect(err.message).toBe('unauthorized: Send Authorization: Bearer <API key>.')
      }
    } finally {
      await server.stop()
    }
  }, 60_000)
})

/** A stand-in API on the global fetch the client uses, answering from `routes` and recording each request. */
function scriptedApi(routes: Record<string, (url: URL, body: unknown) => unknown>) {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const route = `${init?.method ?? 'GET'} ${url.pathname}`
    calls.push(`${route}${url.search}`)
    const handler = routes[route]
    if (handler === undefined) return Response.json({ status: 404, code: 'not_found', detail: route }, { status: 404 })
    return Response.json(handler(url, init?.body === undefined ? undefined : JSON.parse(String(init.body))))
  })
  const backend = <T>(fn: (b: Backend) => Promise<T>) =>
    withBackend(args({ api: 'https://api.example/' }), io(workspace(), { NOSTRO_API_KEY: 'scripted' }), fn)
  return { calls, backend }
}

/** Wire-format records to answer with, taken from a seeded database. */
async function wireRecords() {
  const store = new SqliteStore({ filename: join(await seed(), 'nostro.db') })
  try {
    const e = (await store.getExpectationByReference('default', 'INV-1'))!
    const m = (await store.listMovements({ tenantId: 'default', limit: 1 }))[0]!
    const x = (await store.listExceptions({ tenantId: 'default', limit: 1 }))[0]!
    return { expectation: expectationJson(e), movement: movementJson(m), exception: exceptionJson(x) }
  } finally {
    await store.close()
  }
}

describe('the API backend, against a scripted API', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('follows next cursors until it has the limit, and reads every page for newest-first movements', async () => {
    const wire = await wireRecords()
    const page = <T>(rows: T[], next: string | null) => ({ data: rows, next })
    const exps = ['e1', 'e2', 'e3', 'e4'].map((id) => ({ ...wire.expectation, id, reference: id.toUpperCase() }))
    const xs = [1, 2, 3, 4].map((seq) => ({ ...wire.exception, id: `x${seq}`, seq }))
    const mv = (id: string, seq: number, ledger: number) => ({ ...wire.movement, id, seq, ledger })
    const { calls, backend } = scriptedApi({
      'GET /v1/expectations': (url) => (url.searchParams.get('after') === null ? page(exps.slice(0, 2), 'c1') : page(exps.slice(2), 'c2')),
      'GET /v1/exceptions': (url) => (url.searchParams.get('after') === null ? page(xs.slice(0, 2), '2') : page(xs.slice(2), '4')),
      'GET /v1/movements': (url) =>
        url.searchParams.get('after') === null ? page([mv('m1', 1, 5), mv('m2', 2, 7)], '2') : page([mv('m3', 3, 7), mv('m4', 4, 6)], null),
    })
    await backend(async (b) => {
      expect((await b.listExpectations({ tenantId: 'default', limit: 3 })).map((e) => e.reference)).toEqual(['E1', 'E2', 'E3'])
      expect((await b.listExceptions({ tenantId: 'default', limit: 3 })).map((x) => x.id)).toEqual(['x1', 'x2', 'x3'])
      expect((await b.listMovements({ tenantId: 'default', limit: 3, order: 'newest' })).map((m) => m.id)).toEqual(['m3', 'm2', 'm4'])
    })
    expect(calls).toEqual([
      'GET /v1/expectations?limit=3',
      'GET /v1/expectations?limit=3&after=c1',
      'GET /v1/exceptions?limit=3',
      'GET /v1/exceptions?limit=3&after=2',
      'GET /v1/movements?limit=3&order=asc',
      'GET /v1/movements?limit=3&order=asc&after=2',
    ])
  }, 30_000)

  it('reads sparse answers: no allocations, no batch rows, a nameless conflict, a reason-less refusal, a bare resolution', async () => {
    const wire = await wireRecords()
    let batches = 0
    const { calls, backend } = scriptedApi({
      [`GET /v1/expectations/${wire.expectation.id}`]: () => ({ expectation: wire.expectation }),
      'POST /v1/expectations/batch': () =>
        ++batches === 1
          ? {}
          : {
              data: [
                { index: 0, reference: null, status: 'conflict' },
                { index: 1, reference: 'R-2', status: 'rejected' },
              ],
            },
      'POST /v1/exceptions/x1/resolve': () => ({ opened: wire.exception }),
      'POST /v1/exceptions/resolve': () => ({ applied: 0, errors: 0, results: [{ index: 0, exceptionId: 'x1', result: null, error: null }] }),
    })
    await backend(async (b) => {
      expect(await b.listAllocations('default', wire.expectation.id)).toEqual([])
      const rows = [expectation('R-1', xlm('1')), expectation('R-2', xlm('2'))]
      expect(await b.importExpectations('default', rows, false)).toEqual({ dryRun: false, created: 0, wouldCreate: 0, skipped: 0, conflicts: [], refused: [] })
      expect(await b.importExpectations('default', rows, false)).toEqual({
        dryRun: false,
        created: 0,
        wouldCreate: 0,
        skipped: 0,
        conflicts: [{ line: 1, reference: '', reason: 'differs from the recorded expectation; the recorded expectation is unchanged' }],
        refused: [{ line: 2, error: 'rejected' }],
      })
      const bare = await b.resolveException('default', 'x1', { action: 'ignore', note: 'n' })
      expect(bare).toMatchObject({ movement: null, allocations: [], closed: [], journalEntry: null, alreadyApplied: false })
      expect(bare.opened?.id).toBe(wire.exception.id)
      expect(await b.resolveExceptions('default', [{ exceptionId: 'x1', decision: { action: 'ignore', note: 'n' } }], 'atomic')).toEqual({
        applied: 0,
        errors: 0,
        results: [{ index: 0, exceptionId: 'x1' }],
      })
    })
    expect(calls).toEqual([
      `GET /v1/expectations/${wire.expectation.id}`,
      'POST /v1/expectations/batch',
      'POST /v1/expectations/batch',
      'POST /v1/exceptions/x1/resolve',
      'POST /v1/exceptions/resolve',
    ])
  }, 30_000)
})
