import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Args } from '../src/args.js'
import { labelFor, loadConfig, numberSetting, stringSetting, stringsSetting } from '../src/config.js'
import { UsageError } from '../src/errors.js'
import type { Io } from '../src/io.js'
import { A, nostro, workspace } from './helpers.js'

const args = (values: Record<string, string> = {}): Args => ({ values, positionals: [], argv: [] })
const io = (cwd: string, env: Record<string, string> = {}): Io => ({
  stdout: { write: () => true },
  stderr: { write: () => true },
  env,
  cwd,
})

/** A working directory whose nostro.json holds `content` as written (a string is written raw). */
function withFile(content: unknown, name = 'nostro.json'): { cwd: string; path: string } {
  const cwd = workspace()
  const path = join(cwd, name)
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
  return { cwd, path }
}

/** `nostro config --json` as a map from setting to its row. */
async function settings(cwd: string, argv: readonly string[] = [], env: Record<string, string> = {}) {
  const run = await nostro(cwd, ['config', '--json', ...argv], { env })
  expect(run.code, run.stderr).toBe(0)
  return Object.fromEntries((JSON.parse(run.stdout) as { setting: string; value: string; source: string }[]).map((r) => [r.setting, r]))
}

describe('config file errors', () => {
  it('names the file and the field for every malformed file, and exits 2', async () => {
    const cases: [unknown, (path: string) => string][] = [
      ['[1, 2]', (p) => `Config ${p} must be a JSON object.`],
      [{ version: 1, profile: {} }, (p) => `Config ${p} has an unknown field "profile".`],
      [{ version: 2 }, (p) => `Config ${p} has unsupported version 2; this nostro understands version 1.`],
      [{ defaultProfile: '' }, (p) => `Config ${p} defaultProfile must be a non-empty string.`],
      [{ defaultProfile: 7 }, (p) => `Config ${p} defaultProfile must be a non-empty string.`],
      [{ profiles: ['a'] }, (p) => `Config ${p} profiles must be an object.`],
      [{ defaultProfile: 'prod', profiles: { dev: {} } }, (p) => `Config ${p} defaultProfile "prod" names no profile.`],
      [{ profiles: { dev: 'testnet' } }, () => 'profiles.dev must be an object.'],
      [{ profiles: { dev: { db: '' } } }, () => 'profiles.dev.db must be a non-empty string.'],
      [{ profiles: { dev: { tenant: 5 } } }, () => 'profiles.dev.tenant must be a non-empty string.'],
      [{ profiles: { dev: { accounts: A } } }, () => 'profiles.dev.accounts must be a list of strings.'],
      [{ profiles: { dev: { accounts: [A, 5] } } }, () => 'profiles.dev.accounts must be a list of strings.'],
      [{ profiles: { dev: { interval: 0 } } }, () => 'profiles.dev.interval must be a whole number from 1 to 86400.'],
      [{ profiles: { dev: { settings: ['x'] } } }, () => 'profiles.dev.settings must be an object.'],
      ['{"profiles": ', (p) => `Cannot read config ${p}: `],
    ]
    for (const [content, message] of cases) {
      const { cwd, path } = withFile(content)
      const run = await nostro(cwd, ['config'])
      expect(run.code, JSON.stringify(content)).toBe(2)
      expect(run.stderr, JSON.stringify(content)).toContain(`nostro: ${message(path)}`)
      expect(run.stderr).toContain('Run "nostro config --help" for usage.')
      expect(run.stdout).toBe('')
    }
  })

  it('reports a missing --config file and a profile asked for when there is no file', async () => {
    const cwd = workspace()
    const missing = await nostro(cwd, ['config', '--config', 'absent.json'])
    expect(missing).toMatchObject({ code: 2, stdout: '' })
    expect(missing.stderr).toContain('nostro: Cannot read config absent.json: no such file.')

    const env = { XDG_CONFIG_HOME: join(cwd, 'xdg') }
    const noFile = await nostro(cwd, ['config', '--profile', 'prod'], { env })
    expect(noFile.code).toBe(2)
    expect(noFile.stderr).toContain('nostro: No profile "prod": no config file was found (pass --config or set NOSTRO_CONFIG).')

    const { cwd: empty } = withFile({ version: 1 })
    const none = await nostro(empty, ['config', '--profile', 'prod'])
    expect(none.code).toBe(2)
    expect(none.stderr).toContain('. Available: (none).')
  })

  it('says where the file came from: a flag, NOSTRO_CONFIG, the working directory or XDG_CONFIG_HOME', async () => {
    const { cwd, path } = withFile({ profiles: { dev: { tenant: 'from-file', settings: { theme: 'dark' } } }, defaultProfile: 'dev' }, 'custom.json')
    expect((await settings(cwd, ['--config', 'custom.json'])).config).toEqual({ setting: 'config', value: path, source: 'flag' })
    const fromEnv = await settings(cwd, [], { NOSTRO_CONFIG: 'custom.json' })
    expect(fromEnv.config).toEqual({ setting: 'config', value: path, source: 'environment' })
    expect(fromEnv.tenant).toEqual({ setting: 'tenant', value: 'from-file', source: 'profile' })
    expect(fromEnv.profile).toEqual({ setting: 'profile', value: 'dev', source: 'default' })

    const elsewhere = workspace()
    const xdg = join(elsewhere, 'xdg')
    mkdirSync(join(xdg, 'nostro'), { recursive: true })
    writeFileSync(join(xdg, 'nostro', 'nostro.json'), JSON.stringify({ profiles: { home: { db: 'home.db' } }, defaultProfile: 'home' }))
    const discovered = await settings(elsewhere, [], { XDG_CONFIG_HOME: xdg })
    expect(discovered.config).toEqual({ setting: 'config', value: join(xdg, 'nostro', 'nostro.json'), source: 'discovered' })
    expect(discovered.db).toEqual({ setting: 'db', value: 'home.db', source: 'profile' })
    // A blank XDG_CONFIG_HOME is the same as none: the file under it is not read.
    expect(await settings(elsewhere, [], { XDG_CONFIG_HOME: '   ' })).toEqual(await settings(elsewhere))
  })
})

describe('settings read from a profile', () => {
  const profile = { port: 9000, interval: 60, accounts: [A], tenant: 'acme' }
  const loaded = () => {
    const { cwd } = withFile({ profiles: { prod: profile } })
    const base = io(cwd)
    const config = loadConfig(base, undefined, 'prod')!
    return { ...base, config }
  }

  it('turns numbers into strings, and refuses a list where a string belongs, naming the profile', () => {
    const withConfig = loaded()
    expect(stringSetting('port', args(), withConfig)).toEqual({ value: '9000', source: 'profile' })
    expect(stringSetting('tenant', args({ tenant: 'flag' }), withConfig)).toEqual({ value: 'flag', source: 'flag' })
    let error: unknown
    try {
      stringSetting('accounts', args(), withConfig)
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(UsageError)
    expect((error as Error).message).toBe('profile "prod" accounts must be a string.')
  })

  it('reads a list from a list or a string, and nothing from a number', () => {
    const withConfig = loaded()
    expect(stringsSetting('accounts', args(), withConfig)).toEqual({ value: [A], source: 'profile' })
    expect(stringsSetting('accounts', args(), io(withConfig.cwd, { NOSTRO_ACCOUNTS: `${A}, ${A}` }))).toEqual({ value: [A, A], source: 'environment' })
    expect(stringsSetting('interval', args(), withConfig)).toEqual({ value: [], source: 'profile' })
    expect(stringsSetting('accounts', args(), io(withConfig.cwd))).toEqual({ value: [], source: 'default' })
  })

  it('refuses a number setting that is neither a number nor digits, and one out of range', () => {
    const withConfig = loaded()
    expect(numberSetting('interval', args(), withConfig, 30, 1, 86_400)).toEqual({ value: 60, source: 'profile' })
    expect(() => numberSetting('accounts', args(), withConfig, 1, 1, 10)).toThrow('profile "prod" accounts must be a whole number from 1 to 10.')
    expect(() => numberSetting('port', args(), withConfig, 8080, 0, 8999)).toThrow('profile "prod" port must be a whole number from 0 to 8999.')
    expect(() => numberSetting('port', args({ port: '1.5' }), withConfig, 8080, 0, 65_535)).toThrow('--port must be a whole number from 0 to 65535.')
    expect(() => numberSetting('interval', args(), io(withConfig.cwd, { NOSTRO_INTERVAL: '0' }), 30, 1, 86_400)).toThrow(
      'NOSTRO_INTERVAL must be a whole number from 1 to 86400.',
    )
  })

  it('labels each source the way a person would set it', () => {
    const withConfig = loaded()
    expect(labelFor('accounts', 'flag', withConfig)).toBe('--account')
    expect(labelFor('horizon', 'environment', withConfig)).toBe('NOSTRO_HORIZON_URL')
    expect(labelFor('db', 'profile', withConfig)).toBe('profile "prod" db')
    expect(labelFor('db', 'profile', io(withConfig.cwd))).toBe('profile "" db')
    expect(labelFor('port', 'default', withConfig)).toBe('--port')
    expect(labelFor('schema', 'default', withConfig)).toBe('--schema')
  })
})
