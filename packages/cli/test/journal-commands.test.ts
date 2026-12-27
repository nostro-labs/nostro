/**
 * nostro journal post (lines as JSON, every audit option), journal reverse
 * and journal show, as text and JSON.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { asset } from '@nostro-labs/nostro'
import { migrated, nostro } from './helpers.js'

const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')

interface EntryJson {
  id: string
  seq: number
  kind: string
  movementId: string | null
  postingNo: number | null
  reversesEntryId: string | null
  effectiveAt: string
  description: string
  lines: { account: string; entityId: string | null; role: string; side: string; amount: string; asset: string; dimensions: unknown }[]
  reversal?: EntryJson | null
}

describe('nostro journal', () => {
  let cwd: string
  let rent: EntryJson
  beforeAll(async () => {
    cwd = await migrated()
    const created = await nostro(cwd, ['entity', 'create', '--id', 'alpha', '--name', 'Alpha'])
    if (created.code !== 0) throw new Error(created.stderr)
    const posted = await nostro(cwd, [
      'journal', 'post', '--description', 'Office rent', '--reason', 'Lease 7', '--note', 'October', '--posted-by', 'ops',
      '--effective-at', '2026-10-01', '--json',
      '--lines-json', JSON.stringify([
        { account: 'expenses:rent', role: 'other', side: 'debit', amount: '12.5', asset: USDC, entityId: 'alpha' },
        { account: 'liabilities:landlord', role: 'other', side: 'credit', amount: 12.5, asset: USDC },
      ]),
    ])
    if (posted.code !== 0) throw new Error(posted.stderr)
    rent = JSON.parse(posted.stdout) as EntryJson
  }, 30_000)

  it('posts lines given as JSON, with an entity on one of them and a number for an amount', () => {
    expect(rent).toMatchObject({
      kind: 'manual', movementId: null, postingNo: null, reversesEntryId: null,
      effectiveAt: '2026-10-01T00:00:00.000Z', description: 'Office rent (Reason: Lease 7) (Note: October) [by ops]',
    })
    expect(rent.lines).toEqual([
      { account: 'expenses:rent', entityId: 'alpha', role: 'other', side: 'debit', amount: '12.5000000', asset: USDC, dimensions: null },
      { account: 'liabilities:landlord', entityId: null, role: 'other', side: 'credit', amount: '12.5000000', asset: USDC, dimensions: null },
    ])
  })

  it('takes the asset of a --line as XLM, native or a full id, and applies --entity to every line', async () => {
    const run = await nostro(cwd, [
      'journal', 'post', '--description', 'Mixed', '--reason', 'Test', '--entity', 'alpha', '--json',
      '--line', 'expenses:fees:other:debit:1:XLM', '--line', 'liabilities:payable:other:credit:1:native',
      '--line', `expenses:rent:other:debit:2:${USDC}`, '--line', `liabilities:landlord:other:credit:2:${USDC}`,
    ])
    expect(run.code, run.stderr).toBe(0)
    const entry = JSON.parse(run.stdout) as EntryJson
    expect(entry.lines.map((l) => [l.account, l.asset, l.amount, l.entityId])).toEqual([
      ['expenses:fees', 'native', '1.0000000', 'alpha'],
      ['liabilities:payable', 'native', '1.0000000', 'alpha'],
      ['expenses:rent', USDC, '2.0000000', 'alpha'],
      ['liabilities:landlord', USDC, '2.0000000', 'alpha'],
    ])
  })

  it('refuses lines JSON that is not an array', async () => {
    expect(await nostro(cwd, ['journal', 'post', '--description', 'd', '--reason', 'r', '--lines-json', '{"account":"x"}'])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('Invalid --lines-json: lines-json must be an array'),
    })
  })

  it('shows an entry with its entity, then the reversal that undoes it', async () => {
    const before = await nostro(cwd, ['journal', 'show', rent.id])
    expect(before).toMatchObject({
      code: 0,
      stdout: `Entry ${rent.id} (manual, seq ${rent.seq})\n  1. debit 12.5000000 expenses:rent [alpha]\n  2. credit 12.5000000 liabilities:landlord\n`,
    })
    expect(JSON.parse((await nostro(cwd, ['journal', 'show', rent.id, '--json'])).stdout)).toMatchObject({ id: rent.id, reversal: null })

    // --note stands in for --reason.
    const reversed = await nostro(cwd, ['journal', 'reverse', rent.id, '--note', 'Wrong month', '--posted-by', 'ops', '--effective-at', '2026-10-15', '--json'])
    expect(reversed.code, reversed.stderr).toBe(0)
    const reversal = JSON.parse(reversed.stdout) as EntryJson
    expect(reversal).toMatchObject({ kind: 'manual', reversesEntryId: rent.id, effectiveAt: '2026-10-15T00:00:00.000Z' })
    expect(reversal.description).toContain('Wrong month')
    expect(reversal.description).toContain('[by ops]')
    expect(reversal.lines.map((l) => [l.account, l.side, l.amount])).toEqual([
      ['expenses:rent', 'credit', '12.5000000'],
      ['liabilities:landlord', 'debit', '12.5000000'],
    ])

    const after = await nostro(cwd, ['journal', 'show', rent.id])
    expect(after.stdout.endsWith(`\nReversed by ${reversal.id}.\n`)).toBe(true)
    const json = JSON.parse((await nostro(cwd, ['journal', 'show', rent.id, '--json'])).stdout) as EntryJson
    expect(json.reversal).toMatchObject({ id: reversal.id, reversesEntryId: rent.id })

    // Exactly once.
    const again = await nostro(cwd, ['journal', 'reverse', rent.id, '--reason', 'Again'])
    expect(again.code).not.toBe(0)
    expect(again.stdout).toBe('')
  })

  it('says what it posted when it reverses an entry', async () => {
    const fresh = await migrated()
    const posted = JSON.parse((await nostro(fresh, ['journal', 'post', '--description', 'Deposit', '--reason', 'r', '--json',
      '--line', 'assets:deposits:other:debit:3', '--line', 'liabilities:landlord:other:credit:3'])).stdout) as EntryJson
    const run = await nostro(fresh, ['journal', 'reverse', posted.id, '--reason', 'Returned'])
    expect(run.code, run.stderr).toBe(0)
    expect(run.stdout).toMatch(new RegExp(`^Reversed ${posted.id} with [0-9a-f-]{36}\\.\\n$`))
  })

  it('names an unknown entry', async () => {
    expect(await nostro(await migrated(), ['journal', 'show', '00000000-0000-4000-8000-000000000000'])).toMatchObject({
      code: 2,
      stdout: '',
      stderr: expect.stringContaining('Unknown journal entry 00000000-0000-4000-8000-000000000000.'),
    })
  })

  it('needs an entry id and a reason', async () => {
    for (const [argv, message] of [
      [['reverse'], 'journal reverse requires an entry id.'],
      [['reverse', ' '], 'journal reverse requires an entry id.'],
      [['reverse', rent.id], 'journal reverse requires --reason <text>.'],
      [['reverse', rent.id, '--reason', ' '], 'journal reverse requires --reason <text>.'],
      [['show'], 'journal show requires an entry id.'],
      [['show', ''], 'journal show requires an entry id.'],
    ] as const) {
      const run = await nostro(cwd, ['journal', ...argv])
      expect(run, argv.join(' ')).toMatchObject({ code: 2, stdout: '' })
      expect(run.stderr, argv.join(' ')).toContain(message)
    }
  })
})
