/**
 * nostro review: evidence it cannot read, exceptions with no movement, closing
 * and dismissing, input that ends at every question, refusals, a change made
 * by someone else meanwhile, --code, and more than one page of exceptions.
 */
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ExceptionRecord, Json, Movement } from '@nostro-labs/nostro'
import { Money, NATIVE } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { candidatesOf, describe as describeException } from '../src/commands/review.js'
import { main } from '../src/index.js'
import { A, migrated, nostro } from './helpers.js'

const T = 'default'

/** Runs `nostro review` with scripted answers; a function answer runs first, then gives its text. Null ends input. */
async function review(cwd: string, answers: readonly (string | (() => Promise<string>))[], argv: readonly string[] = ['review']) {
  const queue = [...answers]
  let stdout = ''
  let stderr = ''
  const code = await main(argv, {
    stdout: { write: (s) => ((stdout += s), true) },
    stderr: { write: (s) => ((stderr += s), true) },
    env: {},
    cwd,
    interactive: true,
    prompt: async (question) => {
      stdout += question
      const next = queue.shift()
      if (next === undefined) return null
      return typeof next === 'string' ? next : next()
    },
  })
  return { code, stdout, stderr }
}

interface Opened { cwd: string; ids: string[] }

/** One expectation per exception (INV-1, INV-2, ...) for 25 XLM, each with an exception and no movement. */
async function exceptions(evidence: readonly (Json | undefined)[]): Promise<Opened> {
  const cwd = await migrated()
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  try {
    return await store.transaction(async (tx) => {
      const ids: string[] = []
      for (const [i, ev] of evidence.entries()) {
        const e = await tx.insertExpectation({ tenantId: T, reference: `INV-${i + 1}`, account: A, amount: Money.parse('25', NATIVE) })
        const x = await tx.openException({
          tenantId: T, code: 'EXPECTATION_EXPIRED', expectationId: e.id, account: A, amount: Money.parse('1', NATIVE), detail: `exception ${i + 1}`,
          ...(ev === undefined ? {} : { evidence: ev }),
        })
        ids.push(x.id)
      }
      return { cwd, ids }
    })
  } finally {
    await store.close()
  }
}

const status = async (cwd: string, id: string) => (JSON.parse((await nostro(cwd, ['show', id, '--json'])).stdout) as { exception: { status: string } }).exception.status

describe('reading candidates from evidence', () => {
  it('returns null for evidence of another shape, and skips candidates it cannot read', () => {
    expect(candidatesOf(null)).toBeNull()
    expect(candidatesOf('text')).toBeNull()
    expect(candidatesOf({ candidates: 'none' })).toBeNull()
    expect(candidatesOf({ candidates: [
      null,
      'INV-1',
      { reference: 'INV-2', remaining: '5' },
      { reference: 'INV-3', remaining: '5', score: 0.5, asset: 7, signals: 'memo' },
      { reference: 'INV-4', remaining: '6', score: 0.25, asset: 'native', signals: [null, 'x', { reason: 3 }, { reason: 'memo names it' }] },
    ] })).toEqual([
      { reference: 'INV-3', remaining: '5', asset: '', score: 0.5, reasons: [] },
      { reference: 'INV-4', remaining: '6', asset: 'native', score: 0.25, reasons: ['memo names it'] },
    ])
  })

  it('describes an exception with no movement, with no candidates, or evidence it cannot show', () => {
    const x = { id: 'x-1', code: 'EXPECTATION_EXPIRED', status: 'open', openedAt: new Date('2026-10-05T12:00:00Z'), detail: 'late\u0007' } as ExceptionRecord
    expect(describeException(x, null, [])).toBe('EXPECTATION_EXPIRED  open  opened 2026-10-05 12:00 UTC  (x-1)\n  late\\u0007\n  candidates: none\n')
    expect(describeException(x, null, null)).toContain('\n  evidence: not in a form this review shows (see "nostro exceptions --json")\n')
    const movement = { direction: 'credit', amount: Money.parse('2', NATIVE), counterparty: null, memo: null, ledger: 9, txHash: null } as unknown as Movement
    expect(describeException(x, movement, [{ reference: 'INV-1', remaining: '2', asset: 'native', score: 1, reasons: [] }])).toBe(
      'EXPECTATION_EXPIRED  open  opened 2026-10-05 12:00 UTC  (x-1)\n  late\\u0007\n' +
        '  payment: credit 2.0000000 XLM from -\n  memo: -   ledger 9   transaction -\n' +
        '  candidates:\n    1. INV-1  owing 2 native  score 1.00\n',
    )
  })
})

describe('nostro review of exceptions without a movement', () => {
  it('says when there is nothing to review', async () => {
    expect(await review(await migrated(), [])).toMatchObject({ code: 0, stdout: 'No open exceptions.\n' })
  })

  it('refuses an unknown --code, and reviews only the code asked for', async () => {
    const { cwd } = await exceptions([undefined])
    const bad = await review(cwd, [], ['review', '--code', 'NOPE'])
    expect(bad.code).toBe(2)
    expect(bad.stderr).toContain('--code takes one of UNMATCHED_NO_CANDIDATE, ')
    expect(bad.stderr).toContain('; not "NOPE".')
    expect(await review(cwd, [], ['review', '--code', 'OVERPAYMENT'])).toMatchObject({ code: 0, stdout: 'No open exceptions.\n' })
    const asked = await review(cwd, ['q'], ['review', '--code', 'EXPECTATION_EXPIRED'])
    expect(asked.stdout).toContain('EXPECTATION_EXPIRED  open')
  })

  it('offers no candidates when the evidence has none, and closes the exception as resolved', async () => {
    const { cwd, ids } = await exceptions([undefined])
    const run = await review(cwd, ['a', 'close', 'paid by bank transfer'])
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('  exception 1\n  evidence: not in a form this review shows (see "nostro exceptions --json")\n')
    expect(run.stdout).toContain('[r] apply to a reference  [i] ignore  [c] close  [d] dismiss  [s] skip  [q] quit\n> ')
    expect(run.stdout).toContain('There are no candidates; use r to type a reference.\n')
    expect(run.stdout).toContain(`Exception ${ids[0]} (EXPECTATION_EXPIRED) is resolved.\n`)
    expect(run.stdout).not.toContain('Movement ')
    expect(run.stdout.endsWith('Reviewed 1, decided 1.\n')).toBe(true)
    expect(await status(cwd, ids[0]!)).toBe('resolved')
  })

  it('dismisses with d and with dismiss, and closes with c', async () => {
    const { cwd, ids } = await exceptions([undefined, undefined, undefined])
    const run = await review(cwd, ['d', 'not ours', 'dismiss', 'duplicate', 'c', 'settled'])
    expect(run.stdout).toContain(`Exception ${ids[0]} (EXPECTATION_EXPIRED) is dismissed.\n`)
    expect(run.stdout).toContain(`Exception ${ids[1]} (EXPECTATION_EXPIRED) is dismissed.\n`)
    expect(run.stdout).toContain(`Exception ${ids[2]} (EXPECTATION_EXPIRED) is resolved.\n`)
    expect(run.stdout.endsWith('Reviewed 3, decided 3.\n')).toBe(true)
  })

  it('keeps a candidate it cannot find as the evidence recorded it', async () => {
    const evidence = { candidates: [{ reference: 'GONE-9', remaining: '4.5', asset: 'native', score: 0.4 }, { reference: 'INV-1', remaining: '1', asset: 'native', score: 0.9, signals: [{ reason: 'amount' }] }] }
    const { cwd } = await exceptions([evidence])
    const run = await review(cwd, ['q'])
    expect(run.stdout).toContain('  candidates:\n    1. GONE-9  owing 4.5 native  score 0.40\n    2. INV-1  owing 25.0000000 native  score 0.90  (amount)\n')
    expect(run.stdout).toContain('[a] apply to candidate  [r] apply to a reference')
  })

  it('stops, changing nothing, when input ends at any question', async () => {
    const evidence = { candidates: [{ reference: 'INV-1', remaining: '25', asset: 'native', score: 0.9 }] }
    for (const answers of [[], ['i'], ['c'], ['a'], ['reference'], ['r', '', 'INV-1'], ['a', '1', '2'], ['a', '1']]) {
      const { cwd, ids } = await exceptions([evidence])
      const run = await review(cwd, answers)
      expect(run.code, answers.join(' ')).toBe(0)
      expect(run.stdout.endsWith('Reviewed 1, decided 0.\n'), answers.join(' ')).toBe(true)
      expect(await status(cwd, ids[0]!), answers.join(' ')).toBe('open')
      if (answers[1] === '') expect(run.stdout).toContain('A reference is needed.\n')
    }
  }, 60_000)

  it('shows a refusal and its reason, then takes another choice', async () => {
    const { cwd, ids } = await exceptions([undefined])
    const run = await review(cwd, ['r', 'INV-1', '1.5', 'split', 's'])
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('Note (required, why this is right): Refused: action: this exception is about no movement: close it instead Nothing was changed.\n')
    expect(run.stdout.endsWith('Reviewed 1, decided 0.\n')).toBe(true)
    expect(await status(cwd, ids[0]!)).toBe('open')
  })

  it('moves on when someone else closed the exception while it was on screen', async () => {
    const { cwd, ids } = await exceptions([undefined])
    const closedElsewhere = async () => {
      const other = await nostro(cwd, ['resolve', ids[0]!, '--close', '--dismiss', '--note', 'done elsewhere'])
      if (other.code !== 0) throw new Error(other.stderr)
      return 'my note'
    }
    const run = await review(cwd, ['c', closedElsewhere])
    expect(run.code).toBe(0)
    expect(run.stdout).toContain(`Note (required, why this is right): Not applied: exception_not_open: exception ${ids[0]} is already dismissed Someone else changed it; moving on.\nReviewed 1, decided 0.\n`)
    expect(run.stdout.endsWith('Reviewed 1, decided 0.\n')).toBe(true)
    expect(await status(cwd, ids[0]!)).toBe('dismissed')
  })

  it('reads the next page after fifty exceptions', async () => {
    const { cwd, ids } = await exceptions(Array.from({ length: 51 }, () => undefined))
    const run = await review(cwd, [...Array.from({ length: 50 }, () => 's'), 'c', 'last one'])
    expect(run.code).toBe(0)
    expect(run.stdout).toContain('  exception 51\n')
    expect(run.stdout.endsWith('Reviewed 51, decided 1.\n')).toBe(true)
    expect(await status(cwd, ids[50]!)).toBe('resolved')
    expect(await status(cwd, ids[0]!)).toBe('open')
  }, 60_000)
})
