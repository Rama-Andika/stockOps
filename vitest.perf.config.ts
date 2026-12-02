import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// The configuration of `npm run perf:probe` only (scripts/perf-probe.mjs). It is NOT part of
// `npm test`: it has no globalSetup (so it never recreates stockops_test), no tests/setup.ts (so
// DB_NAME stays the development database), and its files end in .perf.ts, which the main
// configuration does not pick up.
const srcDir = fileURLToPath(new URL('./src', import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '~': srcDir,
    },
  },
  test: {
    environment: 'node',
    include: ['tests/perf/**/*.perf.ts'],
    testTimeout: 30 * 60_000,
    hookTimeout: 60_000,
    pool: 'forks',
    fileParallelism: false,
  },
})
