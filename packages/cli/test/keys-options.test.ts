import { describe, expect, it } from 'vitest'
import { migrated, nostro } from './helpers.js'

describe('nostro keys: expiry, rate and argument checks', () => {
  it('creates a key that expires in some hours and has its own rate, and says so', async () => {
    const cwd = await migrated()
    const before = Date.now()
    const run = await nostro(cwd, ['keys', 'create', '--tenant', 'acme', '--label', 'ci', '--scopes', 'read', '--expires', '12h', '--rate', '30'])
    expect(run.code, run.stderr).toBe(0)
    const shown = /^Created key (\S+) for tenant acme with scopes read; expires (\S+), limited to 30 requests a minute\.\nKey \(shown once; store it now\):\nnstk_\S+\n$/.exec(run.stdout)
    expect(shown, run.stdout).not.toBeNull()
    const [, id, expires] = shown!
    const hours = (Date.parse(expires!) - before) / 3_600_000
    expect(hours).toBeGreaterThanOrEqual(12)
    expect(hours).toBeLessThan(12.1)
    const listed = JSON.parse((await nostro(cwd, ['keys', 'list', '--json'])).stdout) as unknown[]
    expect(listed).toEqual([expect.objectContaining({ id, tenant: 'acme', label: 'ci', scopes: ['read'], state: 'active', expiresAt: expires, ratePerMinute: 30 })])
  })

  it('says there are no keys, rather than printing an empty table', async () => {
    const cwd = await migrated()
    expect(await nostro(cwd, ['keys', 'list'])).toEqual({ code: 0, stdout: 'No keys.\n', stderr: '' })
    expect(await nostro(cwd, ['keys', 'list', '--json'])).toEqual({ code: 0, stdout: '[]\n', stderr: '' })
  })

  it('refuses an impossible date, an invalid tenant and stray or missing key ids, with exit status 2', async () => {
    const cwd = await migrated()
    const create = ['create', '--label', 'x', '--scopes', 'read']
    for (const [argv, message] of [
      [[...create, '--tenant', 'acme', '--expires', '2027-13-01'], '--expires 2027-13-01 is not a real date.'],
      [[...create, '--tenant', 'acme corp'], 'tenant must be a non-empty identifier without spaces, [ ], or :.'],
      [[...create, '--tenant', 'acme', 'extra'], 'keys create takes options only.'],
      [['list', 'extra'], 'keys list takes options only.'],
      [['rotate'], 'keys rotate takes one key id.'],
      [['revoke'], 'keys revoke takes one key id.'],
    ] as const) {
      const run = await nostro(cwd, ['keys', ...argv])
      expect(run.code, argv.join(' ')).toBe(2)
      expect(run.stderr, argv.join(' ')).toBe(`nostro: ${message}\nRun "nostro keys --help" for usage.\n`)
    }
    expect(await nostro(cwd, ['keys', 'list'])).toMatchObject({ stdout: 'No keys.\n' })
  })
})
