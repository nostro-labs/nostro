/**
 * nostro import: directions, conflicts on every field, repeats within one
 * file, the text summaries, input it cannot read, and importing through
 * --api (dry runs, refusals, server-side conflicts and a failed request).
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MemoryStore } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '@nostro-labs/server'
import { main } from '../src/index.js'
import { A, B, migrated, nostro, workspace } from './helpers.js'

function file(cwd: string, name: string, text: string): string {
  writeFileSync(join(cwd, name), text)
  return name
}

interface Report {
  dryRun: boolean
  created: number
  wouldCreate: number
  skipped: number
  conflicts: { line: number; reference: string; reason: string }[]
  refused: { line: number; error: string }[]
}

const HEADER = 'reference,account,amount,direction,muxed_id,memo_text,payers,due,expires,meta.k'

describe('nostro import into a local database', () => {
  it('takes a direction column, and refuses a direction that is neither', async () => {
    const cwd = await migrated()
    const csv = `reference,account,amount,direction\nIN-1,${A},5,credit\nOUT-1,${A},3,debit\nODD-1,${A},1,sideways\n`
    const refused = await nostro(cwd, ['import', file(cwd, 'd.csv', csv), '--json'])
    expect(refused.code).toBe(1)
    expect((JSON.parse(refused.stdout) as Report).refused).toEqual([{ line: 4, error: 'direction must be credit or debit, not "sideways".' }])

    const ok = await nostro(cwd, ['import', file(cwd, 'd2.csv', csv.split('\n').slice(0, 3).join('\n') + '\n')])
    expect(ok).toMatchObject({ code: 0, stdout: 'Imported: 2 created, 0 already recorded, 0 conflict(s).\n' })
    const listed = JSON.parse((await nostro(cwd, ['expectations', '--json'])).stdout) as { reference: string; direction: string }[]
    expect(Object.fromEntries(listed.map((e) => [e.reference, e.direction]))).toEqual({ 'IN-1': 'credit', 'OUT-1': 'debit' })
  })

  it('names the first field that differs for every kind of field', async () => {
    const cwd = await migrated()
    const recorded = [
      `E-DIR,${A},5,credit,,,,,,`,
      `E-MUX,${A},5,,7,,,,,`,
      `E-MEMO,${A},5,,,hello,,,,`,
      `E-PAY,${A},5,,,,${B},,,`,
      `E-DUE,${A},5,,,,,2026-11-01,,`,
      `E-EXP,${A},5,,,,,,2026-12-01,`,
      `E-META,${A},5,,,,,,,v`,
    ]
    expect((await nostro(cwd, ['import', file(cwd, 'r.csv', `${HEADER}\n${recorded.join('\n')}\n`)])).code).toBe(0)
    const changed = [
      `E-DIR,${A},5,debit,,,,,,`,
      `E-MUX,${A},5,,8,,,,,`,
      `E-MEMO,${A},5,,,bye,,,,`,
      `E-PAY,${A},5,,,,,,,`,
      `E-DUE,${A},5,,,,,2026-11-02,,`,
      `E-EXP,${A},5,,,,,,,`,
      `E-META,${A},5,,,,,,,w`,
    ]
    const run = await nostro(cwd, ['import', file(cwd, 'c.csv', `${HEADER}\n${changed.join('\n')}\n`), '--json'])
    expect(run.code).toBe(1)
    const report = JSON.parse(run.stdout) as Report
    expect(report.conflicts.map((c) => [c.line, c.reference, c.reason])).toEqual([
      [2, 'E-DIR', 'differs in direction; the recorded expectation is unchanged'],
      [3, 'E-MUX', 'differs in muxedId; the recorded expectation is unchanged'],
      [4, 'E-MEMO', 'differs in memo; the recorded expectation is unchanged'],
      [5, 'E-PAY', 'differs in payers; the recorded expectation is unchanged'],
      [6, 'E-DUE', 'differs in dueAt; the recorded expectation is unchanged'],
      [7, 'E-EXP', 'differs in expiresAt; the recorded expectation is unchanged'],
      [8, 'E-META', 'differs in metadata; the recorded expectation is unchanged'],
    ])
    expect(report).toMatchObject({ created: 0, skipped: 0, refused: [] })
  })

  it('reports a row repeated in the same file with different fields', async () => {
    const cwd = await migrated()
    const different = await nostro(cwd, ['import', file(cwd, 'x.csv', `${HEADER}\nR-2,${A},5,,,,,,,\nR-2,${A},6,,,,,,,\n`)])
    expect(different).toMatchObject({
      code: 1,
      stdout: 'Refused 0 row(s); nothing was written.\nline 3: R-2 differs in amount; the recorded expectation is unchanged\n',
    })
    expect(JSON.parse((await nostro(cwd, ['expectations', '--json'])).stdout)).toEqual([])
  })

  it('skips a row repeated in the same file with the same fields, however many columns it fills', async () => {
    const cwd = await migrated()
    const rows = [
      `R-3,${A},5,,,,,,,`,
      `R-4,${A},6,debit,42,hello,${B},2026-02-01,2026-03-01,v`,
    ]
    const csv = `${HEADER}\n${rows[0]}\n${rows[0]}\n${rows[1]}\n${rows[1]}\n`
    const run = await nostro(cwd, ['import', file(cwd, 'same.csv', csv), '--json'])
    expect(run.code, run.stdout).toBe(0)
    expect(JSON.parse(run.stdout)).toMatchObject({ created: 2, skipped: 2, conflicts: [], refused: [] })
    expect((JSON.parse((await nostro(cwd, ['expectations', '--json'])).stdout) as { reference: string }[]).map((e) => e.reference).sort()).toEqual(['R-3', 'R-4'])
  })

  it('prints a dry run, an empty file, and only the first ten problems', async () => {
    const cwd = await migrated()
    expect(await nostro(cwd, ['import', file(cwd, 'ok.csv', `${HEADER}\nD-1,${A},5,,,,,,,\n`), '--dry-run'])).toMatchObject({
      code: 0,
      stdout: 'Dry run: 1 would be created, 0 already recorded, 0 conflict(s), 0 refused. Nothing was written.\n',
    })
    expect(await nostro(cwd, ['import', file(cwd, 'empty.csv', '')])).toMatchObject({
      code: 0,
      stdout: 'Imported: 0 created, 0 already recorded, 0 conflict(s).\n',
    })
    const bad = Array.from({ length: 12 }, (_, i) => `B-${i},nope,1,,,,,,,`).join('\n')
    const run = await nostro(cwd, ['import', file(cwd, 'bad.csv', `${HEADER}\n${bad}\n`)])
    expect(run.code).toBe(1)
    const out = run.stdout.split('\n')
    expect(out[0]).toBe('Refused 12 row(s); nothing was written.')
    expect(out.slice(1, 11).every((l) => /^line \d+: /.test(l))).toBe(true)
    expect(out[11]).toBe('... and 2 more (use --json for all)')
  })

  it('reads a JSON Lines number where no rounding can happen, and refuses lines that are not objects', async () => {
    const cwd = await migrated()
    const good = JSON.stringify({ reference: 1042, account: A, amount: '5' })
    const run = await nostro(cwd, ['import', file(cwd, 'n.ndjson', [good, JSON.stringify([1, 2]), '"text"', '{ broken', ''].join('\n')), '--json'])
    expect(run.code).toBe(1)
    expect((JSON.parse(run.stdout) as Report).refused).toEqual([
      { line: 2, error: 'each line must be a JSON object.' },
      { line: 3, error: 'each line must be a JSON object.' },
      { line: 4, error: 'not valid JSON.' },
    ])
    expect(await nostro(cwd, ['import', file(cwd, 'one.ndjson', `${good}\n`)])).toMatchObject({ code: 0 })
    const listed = JSON.parse((await nostro(cwd, ['expectations', '--json'])).stdout) as { reference: string }[]
    expect(listed.map((e) => e.reference)).toEqual(['1042'])
  })

  it('refuses input it cannot read or does not understand', async () => {
    const cwd = await migrated()
    for (const [argv, code, message] of [
      [[], 2, 'Give the file to import, or - for standard input.'],
      [['-'], 2, 'Standard input is not available here.'],
      [['missing.csv'], 1, 'Cannot read missing.csv: ENOENT.'],
      [[file(cwd, 'a.csv', 'reference,account\n'), '--format', 'xml'], 2, '--format takes csv or jsonl, not "xml".'],
      [[file(cwd, 'b.csv', 'reference,account\nX,' + A + '\n')], 2, 'The header must have a amount column.'],
    ] as const) {
      const run = await nostro(cwd, ['import', ...argv])
      expect(run, argv.join(' ')).toMatchObject({ code, stdout: '' })
      expect(run.stderr, argv.join(' ')).toContain(message)
    }
  })

  it('reads a byte-order mark as nothing, from standard input', async () => {
    const cwd = await migrated()
    let out = ''
    const code = await main(['import', '-', '--format', 'csv', '--json'], {
      stdout: { write: (s) => ((out += s), true) },
      stderr: { write: () => true },
      env: {},
      cwd,
      readStdin: async () => `\uFEFFreference,account,amount\nBOM-1,${A},2\n`,
    })
    expect(code).toBe(0)
    expect(JSON.parse(out)).toMatchObject({ created: 1, refused: [] })
  })
})

const KEY = 'import-remote-'.padEnd(40, '3')
const env = { NOSTRO_API_KEY: KEY }

describe('nostro import --api', () => {
  let store: MemoryStore
  let server: ReturnType<typeof createServer>
  let api: string
  beforeAll(async () => {
    store = new MemoryStore()
    server = createServer({ store, authenticate: apiKeys({ [KEY]: 'acme' }) })
    await server.listen({ port: 0, host: '127.0.0.1' })
    api = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`
  })
  afterAll(async () => {
    await server.close()
  })

  const references = async () => (await store.listExpectations({ tenantId: 'acme' })).map((e) => e.reference).sort()

  it('checks a file without writing, and writes nothing when a row is refused', async () => {
    const cwd = workspace()
    const dry = await nostro(cwd, ['import', file(cwd, 'a.csv', `reference,account,amount\nAPI-1,${A},5\nAPI-2,${A},6\n`), '--api', api, '--dry-run', '--json'], { env })
    expect(dry.code, dry.stderr).toBe(0)
    expect(JSON.parse(dry.stdout)).toMatchObject({ dryRun: true, created: 0, wouldCreate: 2, skipped: 0 })
    expect(await references()).toEqual([])

    const refused = await nostro(cwd, ['import', file(cwd, 'b.csv', `reference,account,amount\nAPI-1,${A},5\nAPI-2,nope,6\n`), '--api', api], { env })
    expect(refused.code).toBe(1)
    expect(refused.stdout).toMatch(/^Refused 1 row\(s\); nothing was written\.\nline 3: /)
    expect(await references()).toEqual([])
  })

  it('reports what was recorded before the server refused a row the file check passed', async () => {
    const cwd = workspace()
    // A negative amount gets past the file check; the server refuses it, after the row before it.
    const run = await nostro(cwd, ['import', file(cwd, 'neg.csv', `reference,account,amount\nNEG-1,${A},5\nNEG-2,${A},-6\n`), '--api', api], { env })
    expect(run).toMatchObject({
      code: 1,
      stdout: 'Imported 1 before an error; 0 already recorded, 0 conflict(s), 1 refused. Run again; already recorded rows will be skipped.\n' +
        'line 3: item.amount has the wrong format.\n',
    })
    expect((await references()).filter((r) => r.startsWith('NEG-'))).toEqual(['NEG-1'])
  })

  it('skips every row a second run finds recorded, and a row repeated in the file', async () => {
    const cwd = workspace()
    const csv = `${HEADER}\nRE-1,${A},5,,,,,,,\nRE-2,${A},6,debit,43,hello,${B},2026-02-01,2026-03-01,v\nRE-2,${A},6,debit,43,hello,${B},2026-02-01,2026-03-01,v\n`
    const first = await nostro(cwd, ['import', file(cwd, 're.csv', csv), '--api', api, '--json'], { env })
    expect(first.code, first.stdout + first.stderr).toBe(0)
    expect(JSON.parse(first.stdout)).toMatchObject({ created: 2, skipped: 1, conflicts: [], refused: [] })
    const again = await nostro(cwd, ['import', 're.csv', '--api', api, '--json'], { env })
    expect(again.code, again.stdout + again.stderr).toBe(0)
    expect(JSON.parse(again.stdout)).toMatchObject({ created: 0, skipped: 3, conflicts: [], refused: [] })
    // A row that really differs is still a conflict.
    const changed = await nostro(cwd, ['import', file(cwd, 're2.csv', `${HEADER}\nRE-1,${A},7,,,,,,,\n`), '--api', api, '--json'], { env })
    expect(changed.code).toBe(1)
    expect(JSON.parse(changed.stdout).conflicts).toEqual([{ line: 2, reference: 'RE-1', reason: 'differs in amount; the recorded expectation is unchanged' }])
    expect((await references()).filter((r) => r.startsWith('RE-'))).toEqual(['RE-1', 'RE-2'])
  })

  it('imports, then reports a muxed id the server already gave to another row', async () => {
    const cwd = workspace()
    const ok = await nostro(cwd, ['import', file(cwd, 'c.csv', `reference,account,amount\nAPI-3,${A},5\nAPI-4,${A},6\n`), '--api', api], { env })
    expect(ok).toMatchObject({ code: 0, stdout: 'Imported: 2 created, 0 already recorded, 0 conflict(s).\n' })

    const csv = `reference,account,amount,muxed_id\nAPI-5,${A},5,77\nAPI-6,${A},6,77\n`
    const run = await nostro(cwd, ['import', file(cwd, 'm.csv', csv), '--api', api], { env })
    expect(run.code).toBe(1)
    expect(run.stdout).toBe(
      'Imported 1 before an error; 0 already recorded, 1 conflict(s), 0 refused. Run again; already recorded rows will be skipped.\n' +
        'line 3: API-6 differs from the recorded expectation; the recorded expectation is unchanged\n',
    )
    expect((await references()).filter((r) => r.startsWith('API-'))).toEqual(['API-3', 'API-4', 'API-5'])
  })

  it('counts what was recorded when a later request fails', async () => {
    const cwd = workspace()
    const rows = Array.from({ length: 101 }, (_, i) => `BIG-${String(i).padStart(3, '0')},${A},1`).join('\n')
    const name = file(cwd, 'big.csv', `reference,account,amount\n${rows}\n`)
    const real = globalThis.fetch
    let batches = 0
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/v1/expectations/batch') && ++batches === 2) {
        return new Response(JSON.stringify({ type: 'about:blank', title: 'Unavailable', status: 503, code: 'unavailable', detail: 'try later' }), {
          status: 503, headers: { 'content-type': 'application/problem+json' },
        })
      }
      return real(input, init)
    })
    try {
      const run = await nostro(cwd, ['import', name, '--api', api, '--json'], { env })
      expect(run.code).toBe(1)
      const report = JSON.parse(run.stdout) as Report
      expect(report).toMatchObject({ dryRun: false, wouldCreate: 101, conflicts: [] })
      expect(report.refused).toEqual([{ line: 102, error: 'request failed after 100 row(s) were recorded: try later. Run again; already recorded rows will be skipped.' }])
    } finally {
      vi.unstubAllGlobals()
    }
    expect((await references()).filter((r) => r.startsWith('BIG-'))).toHaveLength(100)
  }, 60_000)
})
