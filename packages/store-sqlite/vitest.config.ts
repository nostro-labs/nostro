import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    // Run against core's source so the store, suites and tests share one copy of every class.
    alias: {
      '@nostro-labs/store-conformance': fileURLToPath(new URL('../store-conformance/src/index.ts', import.meta.url)),
      'nostro-testkit': fileURLToPath(new URL('../testkit/src/index.ts', import.meta.url)),
      '@nostro-labs/nostro': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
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
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
  },
})
