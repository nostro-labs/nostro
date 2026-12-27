import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_CHART, Money, NATIVE, reconcile } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { FakeHorizon } from 'nostro-testkit'
import { main } from '../src/index.js'
import { A, B, SERVE_KEY, migrated, nostro, startServe, workspace } from './helpers.js'

const KEYS = { NOSTRO_API_KEYS: `default:${SERVE_KEY}` }
const PASSPHRASE = 'Test SDF Network ; September 2015'

/** A fetch that sends each host to its own fake Horizon. */
function horizons(byHost: Record<string, FakeHorizon>): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const fake = byHost[new URL(String(input)).host]
    if (fake === undefined) throw new Error(`no fake for ${String(input)}`)
    return fake.fetch(input, init)
  }) as typeof globalThis.fetch
}

describe('nostro serve: options refused before it listens', () => {
  it('refuses an API key whose tenant has a space in it, naming the tenant', async () => {
    const run = await nostro(workspace(), ['serve'], { env: { NOSTRO_API_KEYS: `acme corp:${SERVE_KEY}` } })
    expect(run).toMatchObject({ code: 2, stdout: '' })
    expect(run.stderr).toContain('nostro: Tenant ids cannot contain [ ] : or spaces: acme corp.')
  })

  it('needs --confirm-horizon and --confirm-above together, readable, and a second Horizon on the same network', async () => {
    const cwd = await migrated()
    const primary = new FakeHorizon()
    const confirm = new FakeHorizon()
    primary.passphrase = PASSPHRASE
    confirm.passphrase = 'Public Global Stellar Network ; September 2015'
    const fetch = horizons({ 'horizon-testnet.stellar.org': primary, 'confirm.example': confirm })
    const serve = (argv: string[], withFetch = true) =>
      nostro(cwd, ['serve', '--account', A, ...argv], { env: KEYS, ...(withFetch ? { fetch } : {}) })
    const cases: [string[], string, boolean?][] = [
      [['--confirm-horizon', 'https://confirm.example'], '--confirm-horizon requires at least one --confirm-above <asset>=<amount>.'],
      [['--confirm-above', 'native=100'], '--confirm-above requires --confirm-horizon <url>.'],
      [['--confirm-horizon', 'https://confirm.example', '--confirm-above', 'native'], '--confirm-above must be <asset>=<amount>, not "native".'],
      // The same host is refused before either Horizon is asked anything, so no fetch is needed.
      [
        ['--confirm-horizon', 'https://horizon-testnet.stellar.org/', '--confirm-above', 'native=100'],
        '--confirm-horizon must be a different Horizon, not horizon-testnet.stellar.org itself.',
        false,
      ],
      [
        ['--confirm-horizon', 'https://confirm.example', '--confirm-above', 'native=100', '--rate-limit', '50'],
        `the confirming Horizon (confirm.example) is on network passphrase "Public Global Stellar Network ; September 2015", not the primary's "${PASSPHRASE}".`,
      ],
    ]
    for (const [argv, message, withFetch] of cases) {
      const run = await serve(argv, withFetch)
      expect(run.code, argv.join(' ')).toBe(2)
      expect(run.stderr, argv.join(' ')).toContain(`nostro: ${message}`)
      expect(run.stdout).toBe('')
    }
  })
})

describe('nostro serve: runs', () => {
  it('confirms through a second Horizon on the same network, skipping a tenant that watches no network', async () => {
    const cwd = await migrated()
    await nostro(cwd, ['expect', 'INV-C', '--account', A, '--amount', '25'])
    writeFileSync(
      join(cwd, 'tenants.json'),
      JSON.stringify({
        tenants: [
          { id: 'default', network: 'testnet', accounts: [A] },
          { id: 'hooks', webhook: { url: 'https://hooks.example/n', secretEnv: 'HOOK_SECRET' } },
        ],
      }),
    )
    const primary = new FakeHorizon()
    const confirm = new FakeHorizon()
    primary.passphrase = PASSPHRASE
    confirm.passphrase = PASSPHRASE
    primary.payment(10, B, A, '25', { memo: 'INV-C' })
    const routes = horizons({ 'horizon-testnet.stellar.org': primary, 'confirm.example': confirm })
    const fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      new URL(String(input)).host === 'hooks.example' ? new Response(null, { status: 204 }) : routes(input, init)) as typeof globalThis.fetch
    const server = await startServe(
      cwd,
      ['--config', 'tenants.json', '--interval', '3600', '--confirm-horizon', 'https://confirm.example', '--confirm-above', 'native=1000'],
      { env: { ...KEYS, HOOK_SECRET: 'h'.repeat(64) }, fetch },
    )
    await server.until(() => server.out.stdout.includes('[tenant=default] synced 1 new movement(s), decided 1.'))
    expect(server.out.stdout).toContain("[tenant=hooks] Delivering tenant hooks's events to https://hooks.example/n.")
    const settled = (await (await server.get('/v1/expectations?status=settled')).json()) as { data: { reference: string }[] }
    expect(settled.data.map((e) => e.reference)).toEqual(['INV-C'])
    // GET / on both Horizons: their passphrases were compared before serving.
    expect(primary.requests.some((u) => u.pathname === '/')).toBe(true)
    expect(confirm.requests.some((u) => u.pathname === '/')).toBe(true)
    expect(await server.stop()).toBe(0)
  }, 30_000)

  it("watches the wallets a sponsor rule discovers, and says how many", async () => {
    const cwd = await migrated()
    const sponsored = 'GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA'
    expect((await nostro(cwd, ['discover', 'add', '--sponsor', B])).code).toBe(0)
    const h = new FakeHorizon()
    h.accounts.set(sponsored, { id: sponsored, last_modified_ledger: 5, sponsor: B, balances: [] })
    const server = await startServe(cwd, ['--account', A, '--interval', '3600'], { env: KEYS, fetch: h.fetch })
    await server.until(() => server.out.stdout.includes('[tenant=default] Discovered 1 sponsored account(s).'))
    const watched = (await (await server.get('/v1/accounts')).json()) as { data: { account: string }[] }
    expect(watched.data.map((w) => w.account).sort()).toEqual([A, sponsored].sort())
    expect(await server.stop()).toBe(0)
  }, 30_000)

  it('passes --kinds to the report routes, which refuse unclassified codes without it', async () => {
    const cwd = await migrated()
    writeFileSync(join(cwd, 'chart.json'), JSON.stringify({ ...DEFAULT_CHART, unapplied: '2100-unapplied' }))
    expect((await nostro(cwd, ['chart', 'set', 'chart.json'])).code).toBe(0)
    const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    await store.transaction((tx) =>
      tx.insertMovements([
        {
          tenantId: 'default',
          network: 'testnet',
          source: 'fixture',
          externalId: 'k-1',
          account: A,
          direction: 'credit',
          kind: 'transfer',
          amount: Money.parse('10', NATIVE),
          ledger: 10,
          occurredAt: new Date('2026-10-05T00:00:00Z'),
        },
      ]),
    )
    await reconcile({ store, tenantId: 'default' })
    await store.close()
    writeFileSync(join(cwd, 'kinds.json'), JSON.stringify({ '2100-unapplied': 'liability' }))

    const without = await startServe(cwd, [], { env: KEYS })
    const refused = await without.get('/v1/reports/balance-sheet')
    expect(refused.status).toBe(422)
    expect(((await refused.json()) as { code: string }).code).toBe('unclassified_account')
    expect(await without.stop()).toBe(0)

    const withKinds = await startServe(cwd, ['--kinds', 'kinds.json'], { env: KEYS })
    const sheet = await withKinds.get('/v1/reports/balance-sheet')
    expect(sheet.status).toBe(200)
    expect(((await sheet.json()) as { balanced: boolean }).balanced).toBe(true)
    expect(await withKinds.stop()).toBe(0)
  }, 30_000)

  it('delivers a webhook-only tenant with the global fetch, and sweeps its expectations without Horizon', async () => {
    const cwd = await migrated()
    await nostro(cwd, ['expect', 'INV-W', '--account', A, '--amount', '5'])
    const bodies: string[] = []
    const receiver = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk: Buffer) => (body += chunk.toString()))
      req.on('end', () => {
        bodies.push(body)
        res.writeHead(204).end()
      })
    })
    await new Promise<void>((done) => receiver.listen(0, '127.0.0.1', done))
    const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`
    try {
      const server = await startServe(cwd, ['--webhook-url', url, '--delivery-interval', '1'], {
        env: { ...KEYS, NOSTRO_WEBHOOK_SECRET: 'w'.repeat(64) },
      })
      await server.until(() => server.out.stdout.includes('delivered 1 event(s).'))
      expect(server.out.stdout).toContain(`[tenant=default] Delivering tenant default's events to ${url}.`)
      expect(server.out.stdout).not.toContain('Syncing and reconciling')
      expect(bodies.map((b) => (JSON.parse(b) as { type: string }).type)).toEqual(['expectation.created'])
      expect(await server.stop()).toBe(0)
    } finally {
      await new Promise((done) => receiver.close(done))
    }
  }, 30_000)

  it('wakes a sync round early when the Horizon SSE stream announces a ledger', async () => {
    const cwd = await migrated()
    await nostro(cwd, ['expect', 'INV-S', '--account', A, '--amount', '5'])
    const h = new FakeHorizon()
    let announce: (() => void) | undefined
    let streams = 0
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      const accept = new Headers(init?.headers).get('accept')
      if (url.pathname !== '/ledgers' || accept !== 'text/event-stream') return h.fetch(input, init)
      streams++
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const text = (s: string) => controller.enqueue(new TextEncoder().encode(s))
          text('retry: 10\ndata: "hello"\n\n')
          announce = () => text('data: {"sequence": 2}\n\n')
          init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true })
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof globalThis.fetch
    const server = await startServe(cwd, ['--account', A, '--interval', '3600', '--sse'], { env: KEYS, fetch })
    expect(server.out.stdout).toContain('SSE accelerator enabled on https://horizon-testnet.stellar.org.')
    await server.until(() => announce !== undefined && h.requests.some((u) => u.pathname === `/accounts/${A}/transactions`))
    // With an hour between rounds, only the stream can make serve look again.
    h.payment(10, B, A, '5', { memo: 'INV-S' })
    announce!()
    await server.until(() => server.out.stdout.includes('synced 1 new movement(s), decided 1.'))
    expect(streams).toBe(1)
    expect(await server.stop()).toBe(0)
    expect(server.out.stdout).toMatch(/Stopped\.\n$/)
  }, 30_000)

  it('rematches a payment that arrived before its expectation, on the next round', async () => {
    const cwd = await migrated()
    const h = new FakeHorizon()
    h.payment(10, B, A, '25', { memo: 'INV-LATE' })
    const server = await startServe(cwd, ['--account', A, '--interval', '3600'], { env: KEYS, fetch: h.fetch })
    await server.until(() => server.out.stdout.includes('synced 1 new movement(s), decided 1.'))
    const created = await server.post('/v1/expectations', { reference: 'INV-LATE', account: A, amount: '25', asset: 'native' })
    expect(created.status).toBe(201)
    expect((await server.post('/v1/rounds', {})).status).toBe(202)
    await server.until(() => server.out.stdout.includes('Rematched 1 movement(s).'))
    const settled = (await (await server.get('/v1/expectations?status=settled')).json()) as { data: { reference: string }[] }
    expect(settled.data.map((e) => e.reference)).toEqual(['INV-LATE'])
    expect(await server.stop()).toBe(0)
  }, 30_000)

  it('runs rounds for a configured tenant that has a network but no accounts yet', async () => {
    const cwd = await migrated()
    writeFileSync(join(cwd, 'tenants.json'), JSON.stringify({ tenants: [{ id: 'default', network: 'testnet' }] }))
    const h = new FakeHorizon()
    const server = await startServe(cwd, ['--config', 'tenants.json', '--interval', '3600'], { env: KEYS, fetch: h.fetch })
    expect(server.out.stdout).toContain('[tenant=default] Syncing and reconciling 0 account(s) on testnet for tenant default every 3600s.')
    const round = await server.post('/v1/rounds', {})
    expect(round.status).toBe(202)
    const location = round.headers.get('location')!
    let state = ''
    let summary: unknown
    await server.until(async () => {
      const body = (await (await server.get(location)).json()) as { state: string; summary: unknown }
      state = body.state
      summary = body.summary
      return state === 'done'
    })
    expect(summary).toEqual({ movementsInserted: 0, movementsDecided: 0, errors: [] })
    // No account means no stream to pull, and none is watched.
    expect(h.requests.some((u) => u.pathname.startsWith('/accounts/'))).toBe(false)
    expect(await (await server.get('/v1/accounts')).json()).toEqual({ data: [] })
    expect(await server.stop()).toBe(0)
  }, 30_000)

  it('stops at once when its signal has already fired', async () => {
    const cwd = await migrated()
    let stdout = ''
    const stop = new AbortController()
    stop.abort()
    const code = await main(['serve', '--port', '0'], {
      stdout: { write: (s) => ((stdout += s), true) },
      stderr: { write: () => true },
      env: KEYS,
      cwd,
      signal: stop.signal,
    })
    expect(code).toBe(0)
    expect(stdout).toMatch(/^Listening on http:\/\/127\.0\.0\.1:\d+ \(database .*nostro\.db\)\.\nNo accounts to watch and no webhook: serving the API only\.\nStopped\.\n$/)
  }, 30_000)
})
