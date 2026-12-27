import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { A, migrated, nostro } from './helpers.js'

describe('nostro accrual: status text, bad actions and large backfills', () => {
  it('says whether the mode is on or off, and refuses an unknown action', async () => {
    const cwd = await migrated()
    expect(await nostro(cwd, ['accrual', 'status'])).toEqual({ code: 0, stdout: 'Accrual mode is off for default.\n', stderr: '' })
    expect((await nostro(cwd, ['accrual', 'on', '--tenant', 'acme'])).stdout).toBe('Enabled accrual mode for acme; backfilled 0 open expectation(s).\n')
    expect(await nostro(cwd, ['accrual', 'status', '--tenant', 'acme'])).toEqual({ code: 0, stdout: 'Accrual mode is on for acme.\n', stderr: '' })
    expect(await nostro(cwd, ['accrual', 'status'])).toMatchObject({ stdout: 'Accrual mode is off for default.\n' })
    for (const argv of [['accrual'], ['accrual', 'toggle']]) {
      expect(await nostro(cwd, argv)).toEqual({
        code: 2,
        stdout: '',
        stderr: 'nostro: Use "nostro accrual on", "nostro accrual off", or "nostro accrual status".\nRun "nostro accrual --help" for usage.\n',
      })
    }
  })

  it('backfills every open expectation, past the first page of 500', async () => {
    const cwd = await migrated()
    const rows = Array.from({ length: 501 }, (_, i) => `INV-${i + 1},${A},1`)
    writeFileSync(join(cwd, 'invoices.csv'), `reference,account,amount\n${rows.join('\n')}\n`)
    const imported = await nostro(cwd, ['import', 'invoices.csv'])
    expect(imported.code, imported.stderr).toBe(0)
    expect((await nostro(cwd, ['cancel', 'INV-501', '--reason', 'duplicate'])).code).toBe(0)
    expect((await nostro(cwd, ['expect', 'INV-502', '--account', A, '--amount', '2'])).code).toBe(0)
    expect(JSON.parse((await nostro(cwd, ['accrual', 'on', '--backfill', '--json'])).stdout)).toEqual({ tenantId: 'default', active: true, backfilled: 501 })
  }, 120_000)
})
