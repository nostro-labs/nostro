/**
 * nostro export --api: the journal filters and accounting formats sent to a
 * real server, the options that need a local database, and decoding a
 * streamed export whose chunks split a UTF-8 character.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { JOURNAL_CSV_COLUMNS, MemoryStore, Money, asset } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '@nostro-labs/server'
import { nostro, workspace } from './helpers.js'

const KEY = 'export-remote-'.padEnd(40, '7')
const TENANT = 'acme'
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const env = { NOSTRO_API_KEY: KEY }

describe('nostro export --api against a server', () => {
  let server: ReturnType<typeof createServer>
  let api: string
  let cwd: string

  beforeAll(async () => {
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      await tx.insertEntity({ tenantId: TENANT, id: 'alpha', name: 'Alpha' })
      const entry = (day: string, description: string, entityId: string | undefined, dimensions: Record<string, string> | undefined) =>
        tx.postJournalEntry({
          tenantId: TENANT, kind: 'manual', effectiveAt: new Date(`${day}T12:00:00Z`), description,
          lines: [
            { account: 'assets:wallet', role: 'other', side: 'debit', amount: Money.parse('10', USDC), ...(entityId === undefined ? {} : { entityId }), ...(dimensions === undefined ? {} : { dimensions }) },
            { account: 'income:sales', role: 'other', side: 'credit', amount: Money.parse('10', USDC), ...(entityId === undefined ? {} : { entityId }) },
          ],
        })
      await entry('2026-10-05', 'Alpha October', 'alpha', { project: 'apollo' })
      await entry('2026-10-06', 'Group October', undefined, undefined)
      await entry('2026-11-05', 'Alpha November', 'alpha', undefined)
    })
    server = createServer({ store, authenticate: apiKeys({ [KEY]: TENANT }) })
    await server.listen({ port: 0, host: '127.0.0.1' })
    api = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`
    cwd = workspace()
  })

  afterAll(async () => {
    await server.close()
  })

  it('sends --from, --to, --entity and --dimension with a CSV journal export', async () => {
    const run = await nostro(cwd, ['export', '--api', api, '--from', '2026-10-01', '--to', '2026-11-01', '--entity', 'alpha', '--dimension', 'project'], { env })
    expect(run).toMatchObject({ code: 0, stderr: '' })
    const rows = run.stdout.split('\r\n').filter(Boolean)
    expect(rows[0]).toBe(`${JOURNAL_CSV_COLUMNS.join(',')},project`)
    expect(rows.slice(1).map((r) => r.split(',')[5])).toEqual(['Alpha October', 'Alpha October'])
    expect(rows[1]!.endsWith(',apollo')).toBe(true)
  })

  it('writes a Beancount export for one entity to a file', async () => {
    writeFileSync(join(cwd, 'c.json'), JSON.stringify({ [USDC]: 'USDC' }))
    const path = join(cwd, 'alpha.beancount')
    const run = await nostro(cwd, ['export', '--api', api, '--format', 'beancount', '--commodity-map', 'c.json', '--entity', 'alpha', '--output', 'alpha.beancount'], { env })
    expect(run).toMatchObject({ code: 0, stdout: `Wrote beancount export to ${path}.\n`, stderr: '' })
    const text = readFileSync(path, 'utf8')
    expect(text).toContain('open Assets:Wallet')
    expect(text).toContain('"Alpha October"')
    expect(text).toContain('"Alpha November"')
    expect(text).not.toContain('Group October')
    expect(text).toContain('10.0000000 USDC')
  })

  it('refuses the options that need a local database', async () => {
    for (const [argv, message] of [
      [['--decimals', '2'], '--decimals needs a local database; --api exports exact amounts.'],
      [['--destination', 'books'], '--destination and --batches need a local database.'],
      [['--batches'], '--destination and --batches need a local database.'],
    ] as const) {
      const run = await nostro(cwd, ['export', '--api', api, ...argv], { env })
      expect(run, argv.join(' ')).toMatchObject({ code: 2, stdout: '' })
      expect(run.stderr, argv.join(' ')).toContain(message)
    }
  })
})

describe('nostro export --api decoding the stream', () => {
  const respond = (chunks: readonly number[][]) =>
    vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(Uint8Array.from(chunk))
        controller.close()
      },
    }), { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } }))

  it('keeps a character split across chunks whole, and marks one cut off at the end', async () => {
    // "a€b" and the first byte of another "€": € is E2 82 AC.
    const fetch = respond([[0x61, 0xe2], [0x82], [0xac, 0x62, 0xe2]])
    vi.stubGlobal('fetch', fetch)
    try {
      const run = await nostro(workspace(), ['export', 'movements', '--api', 'http://127.0.0.1:9'], { env })
      expect(run).toMatchObject({ code: 0, stdout: 'a€b\uFFFD', stderr: '' })
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(String((fetch.mock.calls[0] as unknown[])[0])).toBe('http://127.0.0.1:9/v1/movements.csv')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('writes an empty file when the server sends an empty journal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200, headers: { 'content-type': 'text/csv' } })))
    try {
      const cwd = workspace()
      const path = join(cwd, 'journal.csv')
      const run = await nostro(cwd, ['export', '--api', 'http://127.0.0.1:9', '--output', 'journal.csv'], { env })
      expect(run).toMatchObject({ code: 0, stdout: `Wrote journal line(s) to ${path}.\n`, stderr: '' })
      expect(readFileSync(path, 'utf8')).toBe('')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
