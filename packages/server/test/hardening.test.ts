/** Limits that keep one key from affecting other tenants or the process. */
import { describe, expect, it } from 'vitest'
import { MemoryStore } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '../src/index.js'

const TENANT_KEY = 'tenant-'.padEnd(40, 'k')
const ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'

function server() {
  const store = new MemoryStore()
  const app = createServer({
    store,
    authenticate: apiKeys({ [TENANT_KEY]: { tenant: 'acme', scopes: ['read', 'accounts', 'expectations', 'audit'] } }),
  })
  return { app, store }
}

const auth = { authorization: `Bearer ${TENANT_KEY}` }

describe('request hardening', () => {
  it('refuses an oversized body before buffering it for the audit log', async () => {
    const { app } = server()
    const big = JSON.stringify({ account: ACCOUNT, pad: 'x'.repeat(200 * 1024) })
    const res = await app.inject({ method: 'POST', url: '/v1/accounts', headers: { ...auth, 'content-type': 'application/json' }, payload: big })
    expect(res.statusCode).toBe(413)
    expect(res.json()).toMatchObject({ code: 'body_too_large' })
  })

  it('refuses an oversized chunked body that declares no length', async () => {
    const { app } = server()
    const { Readable } = await import('node:stream')
    const chunks = Array.from({ length: 100 }, () => Buffer.alloc(4096, 0x20))
    const res = await app.inject({
      method: 'POST',
      url: '/v1/accounts',
      headers: { ...auth, 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      payload: Readable.from(chunks),
    })
    expect(res.statusCode).toBe(413)
  })

  it('needs the operator scope to register a token, which every tenant shares', async () => {
    const { app } = server()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/tokens',
      headers: auth,
      payload: { network: 'public', asset: `contract:C${'A'.repeat(55)}`, decimals: 0 },
    })
    expect(res.statusCode).toBe(403)
  })

  it('bounds a schedule reference pattern so generated references stay valid', async () => {
    const { app } = server()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/schedules',
      headers: auth,
      payload: {
        referencePattern: `INV-{period}-${'x'.repeat(300)}`,
        account: ACCOUNT,
        amount: '10',
        cadence: { kind: 'monthly', day: 1 },
        startAt: '2026-01-01T00:00:00Z',
      },
    })
    expect(res.statusCode).toBe(400)
    expect(res.body).toContain('referencePattern')
  })
})
