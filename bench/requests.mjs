// Provider requests per tab in the real Electron app (ADR 0043): `npm run build && npm run bench:requests`.
// Shasta, scratch data files, one throwaway key (reads only, never signs or broadcasts). Counts come from the
// TRON_WALLET_DEBUG_REQUESTS counter in the main process (host + endpoint name, no addresses).
//   node bench/requests.mjs            compare with bench/requests.budget.json, exit 1 when a step exceeds budget + 20 %
//   node bench/requests.mjs --update   record the current counts as the budget
import { _electron as electron } from 'playwright'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

import { fileURLToPath } from 'node:url'
// resolve() drops the trailing separator: on Windows a quoted arg ending in \ escapes its closing quote
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const BUDGET_FILE = join(ROOT, 'bench/requests.budget.json')
const update = process.argv.includes('--update')
const dir = mkdtempSync(join(tmpdir(), 'tron-wallet-bench-req-'))
const f = (n) => join(dir, n)
writeFileSync(f('keys.json'), JSON.stringify([{ id: 1, address: 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy', privateKey: randomBytes(32).toString('hex') }]))
const env = {
  ...process.env, TRON_WALLET_DEBUG_REQUESTS: '1',
  KEYS_FILE: f('keys.json'), NODES_FILE: f('nodes.json'), VAULT_FILE: f('vault.json'), TOKENS_FILE: f('tokens.json'),
  CONTACTS_FILE: f('contacts.json'), OFFLINE_FILE: f('offline.json'), NFTS_FILE: f('nfts.json'), RECURRING_FILE: f('recurring.json'),
  INVOICES_FILE: f('invoices.json'), CACHE_FILE: f('cache.sqlite')
}
const app = await electron.launch({ args: [ROOT, `--user-data-dir=${f('ud')}`], cwd: ROOT, env })
const steps = {} // step -> { total, byEndpoint }
// History backfill (paging a big account, receipts) lands in whichever tab is open when the timer allows: it is a
// budgeted download, not duplication, so it is summed in its own bucket instead of charging a step
const SYNC = /\/transactions|gettransactioninfobyid|account\/analysis/
let sync = 0
let last = {}
const mark = async (step) => {
  const s = await app.evaluate(() => ({ counts: { ...(globalThis.__requestStats?.counts ?? {}) }, saved: { ...(globalThis.__requestStats?.saved ?? {}) } }))
  const by = {}
  for (const [k, v] of Object.entries(s.counts)) {
    const d = v - (last[k] ?? 0)
    if (d <= 0) continue
    if (SYNC.test(k)) sync += d
    else by[k] = d
  }
  last = s.counts
  const saved = Object.values(s.saved).reduce((a, b) => a + b, 0)
  steps[step] = { total: Object.values(by).reduce((a, b) => a + b, 0), by, savedSoFar: saved }
}
// wait until the request counter stops moving (the node queue drains), so a tab is not charged for the previous one
const total = () => app.evaluate(() => Object.values(globalThis.__requestStats?.counts ?? {}).reduce((a, b) => a + b, 0))
const settle = async (page, minMs = 2500, maxMs = 25000) => {
  await page.waitForTimeout(minMs)
  let prev = await total()
  for (let waited = 0; waited < maxMs; waited += 1000) {
    await page.waitForTimeout(1000)
    const now = await total()
    if (now === prev) return
    prev = now
  }
}
try {
  const page = await app.firstWindow()
  await page.waitForSelector('nav[aria-label="tab groups"]', { timeout: 30000 })
  await settle(page, 5000)
  await mark('startup')
  const groups = page.locator('nav[aria-label="tab groups"] button')
  for (let g = 0; g < (await groups.count()); g++) {
    await groups.nth(g).click()
    const tabs = page.locator('nav[aria-label="tabs"] button')
    for (let i = 0; i < (await tabs.count()); i++) {
      const name = (await tabs.nth(i).innerText()).trim()
      await tabs.nth(i).click()
      await settle(page)
      await mark(`tab ${g + 1}/${name}`)
    }
  }
  // send form: recipient check + fee estimate
  await groups.nth(0).click()
  await page.locator('nav[aria-label="tabs"] button', { hasText: 'send-trx' }).click()
  await page.waitForTimeout(1500)
  await mark('send-trx (open)')
  await page.locator('.form input[placeholder="T..."]').fill('TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL')
  await page.locator('.form input[placeholder="0.0"]').fill('1')
  await settle(page, 4000)
  await mark('send-trx (recipient + amount)')
  await page.waitForTimeout(15000)
  await mark('idle 15 s')
} finally {
  await app.close()
  rmSync(dir, { recursive: true, force: true })
}

const rows = Object.entries(steps)
const sum = rows.reduce((a, [, s]) => a + s.total, 0)
for (const [name, s] of rows) {
  const top = Object.entries(s.by).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k.split(' ').pop()}x${v}`).join(' ')
  console.log(`${name.padEnd(36)} ${String(s.total).padStart(4)}  ${top}`)
}
console.log(`${'history sync (backfill, own bucket)'.padEnd(36)} ${String(sync).padStart(4)}`)
console.log(`${'total (without sync)'.padEnd(36)} ${String(sum).padStart(4)}`)
if (rows.at(-1)) console.log(`served without a request (cache / shared in-flight): ${rows.at(-1)[1].savedSoFar}`)

if (update || !existsSync(BUDGET_FILE)) {
  writeFileSync(BUDGET_FILE, JSON.stringify({ note: 'Recorded by `node bench/requests.mjs --update` (ADR 0043). Steps may use budget + 20 %.', steps: Object.fromEntries(rows.map(([n, s]) => [n, s.total])), total: sum, sync }, null, 2) + '\n')
  console.log(`budget written to ${BUDGET_FILE}`)
  process.exit(0)
}
const budget = JSON.parse(readFileSync(BUDGET_FILE, 'utf8'))
const limit = (n) => Math.ceil(n * 1.2) + 1 // +1: a late block poll or retry must not flap the bench
const over = []
for (const [name, s] of rows) if (name in budget.steps && s.total > limit(budget.steps[name])) over.push(`${name}: ${s.total} > ${limit(budget.steps[name])}`)
if (sync > Math.ceil((budget.sync ?? sync) * 1.2) + 1) over.push(`history sync: ${sync} > ${Math.ceil((budget.sync ?? sync) * 1.2) + 1}`)
if (sum > Math.ceil(budget.total * 1.2)) over.push(`total: ${sum} > ${Math.ceil(budget.total * 1.2)}`)
if (over.length) {
  console.error('over budget:\n  ' + over.join('\n  '))
  process.exit(1)
}
console.log('within budget')
