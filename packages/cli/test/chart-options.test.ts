/**
 * nostro chart: the default chart as text, rules without a label or a
 * predicate, set --json, history as text and JSON, an unreadable file, extra
 * arguments, a missing version, and chart move --effective-at.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CHART_ROLES, DEFAULT_CHART } from '@nostro-labs/nostro'
import { FakeHorizon } from 'nostro-testkit'
import { A, B, migrated, nostro } from './helpers.js'

const CHART = {
  ...DEFAULT_CHART,
  unapplied: '2100-unapplied',
  rules: [
    { counterparty: B, account_code: '2150-b' },
    { label: 'all-else', account_code: '2199-rest' },
  ],
}

describe('nostro chart show, set and history', () => {
  it('shows the default chart as text, and says history is empty', async () => {
    const cwd = await migrated()
    const shown = await nostro(cwd, ['chart', 'show'])
    expect(shown.code, shown.stderr).toBe(0)
    const lines = shown.stdout.split('\n')
    expect(lines.slice(0, 3)).toEqual(['No stored chart: posting uses the default chart.', '', expect.stringMatching(/^Role +Code$/)])
    expect(lines[3]).toBe(`cash${' '.repeat(lines[2]!.indexOf('Code') - 4)}${DEFAULT_CHART.cash}`)
    expect(lines).toHaveLength(CHART_ROLES.length + 5)
    expect(shown.stdout).not.toContain('Rules, first match wins')

    expect(await nostro(cwd, ['chart', 'history'])).toMatchObject({ code: 0, stdout: 'No stored chart: posting uses the default chart.\n' })
    expect(JSON.parse((await nostro(cwd, ['chart', 'history', '--json'])).stdout)).toEqual({ versions: [] })
  })

  it('stores a chart with --json, then shows its rules by number or label, and (everything) for a rule with no test', async () => {
    const cwd = await migrated()
    writeFileSync(join(cwd, 'chart.json'), JSON.stringify(CHART))
    const set = await nostro(cwd, ['chart', 'set', 'chart.json', '--json'])
    expect(set.code, set.stderr).toBe(0)
    const stored = JSON.parse(set.stdout) as { version: number; note: string | null; createdAt: string; chart: { rules: unknown[] } }
    expect(stored).toMatchObject({ version: 1, note: null, chart: { unapplied: '2100-unapplied', rules: CHART.rules } })

    const shown = await nostro(cwd, ['chart', 'show'])
    expect(shown.stdout.startsWith(`Chart version 1, set ${stored.createdAt}\n\n`)).toBe(true)
    const rules = shown.stdout.slice(shown.stdout.indexOf('\nRules, first match wins:\n') + 1).split('\n')
    expect(rules[0]).toBe('Rules, first match wins:')
    expect(rules[1]).toMatch(/^Rule +Matches +Code$/)
    expect(rules[2]).toMatch(new RegExp(`^#0 +counterparty=${B} +2150-b$`))
    expect(rules[3]).toMatch(/^all-else +\(everything\) +2199-rest$/)

    const history = await nostro(cwd, ['chart', 'history'])
    expect(history.stdout.split('\n')[1]).toBe(`1        ${stored.createdAt}  2`)
    expect(JSON.parse((await nostro(cwd, ['chart', 'history', '--json'])).stdout)).toEqual({ versions: [stored] })
  })

  it('refuses extra arguments, a version it does not have, and a file it cannot read', async () => {
    const cwd = await migrated()
    writeFileSync(join(cwd, 'broken.json'), '{ not json')
    for (const [argv, message] of [
      [['chart', 'show', 'extra'], 'Unexpected argument "extra".'],
      [['chart', 'history', 'extra'], 'Unexpected argument "extra".'],
      [['chart', 'move', 'extra', '--from', 'a', '--to', 'b'], 'Unexpected argument "extra".'],
      [['chart', 'show', '--version', '3'], 'Tenant default has no chart version 3.'],
      [['chart', 'set'], 'chart set requires a JSON file: nostro chart set <file> [--note <text>].'],
      [['chart', 'set', 'missing.json'], `Cannot read chart file ${join(cwd, 'missing.json')}: ENOENT: no such file or directory, open '${join(cwd, 'missing.json')}'`],
      [['chart', 'set', 'broken.json'], `Cannot read chart file ${join(cwd, 'broken.json')}: `],
    ] as const) {
      const run = await nostro(cwd, [...argv])
      expect(run, argv.join(' ')).toMatchObject({ code: 2, stdout: '' })
      expect(run.stderr.startsWith(`nostro: ${message}`), run.stderr).toBe(true)
    }
    expect(JSON.parse((await nostro(cwd, ['chart', 'history', '--json'])).stdout)).toEqual({ versions: [] })
  })
})

describe('nostro chart move --effective-at', () => {
  it('dates the move it posts', async () => {
    const h = new FakeHorizon()
    h.payment(10, B, A, '25', { memo: 'INV-1042' })
    const cwd = await migrated()
    for (const argv of [['sync', '--account', A], ['reconcile']]) {
      const run = await nostro(cwd, argv, { fetch: h.fetch })
      expect(run.code, run.stderr).toBe(0)
    }
    const run = await nostro(cwd, ['chart', 'move', '--from', 'liabilities:unapplied-receipts', '--to', 'liabilities:held', '--effective-at', '2026-11-01'])
    expect(run).toMatchObject({ code: 0, stdout: 'Moved 1 balance(s) from "liabilities:unapplied-receipts" to "liabilities:held" (assets: native).\n' })
    const exported = (await nostro(cwd, ['export'])).stdout.split('\n')
    const moved = exported.filter((line) => line.includes('liabilities:held'))
    // Both lines of the move entry, the debit and the credit, carry its date.
    expect(moved).toHaveLength(2)
    expect(moved.every((line) => line.includes('2026-11-01T00:00:00.000Z'))).toBe(true)
    expect(exported.filter((line) => line.includes('2026-11-01T00:00:00.000Z'))).toHaveLength(2)
  })
})
