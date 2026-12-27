import { describe, expect, it } from 'vitest'
import { muxedAddress } from '@nostro-labs/nostro'
import { NETWORK, RATE_LIMIT, RPC, accounts, parse, rateLimit, rpcTokens, rpcUrl } from '../src/args.js'
import { UsageError } from '../src/errors.js'
import type { Io } from '../src/io.js'
import { A, B } from './helpers.js'

const io = (env: Record<string, string> = {}): Io => ({ stdout: { write: () => true }, stderr: { write: () => true }, env, cwd: process.cwd() })
const TOKEN = 'CDPA6UK4WBQREP3JQIPZPNTG7W7M7ICX3B3JMMUKSVSUAQJ3EZ6IWWHA'
const swapLast = (id: string) => `${id.slice(0, -1)}${id.endsWith('A') ? 'B' : 'A'}`

function usage(fn: () => unknown, message: string): void {
  let thrown: unknown
  try {
    fn()
  } catch (err) {
    thrown = err
  }
  expect(thrown).toBeInstanceOf(UsageError)
  expect((thrown as Error).message).toBe(message)
}

describe('--rate-limit and --burst', () => {
  it('reads a fractional rate and a burst, and defaults the burst to one', () => {
    expect(rateLimit(parse(['--rate-limit', '2.5', '--burst', '3'], RATE_LIMIT))).toEqual({ requestsPerSecond: 2.5, burst: 3 })
    expect(rateLimit(parse(['--rate-limit', '10'], RATE_LIMIT))).toEqual({ requestsPerSecond: 10, burst: 1 })
    expect(rateLimit(parse([], RATE_LIMIT))).toBeUndefined()
  })

  it('refuses a rate that is not a positive number', () => {
    for (const rate of ['0', '0.0', '-1', '1e3', 'fast']) {
      usage(() => rateLimit(parse([`--rate-limit=${rate}`], RATE_LIMIT)), '--rate-limit must be a positive number of requests per second.')
    }
    usage(() => rateLimit(parse(['--burst', '2'], RATE_LIMIT)), '--burst needs --rate-limit.')
  })
})

describe('--rpc and --token', () => {
  it('takes an http(s) RPC URL from the flag or the environment, and refuses other schemes', () => {
    expect(rpcUrl(parse(['--rpc', 'http://localhost:8000/rpc'], RPC), io())).toBe('http://localhost:8000/rpc')
    expect(rpcUrl(parse([], RPC), io({ NOSTRO_RPC_URL: 'https://rpc.example' }))).toBe('https://rpc.example')
    expect(rpcUrl(parse([], RPC), io({ NOSTRO_RPC_URL: '  ' }))).toBeUndefined()
    usage(() => rpcUrl(parse(['--rpc', 'ws://rpc.example'], RPC), io()), '--rpc must be an http(s) URL, not "ws://rpc.example".')
    usage(() => rpcUrl(parse([], RPC), io({ NOSTRO_RPC_URL: 'file:///etc/passwd' })), '--rpc must be an http(s) URL, not "file:///etc/passwd".')
  })

  it('reads each token once, from the flag before the environment', () => {
    const other = `C${'A'.repeat(55)}`
    expect(rpcTokens(parse(['--token', `${TOKEN}:7`, '--token', `${TOKEN}:7`, '--token', `${other}:0`], RPC), io({ NOSTRO_TOKENS: `${other}:3` }))).toEqual([
      { id: TOKEN, decimals: 7 },
      { id: other, decimals: 0 },
    ])
    expect(rpcTokens(parse([], RPC), io({ NOSTRO_TOKENS: ` ${TOKEN}:6, ${other}:18 ${TOKEN}:6 ` }))).toEqual([
      { id: TOKEN, decimals: 6 },
      { id: other, decimals: 18 },
    ])
  })

  it('refuses a token without exactly one decimals part, or with decimals out of range', () => {
    usage(() => rpcTokens(parse(['--token', TOKEN], RPC), io()), `--token ${JSON.stringify(TOKEN)} must be C...:<decimals>.`)
    usage(() => rpcTokens(parse(['--token', `${TOKEN}:7:1`], RPC), io()), `--token ${JSON.stringify(`${TOKEN}:7:1`)} must be C...:<decimals>.`)
    usage(() => rpcTokens(parse([], RPC), io({ NOSTRO_TOKENS: `${A}:7` })), `--token ${JSON.stringify(`${A}:7`)} has an invalid contract id.`)
    usage(() => rpcTokens(parse(['--token', `${TOKEN}:19`], RPC), io()), '--token decimals must be a whole number from 0 to 18, not "19".')
    usage(() => rpcTokens(parse(['--token', `${TOKEN}:-1`], RPC), io()), '--token decimals must be a whole number from 0 to 18, not "-1".')
  })
})

describe('--account', () => {
  const pick = (list: string[], env: Record<string, string> = {}) => accounts(parse(list.flatMap((a) => ['--account', a]), NETWORK), io(env))

  it('returns each classic account once, from the flags or NOSTRO_ACCOUNTS', () => {
    expect(pick([A, B, A])).toEqual([A, B])
    expect(pick([], { NOSTRO_ACCOUNTS: `${B}, ${A} ${B}` })).toEqual([B, A])
  })

  it('names what is wrong with a contract, a muxed address or a bad checksum', () => {
    const muxed = muxedAddress(A, 7n)
    usage(() => pick([A, TOKEN]), `${JSON.stringify(TOKEN)} is a contract address (C...); Horizon only indexes classic G... accounts.`)
    usage(() => pick([muxed]), `${JSON.stringify(muxed)} is a muxed address (M...); Horizon only indexes classic G... accounts. Use ${A} instead.`)
    usage(() => pick([swapLast(muxed)]), `${JSON.stringify(swapLast(muxed))} has an invalid checksum; check the account id.`)
    usage(() => pick([swapLast(A)]), `${JSON.stringify(swapLast(A))} has an invalid checksum; check the account id.`)
    usage(() => pick([], { NOSTRO_ACCOUNTS: `${B},${swapLast(B)}` }), `${JSON.stringify(swapLast(B))} has an invalid checksum; check the account id.`)
    usage(() => pick(['GABC']), '"GABC" is not a G... account id.')
    usage(() => pick([]), 'Name at least one account: --account G... (or set NOSTRO_ACCOUNTS).')
  })
})
