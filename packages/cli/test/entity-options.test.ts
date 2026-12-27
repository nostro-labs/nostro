import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { A, B, migrated, nostro } from './helpers.js'

const swapLast = (id: string) => `${id.slice(0, -1)}${id.endsWith('A') ? 'B' : 'A'}`

describe('nostro entity: networks and account checks', () => {
  it('assigns on the network from the flag, then the profile, then NOSTRO_NETWORK, then testnet', async () => {
    const cwd = await migrated()
    expect((await nostro(cwd, ['entity', 'create', '--id', 'alpha', '--name', 'Alpha'])).code).toBe(0)
    writeFileSync(join(cwd, 'profile.json'), JSON.stringify({ version: 1, defaultProfile: 'main', profiles: { main: { network: 'public' } } }))
    const assign = async (account: string, extra: string[], env: Record<string, string> = {}) => {
      const run = await nostro(cwd, ['entity', 'assign', '--account', account, '--entity-id', 'alpha', '--json', ...extra], { env })
      expect(run.code, run.stderr).toBe(0)
      return (JSON.parse(run.stdout) as { network: string }).network
    }
    expect(await assign(A, ['--config', 'profile.json'])).toBe('public')
    expect(await assign(A, ['--config', 'profile.json', '--network', 'futurenet'], { NOSTRO_NETWORK: 'ignored' })).toBe('futurenet')
    expect(await assign(B, [], { NOSTRO_NETWORK: 'local-1' })).toBe('local-1')
    expect(await assign(B, [])).toBe('testnet')
    const owned = JSON.parse((await nostro(cwd, ['entity', 'accounts', '--account', B, '--json'])).stdout) as { network: string; account: string }[]
    expect(owned.map((a) => [a.account, a.network]).sort()).toEqual([
      [B, 'local-1'],
      [B, 'testnet'],
    ])
  })

  it('refuses a network label that is not lowercase and an account with a bad checksum, with exit status 2', async () => {
    const cwd = await migrated()
    expect((await nostro(cwd, ['entity', 'create', '--id', 'alpha', '--name', 'Alpha'])).code).toBe(0)
    for (const [argv, env, message] of [
      [['assign', '--account', A, '--entity-id', 'alpha', '--network', 'Testnet'], {}, '--network must be a lowercase label such as testnet or public.'],
      [['assign', '--account', A, '--entity-id', 'alpha'], { NOSTRO_NETWORK: '-net' }, '--network must be a lowercase label such as testnet or public.'],
      [['assign', '--account', swapLast(A), '--entity-id', 'alpha'], {}, '--account has an invalid checksum; check the account id.'],
      [['assign', '--account', 'not-an-account', '--entity-id', 'alpha'], {}, '--account has an invalid checksum; check the account id.'],
      [['accounts', '--account', swapLast(B)], {}, '--account has an invalid checksum; check the account id.'],
    ] as const) {
      const run = await nostro(cwd, ['entity', ...argv], { env })
      expect(run.code, argv.join(' ')).toBe(2)
      expect(run.stderr).toBe(`nostro: ${message}\nRun "nostro entity --help" for usage.\n`)
    }
    expect(JSON.parse((await nostro(cwd, ['entity', 'accounts', '--json'])).stdout)).toEqual([])
  })
})
