// Real Electron app (not the mock): visits every tab group / tab and the main modals through the real preload and
// IPC handlers, then fails if any IPC call was rejected by the schemas (W35) or the page shows "Invalid request".
// Uses scratch data files with one random throwaway key (Shasta); reads the network, never signs or broadcasts.
// Run after `npm run build`: `npm run test:electron`.
import { _electron as electron } from 'playwright'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'tron-wallet-electron-'))
const f = (n) => join(dir, n)
writeFileSync(f('keys.json'), JSON.stringify([{ id: 1, address: 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy', privateKey: randomBytes(32).toString('hex') }]))
const env = {
  ...process.env,
  KEYS_FILE: f('keys.json'), NODES_FILE: f('nodes.json'), VAULT_FILE: f('vault.json'), TOKENS_FILE: f('tokens.json'),
  CONTACTS_FILE: f('contacts.json'), OFFLINE_FILE: f('offline.json'), NFTS_FILE: f('nfts.json'), RECURRING_FILE: f('recurring.json')
}
const logs = []
const app = await electron.launch({ args: [resolve('.'), `--user-data-dir=${f('ud')}`], env })
let failed = false
try {
  app.process().stdout.on('data', (d) => logs.push(String(d)))
  app.process().stderr.on('data', (d) => logs.push(String(d)))
  const page = await app.firstWindow()
  await page.waitForTimeout(4000)
  const groups = page.locator('nav[aria-label="tab groups"] button')
  let visited = 0
  for (let g = 0; g < (await groups.count()); g++) {
    await groups.nth(g).click()
    const tabs = page.locator('nav[aria-label="tabs"] button')
    for (let i = 0; i < (await tabs.count()); i++) {
      await tabs.nth(i).click()
      visited++
      await page.waitForTimeout(1500)
    }
  }
  for (const name of ['tokens', 'contacts', 'nodes', 'settings']) {
    const b = page.getByRole('button', { name, exact: true })
    if (await b.count()) {
      await b.first().click()
      await page.waitForTimeout(800)
      await page.keyboard.press('Escape')
    }
  }
  const alerts = (await page.locator('[role="alert"]').allInnerTexts()).filter((a) => /Invalid request|Request refused/.test(a))
  const rejected = logs.join('').match(/\[ipc\][^\n]*/g) ?? []
  console.log(`tabs visited: ${visited}; ipc rejections: ${rejected.length}; invalid-request alerts: ${alerts.length}`)
  for (const r of [...rejected, ...alerts]) console.log('  ' + r)
  failed = visited < 10 || rejected.length > 0 || alerts.length > 0
} finally {
  await app.close()
  rmSync(dir, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
