import { describe, expect, it } from 'vitest'
import type { Expectation, NewExpectation } from '../src/index.js'
import { Money, NATIVE, expectationMatches, parseAsset } from '../src/index.js'

const A = `G${'A'.repeat(55)}`
const B = `G${'B'.repeat(55)}`
const USDC = parseAsset('USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const DUE = new Date('2026-11-01T00:00:00Z')
const EXPIRES = new Date('2026-12-01T00:00:00Z')

const existing: Expectation = {
  id: 'exp-1',
  tenantId: 't',
  seq: 1,
  reference: 'INV-1',
  account: A,
  direction: 'credit',
  amount: Money.parse('25', NATIVE),
  muxedId: null,
  memo: null,
  payers: [],
  dueAt: null,
  expiresAt: null,
  status: 'open',
  cancelReason: null,
  metadata: {},
  fingerprintSuffix: null,
  createdAt: new Date('2026-10-01T00:00:00Z'),
  updatedAt: new Date('2026-10-01T00:00:00Z'),
}
const input: NewExpectation = { tenantId: 't', reference: 'INV-1', account: A, amount: Money.parse('25', NATIVE) }

describe('expectationMatches', () => {
  it('matches the same invoice, with the optional fields left out or given as their defaults', () => {
    expect(expectationMatches(input, existing)).toBe(true)
    expect(
      expectationMatches(
        { ...input, direction: 'credit', muxedId: null, memo: null, payers: [], dueAt: null, expiresAt: null, metadata: {}, fingerprintSuffix: null },
        existing,
      ),
    ).toBe(true)
  })

  it('matches every optional field when both sides carry the same value', () => {
    const full: Expectation = {
      ...existing,
      direction: 'debit',
      muxedId: 7n,
      memo: { type: 'text', value: 'inv 1' },
      payers: [A, B],
      dueAt: DUE,
      expiresAt: EXPIRES,
      metadata: { order: '42', customer: 'acme' },
    }
    const same: NewExpectation = {
      ...input,
      direction: 'debit',
      muxedId: 7n,
      memo: { type: 'text', value: 'inv 1' },
      payers: [A, B],
      dueAt: new Date(DUE),
      expiresAt: new Date(EXPIRES),
      metadata: { customer: 'acme', order: '42' },
    }
    expect(expectationMatches(same, full)).toBe(true)
    // An issued muxed id matches whichever id the store issued.
    expect(expectationMatches({ ...same, muxedId: 'issue' }, full)).toBe(true)
  })

  it('tells apart each identifying field', () => {
    expect(expectationMatches({ ...input, tenantId: 'u' }, existing)).toBe(false)
    expect(expectationMatches({ ...input, reference: 'INV-2' }, existing)).toBe(false)
    expect(expectationMatches({ ...input, account: B }, existing)).toBe(false)
    expect(expectationMatches({ ...input, direction: 'debit' }, existing)).toBe(false)
  })

  it('compares the amount by asset, raw units and decimals', () => {
    expect(expectationMatches({ ...input, amount: Money.parse('26', NATIVE) }, existing)).toBe(false)
    expect(expectationMatches({ ...input, amount: Money.parse('25', USDC) }, existing)).toBe(false)
    expect(expectationMatches({ ...input, amount: Money.fromRaw(25n * 10n ** 7n, NATIVE, 6) }, existing)).toBe(false)
  })

  it('compares memos by type and value', () => {
    const withMemo: Expectation = { ...existing, memo: { type: 'text', value: 'inv 1' } }
    expect(expectationMatches(input, withMemo)).toBe(false)
    expect(expectationMatches({ ...input, memo: { type: 'text', value: 'inv 1' } }, existing)).toBe(false)
    expect(expectationMatches({ ...input, memo: { type: 'hash', value: 'inv 1' } }, withMemo)).toBe(false)
    expect(expectationMatches({ ...input, memo: { type: 'text', value: 'inv 2' } }, withMemo)).toBe(false)
    expect(expectationMatches({ ...input, memo: { type: 'text', value: 'inv 1' } }, withMemo)).toBe(true)
  })

  it('compares muxed ids, payers in order, dates and metadata', () => {
    expect(expectationMatches({ ...input, muxedId: 7n }, existing)).toBe(false)
    expect(expectationMatches(input, { ...existing, muxedId: 7n })).toBe(false)
    expect(expectationMatches({ ...input, payers: [A] }, existing)).toBe(false)
    expect(expectationMatches({ ...input, payers: [B, A] }, { ...existing, payers: [A, B] })).toBe(false)
    expect(expectationMatches({ ...input, dueAt: DUE }, existing)).toBe(false)
    expect(expectationMatches(input, { ...existing, dueAt: DUE })).toBe(false)
    expect(expectationMatches({ ...input, dueAt: EXPIRES }, { ...existing, dueAt: DUE })).toBe(false)
    expect(expectationMatches({ ...input, expiresAt: EXPIRES }, existing)).toBe(false)
    expect(expectationMatches({ ...input, metadata: { order: '42' } }, existing)).toBe(false)
    expect(expectationMatches({ ...input, metadata: { order: '42' } }, { ...existing, metadata: { order: '43' } })).toBe(false)
    expect(expectationMatches({ ...input, metadata: { order: '42' } }, { ...existing, metadata: { invoice: '42' } })).toBe(false)
  })

  it('reads a fixed fingerprint suffix as part of the invoiced amount', () => {
    const fingerprinted: Expectation = { ...existing, amount: Money.fromRaw(25n * 10n ** 7n + 137n, NATIVE, 7), fingerprintSuffix: 137n }
    expect(expectationMatches({ ...input, fingerprintSuffix: 137n }, fingerprinted)).toBe(true)
    expect(expectationMatches({ ...input, fingerprintSuffix: 138n }, fingerprinted)).toBe(false)
    // Without a suffix the amounts and suffixes differ.
    expect(expectationMatches(input, fingerprinted)).toBe(false)
    expect(expectationMatches({ ...input, fingerprintSuffix: 137n }, existing)).toBe(false)
  })

  it('matches an allocated fingerprint whatever suffix the store picked, but only a fingerprinted invoice', () => {
    const fingerprinted: Expectation = { ...existing, amount: Money.fromRaw(25n * 10n ** 7n + 3n, NATIVE, 7), fingerprintSuffix: 3n }
    expect(expectationMatches({ ...input, fingerprintSuffix: 'allocate' }, fingerprinted)).toBe(true)
    expect(expectationMatches({ ...input, amount: Money.parse('24', NATIVE), fingerprintSuffix: 'allocate' }, fingerprinted)).toBe(false)
    expect(expectationMatches({ ...input, fingerprintSuffix: 'allocate' }, existing)).toBe(false)
  })
})
