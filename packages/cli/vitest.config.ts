import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url))

export default defineConfig({
  resolve: {
    // Run against the sources so the CLI, the stores and the testkit share one copy of core.
    alias: {
      'nostro-testkit': source('../testkit/src/index.ts'),
      '@nostro-labs/client': source('../client/src/index.ts'),
      '@nostro-labs/server': source('../server/src/index.ts'),
      '@nostro-labs/store-postgres': source('../store-postgres/src/index.ts'),
      '@nostro-labs/store-sqlite': source('../store-sqlite/src/index.ts'),
      '@nostro-labs/nostro/money': source('../core/src/money/index.ts'),
      '@nostro-labs/nostro/json': source('../core/src/model/json.ts'),
      '@nostro-labs/nostro/webhooks/verify': source('../core/src/webhooks/browser.ts'),
      '@nostro-labs/nostro': source('../core/src/index.ts'),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    // Vitest 4 fails a test that overruns its timeout even while it blocks the event loop, which
    // Vitest 2 could not see; some tests here spend seconds in synchronous work on a busy machine.
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      // Vitest 4 dropped coverage.extension; name the source extensions it used to default to.
      include: ['src/**/*.{js,cjs,mjs,ts,mts,tsx,jsx}'],
      // bin.ts only hands process.argv to main(); it is run, not imported. Vitest 4 takes
      // ../client for part of this package, as its path starts with packages/cli; it is not.
      exclude: ['src/bin.ts', '**/packages/client/**'],
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
  },
})
