// Real Electron app (not the mock): visits every tab group / tab and the main modals through the real preload and
// IPC handlers, then fails if any IPC call was rejected by the schemas (W35) or the page shows "Invalid request".
// Uses scratch data files with one random throwaway key (Shasta); reads the network, never signs or broadcasts.
// W50: also kills the history engine process (ADR 0047) and checks that it restarts and answers again.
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
  CONTACTS_FILE: f('contacts.json'), OFFLINE_FILE: f('offline.json'), NFTS_FILE: f('nfts.json'), RECURRING_FILE: f('recurring.json'), INVOICES_FILE: f('invoices.json')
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
  const done = []
  // forms through real IPC: recipient check + fee estimate + review modal, then cancel (never confirms / signs a tx)
  await groups.nth(0).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'send-trx' }).click()
  await page.locator('.form input[placeholder="T..."]').fill('TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL')
  await page.locator('.form input[placeholder="0.0"]').fill('1')
  await page.waitForTimeout(4000) // estimate + recipient check
  const send = page.getByRole('button', { name: 'Send TRX' })
  if (await send.isEnabled()) {
    await send.click()
    await page.getByRole('button', { name: 'confirm and sign' }).waitFor({ timeout: 15000 })
    done.push('review')
    await page.keyboard.press('Escape') // cancels the review
    await page.waitForTimeout(500)
  }
  // message signing with the throwaway key (local, nothing broadcast) and verify
  await groups.nth(2).click()
  const msgTab = page.locator('nav[aria-label="tabs"] button', { hasText: 'messages' })
  if (!(await msgTab.count())) console.log('message: no messages tab in group 3')
  if (await msgTab.count()) {
    await msgTab.click()
    const text = page.locator('section[aria-label="sign a message"] textarea').first()
    if (await text.count()) {
      await text.fill('electron smoke')
      const sign = page.locator('section[aria-label="sign a message"] button.primary').first()
      if (await sign.isEnabled()) await sign.click()
      await page.waitForTimeout(1500)
      if (await page.getByLabel('signed message json').count()) done.push('message')
      else console.log('message: not signed;', await page.locator('section[aria-label="sign a message"]').innerText())
    }
  }
  // tx lookup of a real Shasta tx (read-only)
  const lookTab = page.locator('nav[aria-label="tabs"] button', { hasText: 'lookup' })
  if (await lookTab.count()) {
    await lookTab.click()
    const input = page.getByLabel('transaction id or link')
    await input.fill('0'.repeat(64))
    await input.press('Enter')
    await page.waitForTimeout(3000)
    if (await page.getByText(/not found/).count()) done.push('lookup')
  }

  for (const name of ['tokens', 'contacts', 'nodes', 'settings']) {
    const b = page.getByRole('button', { name, exact: true })
    if (await b.count()) {
      await b.first().click()
      await page.waitForTimeout(800)
      if (name === 'settings') {
        // W48: the real collector answers (lag line is filled, not "measuring...")
        const lag = (await page.getByTestId('diag-lag').innerText().catch(() => '')) || ''
        if (/max .* ms, p95/.test(lag)) done.push('diagnostics')
        else console.log('diagnostics: no lag line in settings')
      }
      await page.keyboard.press('Escape')
    }
  }
  // W50 (ADR 0047): kill the history engine process; it restarts and history queries are answered again
  const enginePid = await app.evaluate(({ app }) => app.getAppMetrics().find((m) => m.type === 'Utility' && m.name === 'tron-wallet history engine')?.pid)
  if (enginePid) {
    process.kill(enginePid, 'SIGKILL')
    let back = false
    for (let i = 0; i < 60 && !back; i++) {
      await page.waitForTimeout(250)
      const d = await page.evaluate(() => window.api.diagnostics())
      back = d.engine?.state === 'ready' && d.engine.restarts >= 1
    }
    const q = back
      ? await page.evaluate(() =>
          window.api
            .historyQuery('TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy', { days: 30, filters: { kinds: [], direction: 'all', result: 'all', search: '', token: '' }, page: 0, pageSize: 10, tokens: [] })
            .then(() => true, (e) => e.message)
        )
      : 'engine did not come back'
    if (q === true) done.push('engine-restart')
    else console.log('engine restart:', q)
  } else console.log('engine restart: no history engine process found')

  const alerts = (await page.locator('[role="alert"]').allInnerTexts()).filter((a) => /Invalid request|Request refused/.test(a))
  const rejected = logs.join('').match(/\[ipc\][^\n]*/g) ?? []
  console.log(`flows: ${done.join(', ') || 'none'}`)
  console.log(`tabs visited: ${visited}; ipc rejections: ${rejected.length}; invalid-request alerts: ${alerts.length}`)
  for (const r of [...rejected, ...alerts]) console.log('  ' + r)
  failed = visited < 10 || done.length < 3 || !done.includes('engine-restart') || rejected.length > 0 || alerts.length > 0
} finally {
  await app.close()
  rmSync(dir, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
