import { describe, expect, it } from 'vitest'
import { FakeHorizon } from 'nostro-testkit'
import { main } from '../src/main.js'
import { A, B, migrated, nostro } from './helpers.js'

describe('nostro sync: retention gaps and stopping', () => {
  it('says how many history gaps it found when Horizon no longer has the start of an account', async () => {
    const cwd = await migrated()
    const h = new FakeHorizon()
    h.payment(20, B, A, '7', { memo: 'kept' })
    h.elderLedger = 10
    const run = await nostro(cwd, ['sync', '--account', A], { fetch: h.fetch })
    expect(run.code, run.stderr).toBe(0)
    const gaps = /^(\d+) history gap\(s\) found where Horizon no longer keeps records; each opened a SOURCE_GAP_DETECTED exception \(nostro exceptions --code SOURCE_GAP_DETECTED\)\.$/m.exec(run.stdout)
    expect(gaps, run.stdout).not.toBeNull()
    const opened = JSON.parse((await nostro(cwd, ['exceptions', '--code', 'SOURCE_GAP_DETECTED', '--json'])).stdout) as { detail: string }[]
    expect(opened.length).toBeGreaterThan(0)
    expect(opened).toHaveLength(Number(gaps![1]))
    for (const e of opened) expect(e.detail).toMatch(/Horizon keeps history from ledger 10, but the read needed the start of the account; records before the window were lost\.$/)
  }, 30_000)

  it('stops with status 130 when interrupted during the first request', async () => {
    const cwd = await migrated()
    const h = new FakeHorizon()
    h.payment(2, B, A, '5', { memo: 'early' })
    const stop = new AbortController()
    let stdout = ''
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      stop.abort()
      return h.fetch(input, init)
    }) as typeof globalThis.fetch
    const code = await main(['sync', '--account', A], {
      stdout: { write: (s) => ((stdout += s), true) },
      stderr: { write: () => true },
      env: {},
      cwd,
      fetch,
      signal: stop.signal,
    })
    expect(code).toBe(130)
    expect(stdout).toBe('')
  }, 30_000)
})
