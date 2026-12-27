/**
 * nostro export: record exports from a local database, journal options
 * (dimensions, reporting currency, OFX), batches without a file, and the
 * hints printed when a claimed batch could not be written.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { AssetId } from '@nostro-labs/nostro'
import {
  ALLOCATION_CSV_COLUMNS,
  EXCEPTION_CSV_COLUMNS,
  EXPECTATION_CSV_COLUMNS,
  JOURNAL_CSV_COLUMNS,
  JOURNAL_CSV_REPORTING_COLUMNS,
  MOVEMENT_CSV_COLUMNS,
  MOVEMENT_MEMO_COLUMN,
  MOVEMENT_ORIGIN_MEMO_COLUMN,
  Money,
  NATIVE,
  QUICKBOOKS_HEADER,
  asset,
} from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { FakeHorizon } from 'nostro-testkit'
import { main } from '../src/index.js'
import { A, B, migrated, nostro } from './helpers.js'

const T = 'default'
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')

interface Line { account: string; side: 'debit' | 'credit'; value: string; asset?: AssetId; entity?: string; dimensions?: Record<string, string> }

async function withStore<T>(cwd: string, fn: (store: SqliteStore) => Promise<T>): Promise<T> {
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  try {
    return await fn(store)
  } finally {
    await store.close()
  }
}

async function post(cwd: string, day: string, lines: Line[], description = 'Manual'): Promise<void> {
  await withStore(cwd, (store) => store.transaction((tx) => tx.postJournalEntry({
    tenantId: T, kind: 'manual', effectiveAt: new Date(`${day}T12:00:00Z`), description,
    lines: lines.map((l) => ({
      account: l.account, role: 'other' as const, side: l.side, amount: Money.parse(l.value, l.asset ?? USDC),
      ...(l.entity === undefined ? {} : { entityId: l.entity }),
      ...(l.dimensions === undefined ? {} : { dimensions: l.dimensions }),
    })),
  })))
}

const receipt = (cwd: string, day: string, value: string, extra: Partial<Line> = {}) =>
  post(cwd, day, [{ account: 'assets:wallet', side: 'debit', value, ...extra }, { account: 'income:sales', side: 'credit', value, ...extra }])

const rows = (csv: string) => csv.split('\r\n').filter(Boolean)
const header = (columns: readonly string[]) => columns.join(',')

/** A is paid 25 XLM for INV-1042 (expected), then pays B 5 XLM and the fee; reconciled. */
async function syncedBooks(): Promise<string> {
  const h = new FakeHorizon()
  h.payment(10, B, A, '25', { memo: 'INV-1042' })
  h.payment(11, A, B, '5', { memo: 'refund' })
  const cwd = await migrated()
  for (const argv of [
    ['sync', '--account', A],
    ['expect', 'INV-1042', '--account', A, '--amount', '25'],
    ['expect', 'INV-9', '--account', A, '--amount', '3'],
    ['reconcile'],
  ]) {
    const run = await nostro(cwd, argv, { fetch: h.fetch })
    if (run.code !== 0) throw new Error(run.stderr)
  }
  return cwd
}

describe('record exports from a local database', () => {
  let cwd: string
  beforeAll(async () => {
    cwd = await syncedBooks()
  }, 60_000)

  it('writes movements to stdout, with the memo column only when asked', async () => {
    const plain = await nostro(cwd, ['export', 'movements'])
    expect(plain).toMatchObject({ code: 0, stderr: '' })
    const lines = rows(plain.stdout)
    expect(lines[0]).toBe(header(MOVEMENT_CSV_COLUMNS))
    expect(lines).toHaveLength(1 + 3) // the payment in, the payment out, and its fee
    expect(plain.stdout).not.toContain('INV-1042')

    const memo = await nostro(cwd, ['export', 'movements', '--include-memo'])
    expect(memo.code).toBe(0)
    expect(rows(memo.stdout)[0]).toBe(header([...MOVEMENT_CSV_COLUMNS, MOVEMENT_MEMO_COLUMN, MOVEMENT_ORIGIN_MEMO_COLUMN]))
    expect(memo.stdout).toContain('INV-1042')
    expect(memo.stdout).toContain('refund')
  })

  it('takes a date range for movements', async () => {
    const before = await nostro(cwd, ['export', 'movements', '--to', '2000-01-01'])
    expect(before).toMatchObject({ code: 0, stdout: `${header(MOVEMENT_CSV_COLUMNS)}\r\n` })
    const all = await nostro(cwd, ['export', 'movements', '--from', '2000-01-01', '--to', '2100-01-01'])
    expect(rows(all.stdout)).toHaveLength(4)
  })

  it('writes expectations, exceptions and allocations to files, and says how many rows', async () => {
    for (const [kind, columns, noun, count] of [
      ['expectations', EXPECTATION_CSV_COLUMNS, 'expectation row(s)', 2],
      ['exceptions', EXCEPTION_CSV_COLUMNS, 'exception row(s)', 1],
      ['allocations', ALLOCATION_CSV_COLUMNS, 'allocation row(s)', 1],
      ['movements', MOVEMENT_CSV_COLUMNS, 'movement row(s)', 3],
    ] as const) {
      const path = join(cwd, `${kind}.csv`)
      const run = await nostro(cwd, ['export', kind, '--output', `${kind}.csv`])
      expect(run, kind).toMatchObject({ code: 0, stdout: `Wrote ${count} ${noun} to ${path}.\n` })
      const written = rows(readFileSync(path, 'utf8'))
      expect(written[0], kind).toBe(header(columns))
      expect(written, kind).toHaveLength(1 + count)
    }
    const expectations = readFileSync(join(cwd, 'expectations.csv'), 'utf8')
    expect(expectations).toContain('INV-1042')
    expect(expectations).toContain('INV-9')
    // Allocations and exceptions use created_at and opened_at for the range.
    expect(rows((await nostro(cwd, ['export', 'allocations', '--to', '2000-01-01'])).stdout)).toEqual([header(ALLOCATION_CSV_COLUMNS)])
    expect(rows((await nostro(cwd, ['export', 'exceptions', '--from', '2000-01-01'])).stdout)).toHaveLength(2)
  })

  it('refuses --batches for a record export', async () => {
    expect(await nostro(cwd, ['export', 'movements', '--batches'])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('--batches only applies to journal exports.'),
    })
  })

  it('writes an OFX statement to a file, and passes --network and --entity through', async () => {
    const path = join(cwd, 'wallet.ofx')
    const argv = ['export', '--format', 'ofx', '--account', A, '--asset', 'native', '--currency', 'USD', '--from', '2000-01-01', '--to', '2100-01-01']
    const run = await nostro(cwd, [...argv, '--network', 'testnet', '--output', 'wallet.ofx'])
    expect(run).toMatchObject({ code: 0, stdout: `Wrote OFX statement to ${path}.\n` })
    expect(readFileSync(path, 'utf8')).toContain('<CURDEF>USD</CURDEF>')
    const elsewhere = await nostro(cwd, [...argv, '--network', 'public'])
    expect(elsewhere.code).toBe(1)
    expect(elsewhere.stderr).toMatch(/^nostro: /)
    // No line of the wallet belongs to the entity: there is nothing to state.
    const entity = await nostro(cwd, [...argv, '--entity', 'nobody'])
    expect(entity).toMatchObject({ code: 1, stdout: '' })
    expect(entity.stderr).toContain(`has no movements and no opening for native: ${A}`)
  })

  it('needs --currency for an OFX statement of an asset whose code is not a currency', async () => {
    const run = await nostro(cwd, ['export', '--format', 'ofx', '--account', A, '--asset', 'native', '--from', '2000-01-01', '--to', '2100-01-01'])
    expect(run.code).toBe(1)
    expect(run.stderr).toContain('currency')
    expect(run.stdout).toBe('')
  })
})

describe('journal exports with dimensions and in the reporting currency', () => {
  it('adds a column per --dimension, and refuses a fixed column name', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10', { dimensions: { project: 'apollo' } })
    await receipt(cwd, '2026-10-06', '2')
    const run = await nostro(cwd, ['export', '--dimension', 'project'])
    expect(run.code, run.stderr).toBe(0)
    const lines = rows(run.stdout)
    expect(lines[0]).toBe(`${header(JOURNAL_CSV_COLUMNS)},project`)
    expect(lines.filter((l) => l.endsWith(',apollo'))).toHaveLength(2)
    expect(lines.filter((l) => l.endsWith(','))).toHaveLength(2)

    const fixed = await nostro(cwd, ['export', '--dimension', 'account'])
    expect(fixed.code).not.toBe(0)
    expect(fixed.stderr).toContain('Dimension "account" is already a CSV column.')
  })

  it('converts manual entries with --price, and needs none for the reporting asset itself', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    const same = await nostro(cwd, ['export', '--in-reporting-currency', '--asset', USDC])
    expect(same.code, same.stderr).toBe(0)
    const sameRows = rows(same.stdout)
    expect(sameRows[0]).toBe(header([...JOURNAL_CSV_COLUMNS, ...JOURNAL_CSV_REPORTING_COLUMNS]))
    expect(sameRows).toHaveLength(3)

    await post(cwd, '2026-10-06', [
      { account: 'expenses:fees', side: 'debit', value: '4', asset: NATIVE },
      { account: 'assets:wallet', side: 'credit', value: '4', asset: NATIVE },
    ], 'Network fee')
    const unpriced = await nostro(cwd, ['export', '--in-reporting-currency', '--asset', USDC])
    expect(unpriced.code).toBe(1)
    expect(unpriced.stderr).toContain('native')

    const path = join(cwd, 'reporting.csv')
    const priced = await nostro(cwd, ['export', '--in-reporting-currency', '--asset', USDC, '--price', 'native=0.5', '--output', 'reporting.csv'])
    expect(priced).toMatchObject({ code: 0, stdout: `Wrote 4 journal line(s) to ${path}.\n` })
    const fee = rows(readFileSync(path, 'utf8')).filter((l) => l.includes('Network fee'))
    expect(fee).toHaveLength(2)
    for (const line of fee) {
      expect(line).toContain(`,${USDC},`)
      expect(line).toContain('2.00')
      expect(line).toContain(',manual')
    }
  })

  it('writes only the header for QuickBooks books with nothing in them, and an empty Beancount file', async () => {
    const cwd = await migrated()
    writeFileSync(join(cwd, 'map.json'), JSON.stringify({ 'assets:wallet': 'Wallet' }))
    const qb = await nostro(cwd, ['export', '--format', 'quickbooks', '--asset', USDC, '--account-map', 'map.json'])
    expect(qb).toMatchObject({ code: 0, stdout: QUICKBOOKS_HEADER, stderr: '' })

    writeFileSync(join(cwd, 'c.json'), JSON.stringify({ [USDC]: 'USDC' }))
    const path = join(cwd, 'empty.beancount')
    const bean = await nostro(cwd, ['export', '--format', 'beancount', '--commodity-map', 'c.json', '--output', 'empty.beancount'])
    expect(bean).toMatchObject({ code: 0, stdout: `Wrote Beancount ledger to ${path}.\n` })
    expect(readFileSync(path, 'utf8')).toBe('')
    expect(readdirSync(cwd).filter((f) => f.endsWith('.partial'))).toEqual([])
  })

  it('stops when the export is aborted, leaving no file behind', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    const stop = new AbortController()
    stop.abort()
    let stderr = ''
    const code = await main(['export', '--output', 'journal.csv'], {
      stdout: { write: () => true },
      stderr: { write: (s) => ((stderr += s), true) },
      env: {},
      cwd,
      signal: stop.signal,
    })
    expect(code).toBe(1)
    expect(stderr).toBe('nostro: Export aborted.\n')
    expect(readdirSync(cwd).sort()).toEqual(['nostro.db'])
  })
})

describe('export batches: marks, refusals and listings', () => {
  it('lists a mark with no file as null format and checksum, and refuses to write it again', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    await withStore(cwd, (store) => store.exportSetMark(T, 'books', 1))
    const listed = JSON.parse((await nostro(cwd, ['export', '--batches', '--json'])).stdout) as Record<string, unknown>[]
    expect(listed).toEqual([expect.objectContaining({ destination: 'books', number: 1, format: null, checksum: null, firstSeq: 1, lastSeq: 1, entity: null, lineCount: 0, totals: {} })])

    expect(await nostro(cwd, ['export', '--destination', 'books', '--batch', '1'])).toMatchObject({
      code: 1,
      stderr: 'nostro: Batch 1 of books has no file to write again.\n',
    })
    expect(await nostro(cwd, ['export', '--destination', 'books', '--batch', '7'])).toMatchObject({
      code: 1,
      stderr: 'nostro: books has no batch 7; see nostro export --batches --destination books.\n',
    })
    expect(await nostro(cwd, ['export', '--destination', 'books', '--batch', '1', '--batches'])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('--batch and --batches cannot be used together.'),
    })
    // The mark covers entry 1, so only what came after is exported, as batch 2.
    await receipt(cwd, '2026-10-06', '1')
    expect(await nostro(cwd, ['export', '--destination', 'books', '--output', 'b2.csv'])).toMatchObject({
      code: 0,
      stdout: `Batch 2: wrote 2 journal line(s) to ${join(cwd, 'b2.csv')}.\n`,
    })
  })

  it('refuses to write a batch again in another format or for another entity', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    expect((await nostro(cwd, ['export', '--destination', 'books', '--output', 'b1.csv'])).code).toBe(0)
    writeFileSync(join(cwd, 'map.json'), JSON.stringify({ 'assets:wallet': 'Wallet', 'income:sales': 'Sales' }))
    expect(await nostro(cwd, ['export', '--destination', 'books', '--batch', '1', '--format', 'xero', '--account-map', 'map.json'])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('Batch 1 of books is csv, not xero.'),
    })
    expect(await nostro(cwd, ['export', '--destination', 'books', '--batch', '1', '--entity', 'alpha'])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('Batch 1 of books is for entity (all).'),
    })
  })

  it('quotes a destination name with a comma in the text listing', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    expect((await nostro(cwd, ['export', '--destination', 'east, "main"'])).code).toBe(0)
    const text = await nostro(cwd, ['export', '--batches'])
    expect(text.code).toBe(0)
    const [head, row, end] = text.stdout.split('\r\n')
    expect(head).toBe('destination,number,format,first_seq,last_seq,entity,line_count,totals,checksum,created_at')
    expect(row).toMatch(new RegExp(`^"east, ""main""",1,csv,1,1,,2,${USDC.replace(':', ':')}=10\\.0000000,[0-9a-f]{64},\\d{4}-`))
    expect(end).toBe('')
  })

  it('keeps an entity batch to that entity: its control totals count only its lines', async () => {
    const cwd = await migrated()
    await withStore(cwd, (store) => store.transaction((tx) => tx.insertEntity({ tenantId: T, id: 'alpha', name: 'Alpha' })))
    // One entry, half Alpha's: the batch counts and totals Alpha's line only.
    await post(cwd, '2026-10-05', [
      { account: 'assets:wallet', side: 'debit', value: '10', entity: 'alpha' },
      { account: 'income:sales', side: 'credit', value: '10' },
    ])
    const first = await nostro(cwd, ['export', '--destination', 'alpha-books', '--entity', 'alpha', '--output', 'a1.csv'])
    expect(first).toMatchObject({ code: 0, stdout: `Batch 1: wrote 1 journal line(s) to ${join(cwd, 'a1.csv')}.\n` })
    const [batch] = JSON.parse((await nostro(cwd, ['export', '--batches', '--destination', 'alpha-books', '--json'])).stdout) as Record<string, unknown>[]
    expect(batch).toMatchObject({ entity: 'alpha', lineCount: 1, totals: { [USDC]: '10.0000000' } })

    await receipt(cwd, '2026-10-06', '1')
    expect(await nostro(cwd, ['export', '--destination', 'alpha-books'])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('alpha-books receives entity alpha (batch 1); a different --entity is refused.'),
    })
  })

  it('totals each asset of a batch, sorted by asset id', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    await post(cwd, '2026-10-05', [
      { account: 'expenses:fees', side: 'debit', value: '0.5', asset: NATIVE },
      { account: 'assets:wallet', side: 'credit', value: '0.5', asset: NATIVE },
    ], 'Network fee')
    expect((await nostro(cwd, ['export', '--destination', 'books', '--output', 'b1.csv'])).code).toBe(0)
    const [batch] = JSON.parse((await nostro(cwd, ['export', '--batches', '--json'])).stdout) as { totals: Record<string, string>; lineCount: number }[]
    expect(batch!.lineCount).toBe(4)
    expect(Object.entries(batch!.totals)).toEqual([['native', '0.5000000'], [USDC, '10.0000000']])
  })

  it('reads past the first page of new entries when it numbers a batch', async () => {
    const cwd = await migrated()
    await withStore(cwd, (store) => store.transaction(async (tx) => {
      for (let i = 0; i < 501; i++) {
        await tx.postJournalEntry({
          tenantId: T, kind: 'manual', effectiveAt: new Date('2026-10-05T12:00:00Z'), description: `Receipt ${i}`,
          lines: [
            { account: 'assets:wallet', role: 'other', side: 'debit', amount: Money.parse('1', USDC) },
            { account: 'income:sales', role: 'other', side: 'credit', amount: Money.parse('1', USDC) },
          ],
        })
      }
    }))
    const run = await nostro(cwd, ['export', '--destination', 'books', '--output', 'big.csv'])
    expect(run).toMatchObject({ code: 0, stdout: `Batch 1: wrote 1002 journal line(s) to ${join(cwd, 'big.csv')}.\n` })
    const [batch] = JSON.parse((await nostro(cwd, ['export', '--batches', '--json'])).stdout) as Record<string, unknown>[]
    expect(batch).toMatchObject({ firstSeq: 1, lastSeq: 501, lineCount: 1002, totals: { [USDC]: '501.0000000' } })
  }, 60_000)

  it('prints the full command to write a claimed Xero batch again', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    writeFileSync(join(cwd, 'map.json'), JSON.stringify({ 'assets:wallet': 'Wallet', 'income:sales': 'Sales' }))
    // A directory in the way makes the rename fail after the batch is claimed.
    mkdirSync(join(cwd, 'x.csv', 'inner'), { recursive: true })
    const failed = await nostro(cwd, [
      'export', '--destination', 'xero-books', '--format', 'xero', '--account-map', 'map.json', '--tax-rate', 'Tax Exempt',
      '--asset', USDC, '--decimals', '3', '--output', 'x.csv', '--force',
    ])
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain('Batch 1 of xero-books was claimed but not written (')
    expect(failed.stderr).toContain(
      `Nothing is lost; write it with:\n  nostro export --destination xero-books --batch 1 --format xero --account-map map.json --tax-rate "Tax Exempt" --asset ${USDC} --decimals 3 --output x.csv\n`,
    )
    expect(readdirSync(cwd).filter((f) => f.endsWith('.partial'))).toEqual([])
  })

  it('names no --output in the command to write again when stdout failed after the claim', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    let stderr = ''
    const code = await main(['export', '--destination', 'books'], {
      stdout: { write: () => { throw new Error('write EPIPE') } },
      stderr: { write: (s) => ((stderr += s), true) },
      env: {},
      cwd,
    })
    expect(code).toBe(1)
    expect(stderr).toBe('nostro: Batch 1 of books was claimed but not written (write EPIPE). Nothing is lost; write it with:\n  nostro export --destination books --batch 1\n')
    const again = await nostro(cwd, ['export', '--destination', 'books', '--batch', '1'])
    expect(again.code).toBe(0)
    expect(rows(again.stdout)).toHaveLength(3)
  })

  it('takes the format of a quickbooks, xero or beancount destination from its batches, and names a missing map', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    writeFileSync(join(cwd, 'map.json'), JSON.stringify({ 'assets:wallet': 'Wallet', 'income:sales': 'Sales' }))
    writeFileSync(join(cwd, 'c.json'), JSON.stringify({ [USDC]: 'USDC' }))
    const cases = [['quickbooks', ['--account-map', 'map.json']], ['xero', ['--account-map', 'map.json']], ['beancount', ['--commodity-map', 'c.json']]] as const
    for (const [format, map] of cases) {
      const first = await nostro(cwd, ['export', '--destination', format, '--format', format, ...map, '--output', `${format}-1.txt`])
      expect(first.code, first.stderr).toBe(0)
      const written = readFileSync(join(cwd, `${format}-1.txt`), 'utf8')

      // The batch fixes the format; the map is not stored with it.
      const missing = await nostro(cwd, ['export', '--destination', format, '--batch', '1'])
      expect(missing, format).toMatchObject({ code: 2, stdout: '', stderr: expect.stringContaining(`Batch 1 of ${format} is ${format}; pass ${map[0]} <file> to write it again.`) })
      for (const extra of [[], ['--format', format]]) {
        const again = await nostro(cwd, ['export', '--destination', format, '--batch', '1', ...extra, ...map, '--output', `${format}-again.txt`, '--force'])
        expect(again.code, `${format} ${extra.join(' ')}: ${again.stderr}`).toBe(0)
        expect(readFileSync(join(cwd, `${format}-again.txt`), 'utf8'), format).toBe(written)
      }
      // Options the batch's format does not take are still refused.
      const wrong = format === 'beancount' ? ['--account-map', 'map.json'] : ['--commodity-map', 'c.json']
      expect((await nostro(cwd, ['export', '--destination', format, '--batch', '1', ...map, ...wrong])).stderr, format).toMatch(/only applies to/)
    }
    expect((await nostro(cwd, ['export', '--destination', 'quickbooks', '--batch', '1', '--account-map', 'map.json', '--tax-rate', '0'])).stderr)
      .toContain('--tax-rate only applies to xero exports.')

    // The next batch of each destination, likewise; nothing is claimed by a refused run.
    await receipt(cwd, '2026-10-06', '1')
    for (const [format, map] of cases) {
      const refused = await nostro(cwd, ['export', '--destination', format])
      expect(refused, format).toMatchObject({ code: 2, stdout: '', stderr: expect.stringContaining(`${format} receives ${format} (batch 1); pass ${map[0]} <file>.`) })
    }
    const listed = async () => (JSON.parse((await nostro(cwd, ['export', '--batches', '--json'])).stdout) as { destination: string; number: number }[])
      .map((b) => `${b.destination} ${b.number}`).sort()
    expect(await listed()).toEqual(['beancount 1', 'quickbooks 1', 'xero 1'])
    for (const [format, map] of cases) {
      const next = await nostro(cwd, ['export', '--destination', format, ...map, '--output', `${format}-2.txt`])
      expect(next.code, `${format}: ${next.stderr}`).toBe(0)
    }
    expect(await listed()).toEqual(['beancount 1', 'beancount 2', 'quickbooks 1', 'quickbooks 2', 'xero 1', 'xero 2'])
    // A destination with no batch yet is csv unless --format says otherwise.
    expect((await nostro(cwd, ['export', '--destination', 'fresh', '--account-map', 'map.json'])).stderr).toContain('--account-map only applies to quickbooks and xero exports.')
  })

  it('prints the full command to write a claimed Beancount batch again', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    writeFileSync(join(cwd, 'c.json'), JSON.stringify({ [USDC]: 'USDC' }))
    mkdirSync(join(cwd, 'b.beancount', 'inner'), { recursive: true })
    const failed = await nostro(cwd, ['export', '--destination', 'ledger', '--format', 'beancount', '--commodity-map', 'c.json', '--output', 'b.beancount', '--force'])
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain('write it with:\n  nostro export --destination ledger --batch 1 --format beancount --commodity-map c.json --output b.beancount\n')
    rmSync(join(cwd, 'b.beancount'), { recursive: true })
    const again = await nostro(cwd, ['export', '--destination', 'ledger', '--batch', '1', '--format', 'beancount', '--commodity-map', 'c.json', '--output', 'b.beancount'])
    expect(again).toMatchObject({ code: 0, stdout: `Batch 1: wrote Beancount ledger to ${join(cwd, 'b.beancount')}.\n` })
    expect(existsSync(join(cwd, 'b.beancount'))).toBe(true)
  })
})

