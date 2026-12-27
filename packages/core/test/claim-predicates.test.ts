import { describe, expect, it } from 'vitest'
import { claimWindow, claimableAt } from '../src/index.js'
import type { ClaimablePredicate, HorizonClaimant } from '../src/index.js'

const ME = `G${'A'.repeat(55)}`
const SENDER = `G${'B'.repeat(55)}`

const at = (iso: string) => Date.parse(iso)
const d = (iso: string) => new Date(iso)
const before = (iso: string): ClaimablePredicate => ({ abs_before: iso })
const notBefore = (iso: string): ClaimablePredicate => ({ not: { abs_before: iso } })
const between = (from: string, until: string): ClaimablePredicate => ({ and: [notBefore(from), before(until)] })
const UNCONDITIONAL: ClaimablePredicate = { unconditional: true }
const mine = (predicate: ClaimablePredicate): HorizonClaimant[] => [{ destination: ME, predicate }]

const JAN = '2026-01-01T00:00:00Z'
const FEB = '2026-02-01T00:00:00Z'
const MAR = '2026-03-01T00:00:00Z'
const APR = '2026-04-01T00:00:00Z'
const MAY = '2026-05-01T00:00:00Z'

describe('claimableAt', () => {
  it('holds strictly before an absolute bound and from an after bound on', () => {
    expect(claimableAt(before(FEB), at(JAN))).toBe(true)
    expect(claimableAt(before(FEB), at(FEB))).toBe(false)
    expect(claimableAt({ before: FEB }, at(JAN))).toBe(true)
    expect(claimableAt({ after: FEB }, at(JAN))).toBe(false)
    expect(claimableAt({ after: FEB }, at(FEB))).toBe(true)
    expect(claimableAt({ after: FEB, before: MAR }, at(APR))).toBe(false)
  })

  it('reads abs_before_epoch when abs_before is missing or unreadable', () => {
    const epoch = String(Date.parse(FEB) / 1000)
    expect(claimableAt({ abs_before_epoch: epoch }, at(JAN))).toBe(true)
    expect(claimableAt({ abs_before_epoch: epoch }, at(MAR))).toBe(false)
    expect(claimableAt({ abs_before: 'not a date', abs_before_epoch: epoch }, at(MAR))).toBe(false)
  })

  it('resolves rel_before against the creation time, taking the earlier of two bounds', () => {
    const created = d(JAN)
    const hour = { rel_before: '3600' }
    expect(claimableAt(hour, at('2026-01-01T00:59:59Z'), created)).toBe(true)
    expect(claimableAt(hour, at('2026-01-01T01:00:00Z'), created)).toBe(false)
    expect(claimableAt({ rel_before: '86400', abs_before: '2026-01-01T06:00:00Z' }, at('2026-01-01T07:00:00Z'), created)).toBe(false)
    expect(claimableAt({ rel_before: '3600', abs_before: MAR }, at('2026-01-01T02:00:00Z'), created)).toBe(false)
  })

  it('cannot claim a relative bound whose start is unknown or unreadable', () => {
    expect(claimableAt({ rel_before: '3600' }, at(JAN))).toBe(false)
    expect(claimableAt({ rel_before: '3600' }, at(JAN), null)).toBe(false)
    expect(claimableAt({ rel_before: 'soon' }, at(JAN), d(JAN))).toBe(false)
  })

  it('combines conditions with and, or and not', () => {
    expect(claimableAt(UNCONDITIONAL, 0)).toBe(true)
    expect(claimableAt({}, at(JAN))).toBe(true)
    expect(claimableAt(between(FEB, APR), at(MAR))).toBe(true)
    expect(claimableAt(between(FEB, APR), at(JAN))).toBe(false)
    expect(claimableAt({ or: [before(FEB), notBefore(APR)] }, at(MAR))).toBe(false)
    expect(claimableAt({ or: [before(FEB), notBefore(APR)] }, at(MAY))).toBe(true)
    expect(claimableAt({ not: UNCONDITIONAL }, at(JAN))).toBe(false)
  })
})

describe('claimWindow', () => {
  it('states open, closed and bounded windows', () => {
    expect(claimWindow(mine(UNCONDITIONAL))).toEqual({ from: null, until: null })
    expect(claimWindow(mine(before(FEB)))).toEqual({ from: null, until: d(FEB) })
    expect(claimWindow(mine(notBefore(FEB)))).toEqual({ from: d(FEB), until: null })
    expect(claimWindow(mine(between(FEB, APR)))).toEqual({ from: d(FEB), until: d(APR) })
    expect(claimWindow(mine({ and: [notBefore(JAN), notBefore(FEB), before(APR), before(MAR)] }))).toEqual({
      from: d(FEB),
      until: d(MAR),
    })
    expect(claimWindow(mine({ after: FEB, before: APR }))).toEqual({ from: d(FEB), until: d(APR) })
  })

  it('uses the creation time for relative bounds and the epoch form of absolute ones', () => {
    expect(claimWindow(mine({ rel_before: '3600' }), ME, d(JAN))).toEqual({ from: null, until: d('2026-01-01T01:00:00Z') })
    expect(claimWindow(mine({ abs_before_epoch: String(Date.parse(MAR) / 1000) }))).toEqual({ from: null, until: d(MAR) })
  })

  it('reports a window that can never open as the zero instant', () => {
    const never = { from: new Date(0), until: new Date(0) }
    expect(claimWindow(mine(between(APR, FEB)))).toEqual(never)
    expect(claimWindow(mine({ after: APR, before: FEB }))).toEqual(never)
    expect(claimWindow(mine({ not: UNCONDITIONAL }))).toEqual(never)
    expect(claimWindow(mine({ and: [{ not: UNCONDITIONAL }, before(FEB)] }))).toEqual(never)
    expect(claimWindow(mine({ or: [{ not: UNCONDITIONAL }, { not: UNCONDITIONAL }] }))).toEqual(never)
    // The complement of a window that never opens is always open.
    expect(claimWindow(mine({ not: { not: UNCONDITIONAL } }))).toEqual({ from: null, until: null })
    expect(claimWindow(mine({ not: between(APR, FEB) }))).toEqual({ from: null, until: null })
  })

  it('complements one-sided windows and gives up on two-sided ones', () => {
    expect(claimWindow(mine({ not: notBefore(MAR) }))).toEqual({ from: null, until: d(MAR) })
    expect(claimWindow(mine({ not: { after: MAR } }))).toEqual({ from: null, until: d(MAR) })
    expect(claimWindow(mine({ not: between(FEB, APR) }))).toBeNull()
  })

  it('merges overlapping or touching or-branches and gives up on disjoint ones', () => {
    expect(claimWindow(mine({ or: [between(FEB, APR), between(MAR, MAY)] }))).toEqual({ from: d(FEB), until: d(MAY) })
    expect(claimWindow(mine({ or: [between(FEB, MAR), between(MAR, APR)] }))).toEqual({ from: d(FEB), until: d(APR) })
    expect(claimWindow(mine({ or: [between(FEB, MAY), between(MAR, APR)] }))).toEqual({ from: d(FEB), until: d(MAY) })
    expect(claimWindow(mine({ or: [notBefore(FEB), between(JAN, MAR)] }))).toEqual({ from: d(JAN), until: null })
    expect(claimWindow(mine({ or: [notBefore(JAN), between(FEB, MAR)] }))).toEqual({ from: d(JAN), until: null })
    expect(claimWindow(mine({ or: [between(MAR, APR), before(FEB), before(JAN)] }))).toBeNull()
    expect(claimWindow(mine({ or: [before(FEB), notBefore(APR)] }))).toBeNull()
    expect(claimWindow(mine({ or: [before(MAR), between(FEB, APR), notBefore(APR), before(JAN)] }))).toEqual({
      from: null,
      until: null,
    })
    expect(claimWindow(mine({ or: [before(FEB), before(APR), between(MAR, MAY)] }))).toEqual({ from: null, until: d(MAY) })
  })

  it('cannot state a window over an unresolved relative bound', () => {
    expect(claimWindow(mine({ rel_before: '60' }))).toBeNull()
    expect(claimWindow(mine({ not: { rel_before: '60' } }))).toBeNull()
    expect(claimWindow(mine({ and: [UNCONDITIONAL, { rel_before: '60' }] }))).toBeNull()
    expect(claimWindow(mine({ and: [{ rel_before: '60' }, before(FEB)] }))).toBeNull()
    expect(claimWindow(mine({ or: [before(FEB), { rel_before: 'x' }] }), ME, d(JAN))).toBeNull()
  })

  it('looks only at the given account, and unions that account’s claimant entries', () => {
    const claimants: HorizonClaimant[] = [
      { destination: SENDER, predicate: notBefore(MAY) },
      { destination: ME, predicate: between(FEB, MAR) },
      { destination: ME, predicate: between(MAR, APR) },
    ]
    expect(claimWindow(claimants, ME)).toEqual({ from: d(FEB), until: d(APR) })
    expect(claimWindow(claimants, SENDER)).toEqual({ from: d(MAY), until: null })
    expect(claimWindow(claimants, `G${'C'.repeat(55)}`)).toBeNull()
    expect(claimWindow([], ME)).toBeNull()
    // Without an account every claimant counts: here the windows are disjoint.
    expect(claimWindow(claimants)).toBeNull()
    expect(claimWindow([{ destination: ME, predicate: between(FEB, MAR) }, { destination: ME, predicate: notBefore(MAY) }], ME)).toBeNull()
    expect(claimWindow([{ destination: ME, predicate: { rel_before: '1' } }, { destination: ME, predicate: UNCONDITIONAL }], ME)).toBeNull()
  })
})
