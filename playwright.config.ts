import { defineConfig, devices } from '@playwright/test'

import { createHash } from 'node:crypto'

// one port per checkout (worktrees of parallel agents would otherwise share 5470 and, with reuseExistingServer,
// test another checkout's app); E2E_PORT overrides
const PORT = Number(process.env.E2E_PORT) || 5470 + (createHash('sha1').update(process.cwd()).digest()[0] % 100)
process.env.E2E_PORT = String(PORT)

export default defineConfig({
  testDir: './e2e',
  testMatch: '*.spec.ts',
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { baseURL: `http://127.0.0.1:${PORT}`, trace: 'retain-on-failure' },
  webServer: {
    command: 'npx vite --config e2e/vite.mock.config.ts',
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000
  },
  projects: [
    { name: 'light', use: { ...devices['Desktop Chrome'], channel: process.env.E2E_CHANNEL || undefined, colorScheme: 'light', viewport: { width: 1400, height: 900 } } },
    { name: 'dark', use: { ...devices['Desktop Chrome'], channel: process.env.E2E_CHANNEL || undefined, colorScheme: 'dark', viewport: { width: 1400, height: 900 } } }
  ]
})
