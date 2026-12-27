import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { eventCursorKey } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { main } from '../src/index.js'
import type { Output } from '../src/io.js'
import { A, migrated, nostro } from './helpers.js'

/** Three invoices and a cancellation: four events. */
async function logged(): Promise<string> {
  const cwd = await migrated()
  for (const ref of ['INV-1', 'INV-2', 'INV-3']) await nostro(cwd, ['expect', ref, '--account', A, '--amount', '1'])
  await nostro(cwd, ['cancel', 'INV-3', '--reason', 'mistake'])
  return cwd
}

type Event = { type: string; seq: number; id: string }
const parse = (stdout: string): Event[] => stdout.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Event)

async function withStore<T>(cwd: string, fn: (store: SqliteStore) => Promise<T>): Promise<T> {
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  try {
    return await fn(store)
  } finally {
    await store.close()
  }
}

const cursor = (cwd: string) => withStore(cwd, (store) => store.getCursor(eventCursorKey('default', 'events')))

async function run(cwd: string, argv: string[], stdout: Output, signal?: AbortSignal) {
  let stderr = ''
  const code = await main(argv, { stdout, stderr: { write: (s) => ((stderr += s), true) }, env: {}, cwd, ...(signal === undefined ? {} : { signal }) })
  return { code, stderr }
}

describe('nostro events: cursors moved elsewhere, stops and signals', () => {
  it('prints nothing when already told to stop, but still saves where the consumer starts', async () => {
    const cwd = await logged()
    let stdout = ''
    const stop = new AbortController()
    stop.abort()
    expect(await run(cwd, ['events', '--follow'], { write: (s) => ((stdout += s), true) }, stop.signal)).toEqual({ code: 0, stderr: '' })
    expect(stdout).toBe('')
    expect(await cursor(cwd)).toBe('0')
  })

  it('stops after the event it was printing when told to stop, leaving the rest for next time', async () => {
    const cwd = await logged()
    const stop = new AbortController()
    let stdout = ''
    const first = await run(cwd, ['events'], { write: (s) => ((stdout += s), stop.abort(), true) }, stop.signal)
    expect(first).toEqual({ code: 0, stderr: '' })
    const printed = parse(stdout)
    expect(printed.map((e) => e.type)).toEqual(['expectation.created'])
    expect(await cursor(cwd)).toBe(String(printed[0]!.seq))
    expect(parse((await nostro(cwd, ['events'])).stdout).map((e) => e.type)).toEqual(['expectation.created', 'expectation.created', 'expectation.cancelled'])
  })

  it('follows another consumer that moved the shared cursor while it was writing', async () => {
    const cwd = await logged()
    const all = parse((await nostro(cwd, ['events', '--consumer', 'peek'])).stdout)
    expect(all).toHaveLength(4)
    let stdout = ''
    let moved = false
    const slow: Output = {
      write: (s) => {
        stdout += s
        return moved
      },
      once: (_event, listener) => {
        moved = true
        // Another process with the same consumer name gets to the third event first.
        void withStore(cwd, (store) => store.transaction((tx) => tx.setCursor(eventCursorKey('default', 'events'), String(all[2]!.seq)))).then(listener)
      },
    }
    expect(await run(cwd, ['events'], slow)).toEqual({ code: 0, stderr: '' })
    expect(parse(stdout).map((e) => e.seq)).toEqual([all[0]!.seq, all[3]!.seq])
    expect(await cursor(cwd)).toBe(String(all[3]!.seq))
  })

  it('treats a command killed by a signal as a timeout and does not advance', async () => {
    const cwd = await logged()
    let stdout = ''
    const killed = await run(cwd, ['events', '--exec', process.execPath, '--', '-e', "process.kill(process.pid, 'SIGTERM')"], {
      write: (s) => ((stdout += s), true),
    })
    expect(killed.code).toBe(1)
    expect(killed.stderr).toMatch(/^nostro: --exec exited with status 124 on event \S+; cursor not advanced\.\n$/)
    expect(stdout).toBe('')
    expect(await cursor(cwd)).toBe('0')
  }, 30_000)
})
