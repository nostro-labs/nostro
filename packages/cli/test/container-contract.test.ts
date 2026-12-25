import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '../../..')
const read = (p: string) => readFileSync(resolve(root, p), 'utf8')

describe('container security contract', () => {
  it('runs as non-root and does not bake in secrets or signing material', () => {
    const dockerfile = read('Dockerfile')
    expect(dockerfile).toContain('USER node')
    expect(dockerfile).toContain('EXPOSE 8080')
    expect(dockerfile).toContain('NOSTRO_HOST=0.0.0.0')
    expect(dockerfile).not.toMatch(/SECRET_KEY|PRIVATE_KEY|SIGNING|SEED|MNEMONIC/)
  })

  it('smoke script uses the real API key, port and healthcheck contract', () => {
    const smoke = read('scripts/smoke-image.sh')
    expect(smoke).toContain('NOSTRO_API_KEYS=')
    expect(smoke).toContain('/v1/health')
    expect(smoke).toContain('127.0.0.1::8080')
    expect(smoke).toContain('[ "$code" = "401" ]')
    expect(smoke).toContain('id -u')
    expect(smoke).not.toContain('NOSTRO_API_KEY=')
  })
})
