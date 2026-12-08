import { defineConfig } from 'vitest/config'

// Integration tests against the Shasta testnet (network, read-only: txs are built and estimated, never broadcast).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test-int/**/*.int.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false
  }
})
