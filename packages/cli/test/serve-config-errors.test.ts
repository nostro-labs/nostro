import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { muxedAddress } from '@nostro-labs/nostro'
import { A, SERVE_KEY, nostro, workspace } from './helpers.js'

const TOKEN = 'CDPA6UK4WBQREP3JQIPZPNTG7W7M7ICX3B3JMMUKSVSUAQJ3EZ6IWWHA'
const MUXED = muxedAddress(A, 7n)
/** The same strkeys with their last character changed, so only the checksum is wrong. */
const swapLast = (id: string) => `${id.slice(0, -1)}${id.endsWith('A') ? 'B' : 'A'}`
const BAD_MUXED = swapLast(MUXED)
const BAD_ACCOUNT = swapLast(A)

describe('nostro serve --config: every problem names the tenant and the field', () => {
  it('refuses each malformed tenant before opening the database, with exit status 2', async () => {
    const acme = (extra: object) => ({ tenants: [{ id: 'acme', ...extra }] })
    const cases: [unknown, string][] = [
      [{ tenants: [] }, 'The file needs a non-empty "tenants" list.'],
      [{ tenants: { acme: {} } }, 'The file needs a non-empty "tenants" list.'],
      [{ tenants: [5] }, 'tenants[0] must be an object.'],
      [{ tenants: [{ id: 'ok' }, ['acme']] }, 'tenants[1] must be an object.'],
      [{ tenants: [{ id: 'acme corp' }] }, 'tenants[0] needs an "id" without spaces, [ ], or :.'],
      [{ tenants: [{ network: 'testnet' }] }, 'tenants[0] needs an "id" without spaces, [ ], or :.'],
      [acme({ accounts: A }), 'tenants[0] (acme) needs "accounts" as a list of G... strings.'],
      [acme({ accounts: [A, 7] }), 'tenants[0] (acme) needs "accounts" as a list of G... strings.'],
      [acme({ network: 'testnet', accounts: [TOKEN] }), `tenants[0] (acme) uses contract address "${TOKEN}"; Horizon only indexes classic G... accounts.`],
      [acme({ network: 'testnet', accounts: [MUXED] }), `tenants[0] (acme) uses muxed address "${MUXED}"; use classic G... account ${A} instead.`],
      [acme({ network: 'testnet', accounts: [BAD_MUXED] }), `tenants[0] (acme) has an account with an invalid checksum: "${BAD_MUXED}".`],
      [acme({ network: 'testnet', accounts: [BAD_ACCOUNT] }), `tenants[0] (acme) has an account with an invalid checksum: "${BAD_ACCOUNT}".`],
      [acme({ network: 'Test Net' }), 'tenants[0] (acme) needs a "network" such as testnet or public.'],
      [acme({ network: 1 }), 'tenants[0] (acme) needs a "network" such as testnet or public.'],
      [acme({ accounts: [A] }), 'tenants[0] (acme) needs a "network" such as testnet or public, for its accounts.'],
      [acme({ webhook: 'https://acme.example/n' }), 'tenants[0].webhook must be an object.'],
      [acme({ webhook: { secretEnv: 'ACME_SECRET' } }), 'tenants[0] (acme) needs a webhook "url".'],
      [
        acme({ webhook: { url: 'https://acme.example/n', secretEnv: 'acme-secret' } }),
        'tenants[0] (acme) needs "secretEnv": the name of the environment variable that holds the webhook secret.',
      ],
      [acme({ webhook: { url: 'https://acme.example/n' } }), 'tenants[0] (acme) needs "secretEnv": the name of the environment variable that holds the webhook secret.'],
    ]
    for (const [config, message] of cases) {
      const cwd = workspace()
      const file = join(cwd, 'tenants.json')
      writeFileSync(file, JSON.stringify(config))
      const run = await nostro(cwd, ['serve', '--config', 'tenants.json'], { env: { NOSTRO_API_KEYS: `acme:${SERVE_KEY}` } })
      expect(run.code, JSON.stringify(config)).toBe(2)
      expect(run.stderr, JSON.stringify(config)).toContain(`nostro: --config ${file}: ${message}\n`)
      expect(run.stdout).toBe('')
    }
  })
})
