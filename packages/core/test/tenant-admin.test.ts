import { describe, expect, it } from 'vitest'
import type { Store } from '../src/index.js'
import { MemoryStore, TenantRemovalBlockedError, isTenantAdminStore, validateRemoveTenantInput } from '../src/index.js'

describe('isTenantAdminStore', () => {
  it('recognises a store with both operator methods', () => {
    expect(isTenantAdminStore(new MemoryStore())).toBe(true)
  })

  it('refuses a store missing either method, or with a property that is not a function', () => {
    const base = {} as Store
    expect(isTenantAdminStore(base)).toBe(false)
    expect(isTenantAdminStore({ ...base, listTenants: 'all' } as unknown as Store)).toBe(false)
    expect(isTenantAdminStore({ ...base, listTenants: async () => [] } as unknown as Store)).toBe(false)
    expect(isTenantAdminStore({ ...base, listTenants: async () => [], removeTenant: true } as unknown as Store)).toBe(false)
    expect(isTenantAdminStore({ ...base, listTenants: async () => [], removeTenant: async () => ({}) } as unknown as Store)).toBe(true)
  })
})

describe('validateRemoveTenantInput', () => {
  it('needs a tenant id, and for a real removal an actor and a reason', () => {
    expect(() => validateRemoveTenantInput({ tenantId: ' ', actor: 'ops', reason: 'closed' })).toThrow('removeTenant requires a non-empty tenantId.')
    expect(() => validateRemoveTenantInput({ tenantId: 7 as unknown as string, actor: 'ops', reason: 'closed' })).toThrow(/non-empty tenantId/)
    expect(() => validateRemoveTenantInput({ tenantId: 't', actor: '', reason: 'closed' })).toThrow('removeTenant requires a non-empty actor.')
    expect(() => validateRemoveTenantInput({ tenantId: 't', actor: 'ops', reason: '  ' })).toThrow('removeTenant requires a non-empty reason.')
    expect(() => validateRemoveTenantInput({ tenantId: 't', actor: 'ops', reason: 'closed' })).not.toThrow()
  })

  it('does not ask a dry run for an actor or a reason', () => {
    expect(() => validateRemoveTenantInput({ tenantId: 't', actor: '', reason: '', dryRun: true })).not.toThrow()
    expect(() => validateRemoveTenantInput({ tenantId: '', actor: 'ops', reason: 'closed', dryRun: true })).toThrow(/non-empty tenantId/)
  })
})

describe('TenantRemovalBlockedError', () => {
  it('names only the kinds of blocker that are present', () => {
    const watched = new TenantRemovalBlockedError('t', { watchedAccounts: ['GA', 'GB'], activeApiKeys: [] })
    expect(watched.message).toBe('Cannot remove tenant t: 2 watched account(s) still active.')
    const keys = new TenantRemovalBlockedError('t', { watchedAccounts: [], activeApiKeys: [{ id: 'k1', label: 'ci' }] })
    expect(keys.message).toBe('Cannot remove tenant t: 1 unrevoked API key(s) still active.')
    expect(keys).toBeInstanceOf(Error)
    expect(keys.name).toBe('TenantRemovalBlockedError')
    expect(keys.tenantId).toBe('t')
    expect(keys.watchedAccounts).toEqual([])
    expect(keys.activeApiKeys).toEqual([{ id: 'k1', label: 'ci' }])
    const both = new TenantRemovalBlockedError('t', { watchedAccounts: ['GA'], activeApiKeys: [{ id: 'k1', label: 'ci' }] })
    expect(both.message).toBe('Cannot remove tenant t: 1 watched account(s) and 1 unrevoked API key(s) still active.')
  })
})
