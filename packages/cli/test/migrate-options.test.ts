import { existsSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { registerJournalFunctions } from '@nostro-labs/store-sqlite'
import { MIGRATIONS } from '../../store-sqlite/src/schema.js'
import { migrated, nostro, workspace } from './helpers.js'

const LATEST = MIGRATIONS.length

/** A SQLite file brought to one schema version below the latest, the way an older nostro left it. */
function olderDatabase(file: string): void {
  const db = new Database(file)
  try {
    registerJournalFunctions(db)
    for (let v = 1; v < LATEST; v++) {
      db.exec(MIGRATIONS[v - 1]!)
      db.pragma(`user_version = ${v}`)
    }
  } finally {
    db.close()
  }
}

describe('nostro migrate: checks, drift details and backups', () => {
  it('says a database one version behind needs migrating, and --check changes nothing', async () => {
    const cwd = workspace()
    const file = join(cwd, 'nostro.db')
    olderDatabase(file)
    expect(await nostro(cwd, ['migrate', '--check'])).toEqual({
      code: 1,
      stdout: '',
      stderr: `${file} is at schema version ${LATEST - 1}; expected ${LATEST}. Run "nostro migrate".\n`,
    })
    const db = new Database(file, { readonly: true })
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST - 1)
    db.close()
  }, 60_000)

  it('backs up an older SQLite file before upgrading it, unless told not to', async () => {
    const cwd = workspace()
    const file = join(cwd, 'nostro.db')
    olderDatabase(file)
    expect(await nostro(cwd, ['migrate'])).toEqual({
      code: 0,
      stdout: `Migrated ${file} from schema version ${LATEST - 1} to ${LATEST}.\n`,
      stderr: '',
    })
    const backup = join(cwd, `nostro.db.v${LATEST - 1}.bak`)
    expect(existsSync(backup)).toBe(true)
    const copy = new Database(backup, { readonly: true })
    expect(copy.pragma('user_version', { simple: true })).toBe(LATEST - 1)
    copy.close()
    expect((await nostro(cwd, ['migrate', '--check'])).stdout).toBe(`${file} schema is intact (version ${LATEST}).\n`)

    olderDatabase(join(cwd, 'other.db'))
    const prefixed = await nostro(cwd, ['migrate', '--db', 'sqlite:other.db', '--json'])
    expect(JSON.parse(prefixed.stdout)).toEqual({ database: join(cwd, 'other.db'), from: LATEST - 1, to: LATEST })
    expect(existsSync(join(cwd, `other.db.v${LATEST - 1}.bak`))).toBe(true)

    olderDatabase(join(cwd, 'third.db'))
    expect((await nostro(cwd, ['migrate', '--db', 'third.db', '--no-backup'])).code).toBe(0)
    expect(existsSync(join(cwd, `third.db.v${LATEST - 1}.bak`))).toBe(false)
  }, 120_000)

  it('answers --check in JSON, and describes each kind of drift', async () => {
    const cwd = await migrated()
    const file = join(cwd, 'nostro.db')
    expect(JSON.parse((await nostro(cwd, ['migrate', '--check', '--json'])).stdout)).toEqual({ database: file, version: LATEST, ok: true, differences: [] })

    const db = new Database(file)
    db.exec('DROP TRIGGER events_no_delete')
    db.exec('DROP TRIGGER events_no_update')
    db.exec("CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'changed'); END")
    db.exec('CREATE INDEX events_extra ON events (type)')
    db.exec('CREATE TABLE stray (x INTEGER)')
    db.close()

    const bad = await nostro(cwd, ['migrate', '--check'])
    expect(bad.code).toBe(1)
    expect(bad.stdout).toBe('')
    const lines = bad.stderr.trimEnd().split('\n')
    expect(lines[0]).toBe(`${file} schema differs from fresh migration (4 difference(s)):`)
    expect(lines.slice(1)).toEqual([
      expect.stringMatching(/^ {2}\[extra\] index events\.events_extra \(actual .*events_extra.*\)$/),
      expect.stringMatching(/^ {2}\[missing\] trigger events\.events_no_delete \(expected .*events_no_delete.*\)$/),
      expect.stringMatching(/^ {2}\[different\] trigger events\.events_no_update \(expected .*append-only.*, got .*changed.*\)$/),
      '  [extra] table stray',
    ])
    const json = JSON.parse((await nostro(cwd, ['migrate', '--check', '--json'])).stdout) as { ok: boolean; differences: { status: string }[] }
    expect(json.ok).toBe(false)
    expect(json.differences.map((d) => d.status)).toEqual(['extra', 'missing', 'different', 'extra'])
  }, 60_000)
})
