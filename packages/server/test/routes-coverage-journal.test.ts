/**
 * Manual journal entries and their reversal (POST /v1/journal, POST
 * /v1/journal/:id/reverse), how each refusal maps to a problem, what a closed
 * period refuses, account moves with their options, and the journal CSV's
 * dimension columns.
 */
import { describe, expect, it } from 'vitest'
import { HorizonEffectsSource, MemoryStore, Money, NATIVE, reconcile, sync } from '@nostro-labs/nostro'
import { FakeHorizon } from 'nostro-testkit'
import { apiKeys, createServer } from '../src/index.js'

const A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const B = 'GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H'
const KEY = 'j'.repeat(40)
const OTHER_KEY = 'q'.repeat(40)
const auth = (key = KEY) => ({ authorization: `Bearer ${key}` })

const writeOff = (extra: Record<string, unknown> = {}) => ({
  description: 'Write off old suspense',
  reason: 'Unrecoverable',
  lines: [
    { account: 'assets:suspense', role: 'other', side: 'credit', amount: '10' },
    { account: 'expenses:write-off', role: 'uncategorized_expense', side: 'debit', amount: '10' },
  ],
  ...extra,
})

function serve(store: MemoryStore) {
  const app = createServer({ store, authenticate: apiKeys({ [KEY]: 'acme', [OTHER_KEY]: 'other' }) })
  const post = (url: string, payload: object, key = KEY) => app.inject({ method: 'POST', url, headers: auth(key), payload })
  return { app, post }
}

describe('POST /v1/journal/:id/reverse', () => {
  it('reverses a manual entry once, with its note, poster and date, and refuses a second reversal', async () => {
    const { app, post } = serve(new MemoryStore())
    const original = await post('/v1/journal', writeOff({ effectiveAt: '2026-10-01T00:00:00Z' }))
    expect(original.statusCode).toBe(201)
    const id = original.json().id as string

    const reversed = await post(`/v1/journal/${id}/reverse`, {
      reason: 'Posted to the wrong period',
      note: 'see ticket 12',
      postedBy: 'bob@example.com',
      effectiveAt: '2026-10-02T00:00:00Z',
    })
    expect(reversed.statusCode).toBe(201)
    const entry = reversed.json()
    expect(entry).toMatchObject({ kind: 'manual', reversesEntryId: id, effectiveAt: '2026-10-02T00:00:00.000Z', movementId: null })
    expect(entry.description).toBe(
      `Reversal of ${id}: Write off old suspense (Reason: Unrecoverable) (Reason: Posted to the wrong period) (Note: see ticket 12) [by bob@example.com]`,
    )
    expect(entry.lines.map((l: { account: string; side: string; amount: string }) => `${l.side} ${l.account} ${l.amount}`)).toEqual([
      'debit assets:suspense 10.0000000',
      'credit expenses:write-off 10.0000000',
    ])

    const again = await post(`/v1/journal/${id}/reverse`, { reason: 'again' })
    expect(again.statusCode).toBe(409)
    expect(again.json()).toMatchObject({ status: 409, code: 'journal_already_reversed' })

    // A reversal is not itself a manual entry that can be reversed.
    const ofReversal = await post(`/v1/journal/${entry.id}/reverse`, { reason: 'undo the undo' })
    expect(ofReversal.statusCode).toBe(422)
    expect(ofReversal.json()).toMatchObject({ code: 'invalid_request', detail: expect.stringContaining('only unreversed manual entries') })

    const journal = (await app.inject({ url: '/v1/journal', headers: auth() })).json().data as { id: string }[]
    expect(journal.map((e) => e.id)).toEqual([id, entry.id])
  }, 30_000)

  it('dates a reversal now when no date is given, and leaves the note and poster out', async () => {
    const { post } = serve(new MemoryStore())
    const id = (await post('/v1/journal', writeOff())).json().id as string
    const before = Date.now()
    const reversed = await post(`/v1/journal/${id}/reverse`, { reason: 'duplicate' })
    expect(reversed.statusCode).toBe(201)
    const entry = reversed.json()
    expect(entry.description).toBe(`Reversal of ${id}: Write off old suspense (Reason: Unrecoverable) (Reason: duplicate)`)
    expect(Date.parse(entry.effectiveAt)).toBeGreaterThanOrEqual(before - 1000)
  }, 30_000)

  it('answers 404 for an entry it does not have, or one of another tenant', async () => {
    const { post } = serve(new MemoryStore())
    const id = (await post('/v1/journal', writeOff())).json().id as string
    for (const [target, key] of [['no-such-entry', KEY], [id, OTHER_KEY]] as const) {
      const res = await post(`/v1/journal/${target}/reverse`, { reason: 'gone' }, key)
      expect(res.statusCode).toBe(404)
      expect(res.json()).toMatchObject({ code: 'not_found' })
    }
  }, 30_000)

  it('refuses to reverse an entry the engine posted, and a reason that is only spaces', async () => {
    const store = new MemoryStore()
    const h = new FakeHorizon()
    h.payment(10, B, A, '25', { memo: 'INV-1' })
    await sync({ store, source: new HorizonEffectsSource({ client: h.client(), network: 'testnet' }), tenantId: 'acme', accounts: [A] })
    await store.transaction((tx) => tx.insertExpectation({ tenantId: 'acme', reference: 'INV-1', account: A, amount: Money.parse('25', NATIVE) }))
    await reconcile({ store, tenantId: 'acme' })
    const { app, post } = serve(store)
    const [posted] = (await app.inject({ url: '/v1/journal', headers: auth() })).json().data as { id: string; kind: string }[]
    expect(posted!.kind).not.toBe('manual')

    const engine = await post(`/v1/journal/${posted!.id}/reverse`, { reason: 'try' })
    expect(engine.statusCode).toBe(422)
    expect(engine.json()).toMatchObject({ code: 'invalid_request' })

    const manual = (await post('/v1/journal', writeOff())).json().id as string
    const blank = await post(`/v1/journal/${manual}/reverse`, { reason: '   ' })
    expect(blank.statusCode).toBe(422)
    expect(blank.json()).toMatchObject({ code: 'invalid_request', detail: expect.stringContaining('reason') })
    // Neither refusal posted anything.
    expect((await app.inject({ url: '/v1/journal', headers: auth() })).json().data).toHaveLength(2)
  }, 30_000)
})

describe('a closed period', () => {
  it('refuses a manual entry and an account move dated inside it, and allows them and a reversal after it', async () => {
    const store = new MemoryStore()
    const { app, post } = serve(store)
    const early = (await post('/v1/journal', writeOff({ effectiveAt: '2025-01-15T00:00:00Z' }))).json().id as string

    const closed = await post('/v1/periods/close', { through: '2025-12-31T23:59:59Z', note: 'FY2025' })
    expect(closed.statusCode).toBe(200)
    expect(closed.json()).toEqual({ closed: true, through: '2025-12-31T23:59:59Z' })
    const history = (await app.inject({ url: '/v1/periods', headers: auth() })).json()
    expect(history).toEqual([expect.objectContaining({ action: 'close', through: '2025-12-31T23:59:59.000Z', note: 'FY2025' })])

    const manual = await post('/v1/journal', writeOff({ effectiveAt: '2025-06-01T00:00:00Z' }))
    expect(manual.statusCode).toBe(409)
    expect(manual.json()).toMatchObject({ code: 'resolution_refused' })

    const move = await post('/v1/chart/move', { from: 'assets:suspense', to: 'assets:holding', effectiveAt: '2025-06-01T00:00:00Z' })
    expect(move.statusCode).toBe(409)
    expect(move.json()).toMatchObject({ code: 'resolution_refused', detail: expect.stringContaining('closed period') })
    expect((await app.inject({ url: '/v1/journal', headers: auth() })).json().data).toHaveLength(1)

    // After the close, the same requests go through.
    expect((await post(`/v1/journal/${early}/reverse`, { reason: 'late fix', effectiveAt: '2026-01-02T00:00:00Z' })).statusCode).toBe(201)
    expect((await post('/v1/journal', writeOff({ effectiveAt: '2026-01-03T00:00:00Z', note: 'second try' }))).statusCode).toBe(201)

    // Reopening takes a reason, and only a closed period can be reopened.
    expect((await post('/v1/periods/reopen', { reason: 'audit adjustment' })).json()).toEqual({ reopened: true, reason: 'audit adjustment' })
    const twice = await post('/v1/periods/reopen', { reason: 'again' })
    expect(twice.statusCode).toBe(409)
    expect(twice.json()).toMatchObject({ code: 'journal_period_not_closed' })
  }, 30_000)
})

describe('POST /v1/chart/move with options', () => {
  it('moves a balance for one entity at a stated date', async () => {
    const store = new MemoryStore()
    const { app, post } = serve(store)
    expect((await post('/v1/entities', { id: 'alpha', name: 'Alpha' })).statusCode).toBe(201)
    expect((await post('/v1/journal', writeOff({ effectiveAt: '2026-03-01T00:00:00Z' }))).statusCode).toBe(201)

    const moved = await post('/v1/chart/move', {
      from: 'expenses:write-off',
      to: 'expenses:bad-debt',
      entityId: 'alpha',
      effectiveAt: '2026-03-02T00:00:00Z',
    })
    expect(moved.statusCode).toBe(200)
    expect(moved.json()).toEqual({ moved: 1, assets: ['native'] })

    const reclass = (await app.inject({ url: '/v1/journal?entityId=alpha', headers: auth() })).json().data as {
      kind: string
      effectiveAt: string
      description: string
      lines: { account: string; entityId: string | null; side: string }[]
    }[]
    expect(reclass).toHaveLength(1)
    expect(reclass[0]).toMatchObject({
      kind: 'reclass',
      effectiveAt: '2026-03-02T00:00:00.000Z',
      description: 'Account migration: expenses:write-off → expenses:bad-debt',
    })
    expect(reclass[0]!.lines.map((l) => `${l.side} ${l.account} ${l.entityId}`)).toEqual([
      'credit expenses:write-off alpha',
      'debit expenses:bad-debt alpha',
    ])
  }, 30_000)
})

describe('POST /v1/chart/move refusals', () => {
  it('answers 422 for a move from an account to itself, and posts nothing', async () => {
    const { app, post } = serve(new MemoryStore())
    expect((await post('/v1/journal', writeOff())).statusCode).toBe(201)
    const res = await post('/v1/chart/move', { from: 'expenses:write-off', to: 'expenses:write-off' })
    expect(res.statusCode).toBe(422)
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/)
    expect(res.json()).toMatchObject({ code: 'invalid_request', detail: '"from" and "to" must be different account codes.' })
    expect((await app.inject({ url: '/v1/journal', headers: auth() })).json().data).toHaveLength(1)
  }, 30_000)

  it('answers 422 for a move into a cash account, and posts nothing', async () => {
    const { app, post } = serve(new MemoryStore())
    expect((await post('/v1/journal', writeOff())).statusCode).toBe(201)
    const res = await post('/v1/chart/move', { from: 'expenses:write-off', to: 'assets:stellar:testnet:GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF' })
    expect(res.statusCode).toBe(422)
    expect(res.json().detail).toMatch(/is a cash account/)
    expect((await app.inject({ url: '/v1/journal', headers: auth() })).json().data).toHaveLength(1)
  }, 30_000)
})

describe('POST /v1/journal with entities', () => {
  it("keeps each line's entity, and refuses an entity the tenant does not have", async () => {
    const { app, post } = serve(new MemoryStore())
    for (const id of ['alpha', 'beta']) expect((await post('/v1/entities', { id, name: id })).statusCode).toBe(201)
    const res = await post('/v1/journal', writeOff({
      lines: [
        { account: 'due-from:beta', role: 'other', side: 'debit', amount: '10', entityId: 'alpha' },
        { account: 'income:fees', role: 'uncategorized_income', side: 'credit', amount: '10', entityId: 'alpha' },
        { account: 'expenses:fees', role: 'uncategorized_expense', side: 'debit', amount: '10', entityId: 'beta' },
        { account: 'due-to:alpha', role: 'other', side: 'credit', amount: '10', entityId: 'beta' },
      ],
    }))
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json().lines.map((l: { account: string; entityId: string | null }) => [l.account, l.entityId])).toEqual([
      ['due-from:beta', 'alpha'],
      ['income:fees', 'alpha'],
      ['expenses:fees', 'beta'],
      ['due-to:alpha', 'beta'],
    ])
    const alpha = (await app.inject({ url: '/v1/journal?entityId=alpha', headers: auth() })).json().data as { lines: { entityId: string | null }[] }[]
    expect(alpha).toHaveLength(1)

    const unknown = await post('/v1/journal', writeOff({
      lines: [
        { account: 'assets:suspense', role: 'other', side: 'credit', amount: '10', entityId: 'gamma' },
        { account: 'expenses:write-off', role: 'uncategorized_expense', side: 'debit', amount: '10', entityId: 'gamma' },
      ],
    }))
    expect(unknown.statusCode).toBe(422)
    expect(unknown.json()).toMatchObject({ code: 'invalid_request', detail: 'lines[0].entityId: unknown entity gamma' })
    // Another tenant's entity is as unknown as one that does not exist.
    const other = await post('/v1/journal', writeOff({
      lines: [
        { account: 'assets:suspense', role: 'other', side: 'credit', amount: '10' },
        { account: 'expenses:write-off', role: 'uncategorized_expense', side: 'debit', amount: '10', entityId: 'alpha' },
      ],
    }), OTHER_KEY)
    expect(other.statusCode).toBe(422)
    expect(other.json()).toMatchObject({ code: 'invalid_request', detail: 'lines[1].entityId: unknown entity alpha' })
    expect((await app.inject({ url: '/v1/journal', headers: auth() })).json().data).toHaveLength(1)
  }, 30_000)
})

describe('POST /v1/journal refusals', () => {
  it('answers 422 for a line it cannot post exactly or a role a manual entry may not use', async () => {
    const { app, post } = serve(new MemoryStore())
    const line = (over: Record<string, unknown>) => [
      { account: 'assets:suspense', role: 'other', side: 'credit', amount: '10', ...over },
      { account: 'expenses:write-off', role: 'uncategorized_expense', side: 'debit', amount: '10', ...over },
    ]
    const cases: [string, object, RegExp][] = [
      ['an asset it cannot read', writeOff({ lines: line({ asset: 'nope' }) }), /asset|Invalid/i],
      ['an unregistered contract token', writeOff({ lines: line({ asset: `contract:C${'A'.repeat(55)}` }) }), /regist/i],
      ['more decimals than the asset has', writeOff({ lines: line({ amount: '1.123456789' }) }), /decimal/i],
      ['a reason of only spaces', writeOff({ reason: '   ' }), /reason/],
      [
        'a role only a movement can carry',
        writeOff({
          lines: [
            { account: 'assets:suspense', role: 'other', side: 'debit', amount: '3' },
            { account: 'liabilities:customer-credit', role: 'customer_credit', side: 'credit', amount: '3' },
          ],
        }),
        /movement/,
      ],
    ]
    for (const [name, payload, detail] of cases) {
      const res = await post('/v1/journal', payload)
      expect(res.statusCode, name).toBe(422)
      expect(res.json(), name).toMatchObject({ code: 'invalid_request', detail: expect.stringMatching(detail) })
    }
    expect((await app.inject({ url: '/v1/journal', headers: auth() })).json().data).toEqual([])
  }, 30_000)
})

describe('GET /v1/journal.csv', () => {
  it('adds one column per dimension asked for, and stops at the to date', async () => {
    const { app, post } = serve(new MemoryStore())
    expect((await post('/v1/journal', writeOff({ effectiveAt: '2026-05-01T00:00:00Z' }))).statusCode).toBe(201)
    expect((await post('/v1/journal', writeOff({ effectiveAt: '2026-07-01T00:00:00Z' }))).statusCode).toBe(201)

    const one = await app.inject({ url: '/v1/journal.csv?dimension=project&to=2026-06-01T00:00:00Z', headers: auth() })
    expect(one.statusCode).toBe(200)
    expect(one.headers['content-type']).toMatch(/^text\/csv/)
    expect(one.headers['content-disposition']).toBe('attachment; filename="journal.csv"')
    const rows = one.body.trim().split(/\r?\n/)
    expect(rows[0]!.split(',').at(-1)).toBe('project')
    expect(rows).toHaveLength(3) // header and the two lines of the May entry only

    const two = await app.inject({ url: '/v1/journal.csv?dimension=project&dimension=team&from=2026-06-01T00:00:00Z', headers: auth() })
    expect(two.statusCode).toBe(200)
    const twoRows = two.body.trim().split(/\r?\n/)
    expect(twoRows[0]!.split(',').slice(-2)).toEqual(['project', 'team'])
    expect(twoRows).toHaveLength(3)
  }, 30_000)
})

describe('GET /v1/journal.csv refusals and the reporting currency', () => {
  const csv = (app: ReturnType<typeof serve>['app'], query: string) => app.inject({ url: `/v1/journal.csv?${query}`, headers: auth() })

  it('answers 400 for a dimension it cannot add as a column', async () => {
    const { app } = serve(new MemoryStore())
    for (const [query, detail] of [
      ['dimension=entry_id', 'Dimension "entry_id" is already a CSV column.'],
      ['dimension=cost-centre', 'Dimension "cost-centre" is not a valid column name.'],
      ['dimension=%20', 'Dimension names must be non-empty strings.'],
      ['dimension=project&dimension=project', 'Dimension names must be unique.'],
    ] as const) {
      const res = await csv(app, query)
      expect(res.statusCode, query).toBe(400)
      expect(res.headers['content-type'], query).toMatch(/^application\/problem\+json/)
      expect(res.json(), query).toMatchObject({ code: 'invalid_request', detail: `dimension: ${detail}` })
    }
  }, 30_000)

  it('answers 400 for a reporting currency it is not told, or options without one', async () => {
    const { app } = serve(new MemoryStore())
    for (const [query, detail] of [
      ['inReportingCurrency=true', 'inReportingCurrency=true requires reportingAsset, the asset to report in.'],
      ['reportingAsset=USD', 'reportingAsset and price apply only with inReportingCurrency=true.'],
      ['inReportingCurrency=false&price=native%3D0.10', 'reportingAsset and price apply only with inReportingCurrency=true.'],
      ['inReportingCurrency=true&reportingAsset=USDC%3Anope', /^reportingAsset: /],
      ['inReportingCurrency=true&reportingAsset=USD&price=native', 'price must be ASSET=decimal, e.g. native=0.10; got "native".'],
      ['inReportingCurrency=true&reportingAsset=USD&price=native%3D-1', 'price must be ASSET=decimal, e.g. native=0.10; got "native=-1".'],
      ['inReportingCurrency=true&reportingAsset=USD&price=nope%3D1', /^price: /],
    ] as const) {
      const res = await csv(app, query)
      expect(res.statusCode, query).toBe(400)
      expect(res.json(), query).toMatchObject({ code: 'invalid_request', detail: typeof detail === 'string' ? detail : expect.stringMatching(detail) })
    }
  }, 30_000)

  it('answers 422 when an entry has no price to convert it with, before writing any of the file', async () => {
    const store = new MemoryStore()
    const { app, post } = serve(store)
    const entry = (await post('/v1/journal', writeOff())).json().id as string
    const unpriced = await csv(app, 'inReportingCurrency=true&reportingAsset=USD')
    expect(unpriced.statusCode).toBe(422)
    expect(unpriced.json()).toMatchObject({ code: 'invalid_request', detail: expect.stringContaining(`Entry ${entry} has no movement and no manual price for asset(s) native`) })

    const h = new FakeHorizon()
    h.payment(10, B, A, '25')
    await sync({ store, source: new HorizonEffectsSource({ client: h.client(), network: 'testnet' }), tenantId: 'acme', accounts: [A] })
    await reconcile({ store, tenantId: 'acme' })
    const unvalued = await csv(app, 'inReportingCurrency=true&reportingAsset=USD&price=native%3D0.10')
    expect(unvalued.statusCode).toBe(422)
    expect(unvalued.json()).toMatchObject({ code: 'invalid_request', detail: expect.stringContaining('1 movement(s) have no valuation') })
  }, 30_000)

  it('writes the reporting columns, converting manual entries at the prices given', async () => {
    const store = new MemoryStore()
    const { app, post } = serve(store)
    expect((await post('/v1/journal', writeOff())).statusCode).toBe(201)
    const res = await csv(app, 'inReportingCurrency=true&reportingAsset=USD&price=native%3D0.10&dimension=project')
    expect(res.statusCode, res.body).toBe(200)
    expect(res.headers['content-type']).toMatch(/^text\/csv/)
    const [header, ...rows] = res.body.trim().split(/\r?\n/).map((row) => row.split(','))
    expect(header!.slice(-6)).toEqual(['reporting_asset', 'reporting_debit', 'reporting_credit', 'price', 'price_source', 'project'])
    const at = (name: string) => header!.indexOf(name)
    expect(rows.map((r) => [r[at('account')], r[at('reporting_asset')], r[at('reporting_debit')], r[at('reporting_credit')], r[at('price_source')]])).toEqual([
      ['assets:suspense', 'USD', '', '1.00', 'manual'],
      ['expenses:write-off', 'USD', '1.00', '', 'manual'],
    ])
  }, 30_000)
})
