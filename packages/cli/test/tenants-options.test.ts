import { join } from 'node:path'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { describe, expect, it } from 'vitest'
import { main } from '../src/main.js'
import { A, migrated, nostro } from './helpers.js'

async function confirm(cwd: string, argv: string[], answer: () => Promise<string>, env: Record<string, string> = {}) {
  let stdout = ''
  let stderr = ''
  const code = await main(argv, {
    cwd,
    env,
    stdout: { write: (s) => ((stdout += s), true) },
    stderr: { write: (s) => ((stderr += s), true) },
    interactive: true,
    prompt: answer,
  })
  return { code, stdout, stderr }
}

describe('nostro tenants: activity, actors and late blockers', () => {
  it('lists a tenant that only has a saved cursor, with no activity times', async () => {
    const cwd = await migrated()
    const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    try {
      await store.transaction((tx) => tx.setCursor({ tenantId: 'ghost', network: 'testnet', source: 'horizon', account: A }, 'now'))
    } finally {
      await store.close()
    }
    expect(JSON.parse((await nostro(cwd, ['tenants', '--json'])).stdout)).toEqual([
      { tenantId: 'ghost', movements: 0, journalEntries: 0, openExceptions: 0, firstActivity: null, lastActivity: null },
    ])
    const text = await nostro(cwd, ['tenants'])
    expect(text.code).toBe(0)
    const rows = text.stdout.trimEnd().split('\n')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatch(/^TENANT +MOVEMENTS +JOURNAL ENTRIES +OPEN EXCEPTIONS +FIRST ACTIVITY +LAST ACTIVITY$/)
    expect(rows[1]!.trim().split(/ +/)).toEqual(['ghost', '0', '0', '0'])
  })

  it('records the default actor and reason when the ones given are blank, or the USERNAME when USER is unset', async () => {
    const cwd = await migrated()
    for (const tenant of ['acme', 'beta']) await nostro(cwd, ['expect', `INV-${tenant}`, '--account', A, '--amount', '1', '--tenant', tenant])
    const blank = await nostro(cwd, ['tenants', 'remove', 'acme', '--yes', '--actor', '  ', '--reason', ' ', '--json'], { env: { USER: 'ignored' } })
    expect(blank.code, blank.stderr).toBe(0)
    expect(JSON.parse(blank.stdout)).toMatchObject({ removed: true, tenantId: 'acme', actor: 'operator', reason: 'Tenant removal requested' })
    const windows = await nostro(cwd, ['tenants', 'remove', 'beta', '--yes', '--json'], { env: { USERNAME: 'win-user' } })
    expect(JSON.parse(windows.stdout)).toMatchObject({ removed: true, tenantId: 'beta', actor: 'win-user', reason: 'Tenant removal requested' })
  })

  it('names only the unrevoked keys when no account is watched, and refuses to remove', async () => {
    const cwd = await migrated()
    await nostro(cwd, ['expect', 'INV-1', '--account', A, '--amount', '1', '--tenant', 'acme'])
    const key = JSON.parse((await nostro(cwd, ['keys', 'create', '--tenant', 'acme', '--label', 'dash', '--scopes', 'read', '--json'])).stdout) as { id: string }
    const blockers = `Cannot remove tenant acme while active resources remain:\n  Unrevoked API keys:\n    - ${key.id} (dash)\nStop watching these accounts and revoke these API keys first.`

    const dry = await nostro(cwd, ['tenants', 'remove', 'acme', '--dry-run'])
    expect(dry.code).toBe(0)
    expect(dry.stdout).toContain(`\n${blockers}\n`)
    expect(dry.stdout).not.toContain('Watched accounts:')
    expect(await nostro(cwd, ['tenants', 'remove', 'acme', '--yes'])).toEqual({ code: 1, stdout: '', stderr: `nostro: ${blockers}\n` })
    expect(JSON.parse((await nostro(cwd, ['tenants', '--json'])).stdout)).toEqual([expect.objectContaining({ tenantId: 'acme' })])
  })

  it('refuses when a key is created for the tenant while the operator is still confirming', async () => {
    const cwd = await migrated()
    await nostro(cwd, ['expect', 'INV-1', '--account', A, '--amount', '1', '--tenant', 'acme'])
    let keyId = ''
    const run = await confirm(cwd, ['tenants', 'remove', 'acme'], async () => {
      keyId = (JSON.parse((await nostro(cwd, ['keys', 'create', '--tenant', 'acme', '--label', 'late', '--scopes', 'read', '--json'])).stdout) as { id: string }).id
      return 'acme'
    })
    expect(run.code).toBe(1)
    expect(run.stdout).toBe('')
    expect(run.stderr).toBe(
      `nostro: Cannot remove tenant acme while active resources remain:\n  Unrevoked API keys:\n    - ${keyId} (late)\nStop watching these accounts and revoke these API keys first.\n`,
    )
    expect(JSON.parse((await nostro(cwd, ['tenants', '--json'])).stdout)).toEqual([expect.objectContaining({ tenantId: 'acme' })])
  })
})
