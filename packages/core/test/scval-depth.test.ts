import { expect, it } from 'vitest'
import { ScValDecodeError, decodeScVal } from '../src/sources/rpc/scval.js'

const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]
const VEC = 16
const VOID = 1

/** `levels` vectors, each holding the next, around one void. */
function nested(levels: number): string {
  const bytes: number[] = []
  for (let i = 0; i < levels; i++) bytes.push(...u32(VEC), ...u32(1), ...u32(1))
  bytes.push(...u32(VOID))
  return Buffer.from(bytes).toString('base64')
}

it('decodes values nested as deep as the chain allows', () => {
  let value = decodeScVal(nested(500))
  let depth = 0
  while (value.type === 'vec') {
    value = value.value[0]!
    depth++
  }
  expect(depth).toBe(500)
  expect(value.type).toBe('void')
})

it('refuses deeper nesting with a decode error, not a stack overflow', () => {
  expect(() => decodeScVal(nested(501))).toThrow(ScValDecodeError)
  expect(() => decodeScVal(nested(100_000))).toThrow(ScValDecodeError)
})
