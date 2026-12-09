import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  resolve: {
    // unit tests never need the Electron binary (see test/stubs/electron.ts)
    alias: { electron: fileURLToPath(new URL('./test/stubs/electron.ts', import.meta.url)) }
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // scrypt N=2^17 vault tests are slow on a loaded machine; the per-describe 60 s timeouts stay as the floor
    testTimeout: 60_000,
    hookTimeout: 60_000
  }
})
