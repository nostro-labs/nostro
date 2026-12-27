/**
 * The batch route's schema checker (`checkSchema`) on the keywords it
 * supports, and the key helpers: new-key input validation, rotation
 * arguments, a key's label, and last-use bookkeeping when a flush fails.
 */
import { describe, expect, it } from 'vitest'
import { MemoryStore } from '@nostro-labs/nostro'
import { KEY_LABEL_MAX, keyDigest, rotateStoredKey, storedKeys, validateNewKeyInput } from '../src/index.js'
import { principalLabel } from '../src/auth.js'
import { checkSchema } from '../src/validate.js'

describe('checkSchema', () => {
  it('accepts anything against a schema that is not an object, or a type it does not check', () => {
    expect(checkSchema(true, 'x')).toBeNull()
    expect(checkSchema(undefined, 1)).toBeNull()
    expect(checkSchema([{ type: 'string' }], 1)).toBeNull()
    expect(checkSchema({ type: 'number' }, 'not a number')).toBeNull()
  })

  it('checks string length', () => {
    const s = { type: 'string', minLength: 2, maxLength: 3 }
    expect(checkSchema(s, 'ab')).toBeNull()
    expect(checkSchema(s, 'a')).toBe('item is too short.')
    expect(checkSchema(s, 'abcd')).toBe('item is too long.')
    expect(checkSchema(s, 'abcd', 'body.code')).toBe('body.code is too long.')
  })

  it('checks array length and every entry, naming the first entry that is wrong', () => {
    const s = { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string' } }
    expect(checkSchema(s, ['a', 'b'])).toBeNull()
    expect(checkSchema(s, [])).toBe('item has too few entries.')
    expect(checkSchema(s, ['a', 'b', 'c'])).toBe('item has too many entries.')
    expect(checkSchema(s, ['a', 1])).toBe('item[1] must be a string.')
    expect(checkSchema(s, 'a')).toBe('item must be an array.')
    expect(checkSchema({ type: 'array' }, [1, 'two', null])).toBeNull()
  })

  it('checks object size, unknown fields, and fields described by additionalProperties', () => {
    expect(checkSchema({ type: 'object', maxProperties: 1 }, { a: '1', b: '2' })).toBe('item has too many properties.')
    const closed = { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false }
    expect(checkSchema(closed, { a: 'x' })).toBeNull()
    expect(checkSchema(closed, { a: 'x', b: 'y' })).toBe('Unknown field item.b.')
    const map = { type: 'object', additionalProperties: { type: 'string', maxLength: 2 } }
    expect(checkSchema(map, { a: 'ok', b: 'no!' })).toBe('item.b is too long.')
    expect(checkSchema(map, { a: 'ok' })).toBeNull()
    // With no additionalProperties at all, other fields are let through unchecked.
    expect(checkSchema({ type: 'object', properties: { a: { type: 'string' } } }, { a: 'x', b: 1 })).toBeNull()
    expect(checkSchema({ type: 'object', properties: { a: { type: 'string' } } }, { a: 1 })).toBe('item.a must be a string.')
  })

  it('checks anyOf, oneOf, const and enum', () => {
    const anyOf = { anyOf: [{ type: 'string' }, { const: null }] }
    expect(checkSchema(anyOf, null)).toBeNull()
    expect(checkSchema(anyOf, 1)).toBe('item does not match any allowed form.')
    const oneOf = { oneOf: [{ type: 'string' }, { type: 'string', minLength: 3 }] }
    expect(checkSchema(oneOf, 'ab')).toBeNull()
    expect(checkSchema(oneOf, 'abc')).toBe('item does not match exactly one allowed form.')
    expect(checkSchema({ const: 'x' }, 'y')).toBe('item must be "x".')
    expect(checkSchema({ enum: ['a', 'b'] }, 'c')).toBe('item must be one of "a", "b".')
  })
})

describe('validateNewKeyInput', () => {
  const input = (over: Partial<{ tenant: string; label: string; scopes: string[] }> = {}) => ({ tenant: 'acme', label: 'ci', scopes: ['read'], ...over })

  it('refuses a tenant id with a space, a colon or a bracket, or nothing at all', () => {
    for (const tenant of ['has space', 'a:b', 'a[1]', '']) {
      expect(() => validateNewKeyInput(input({ tenant })), tenant).toThrow(/^tenant must be a non-empty identifier/)
    }
  })

  it(`refuses a label that is blank, missing or over ${KEY_LABEL_MAX} characters, and trims it`, () => {
    for (const label of ['   ', 'x'.repeat(KEY_LABEL_MAX + 1), undefined as unknown as string]) {
      expect(() => validateNewKeyInput(input({ label }))).toThrow(`label must be 1 to ${KEY_LABEL_MAX} characters.`)
    }
    expect(validateNewKeyInput(input({ label: '  ci  ' })).label).toBe('ci')
  })

  it('needs at least one scope, and grants operator only when allowed', () => {
    expect(() => validateNewKeyInput(input({ scopes: ['  ', ''] }))).toThrow(/^scopes must name at least one scope: read, /)
    expect(() => validateNewKeyInput(input({ scopes: ['operator'] }))).toThrow(/^Unknown scope operator; allowed scopes are read, /)
    expect(validateNewKeyInput(input({ scopes: [' operator ', 'read', 'read'] }), { allowOperator: true }).scopes).toEqual(['operator', 'read'])
  })
})

describe('stored key helpers', () => {
  const PLAIN = 'z'.repeat(64)
  const withKey = async () => {
    const store = new MemoryStore()
    await store.transaction((tx) => tx.insertApiKey({ id: 'k1', tenantId: 'acme', label: 'ops', digest: keyDigest(PLAIN), scopes: ['read'], createdAt: new Date() }))
    return store
  }

  it('refuses a negative or non-finite overlap, and rotates at the current time when none is given', async () => {
    const store = await withKey()
    for (const overlapMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(rotateStoredKey(store, 'k1', { overlapMs })).rejects.toThrow('The overlap must be zero or more.')
    }
    const before = Date.now()
    const { created, replaced } = await rotateStoredKey(store, 'k1')
    expect(created.createdAt.getTime()).toBeGreaterThanOrEqual(before)
    expect(created.label).toBe('ops')
    expect(replaced.expiresAt!.getTime()).toBeGreaterThan(created.createdAt.getTime())
  })

  it("labels a stored key's principal, and nothing when there is no principal", async () => {
    const store = await withKey()
    const keys = storedKeys(store)
    const principal = await keys.authenticate(PLAIN)
    expect(principalLabel(principal!)).toBe('ops')
    expect(principalLabel(undefined)).toBeNull()
    await keys.flush()
  })

  it('keeps a later use over the batch a failed flush would have put back', async () => {
    const store = await withKey()
    let now = new Date('2026-11-01T10:00:00Z')
    const keys = storedKeys(store, { now: () => now })
    await keys.authenticate(PLAIN)

    const transaction = store.transaction.bind(store)
    let fail = true
    store.transaction = (async (fn: never) => {
      if (fail) {
        // The key is used again while the failing write is in flight.
        now = new Date('2026-11-01T10:05:00Z')
        await keys.authenticate(PLAIN)
        throw new Error('store down')
      }
      return transaction(fn)
    }) as typeof store.transaction

    await expect(keys.flush()).rejects.toThrow('store down')
    fail = false
    await keys.flush()
    expect((await store.listApiKeys('acme'))[0]!.lastUsedAt).toEqual(new Date('2026-11-01T10:05:00Z'))
  })
})
