// Startup benchmark (W42): launches the real built app (Playwright _electron) N times with scratch data and reports
// when each stage happens, in ms since the main process was created. Run after `npm run build`: `npm run bench:startup`.
// The measured stages end at "app mounted" (tab bar rendered), so they do not wait for balance loads; the app still
// talks to Shasta in the background like a normal start. Options: --runs=5, --json.
import { _electron as electron } from 'playwright'
import { mkdtempSync, rmSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split('=')[1] ?? d
const runs = Number(arg('runs', 5))
const asJson = process.argv.includes('--json')

/** JS / CSS sizes of the renderer build; "main" is the biggest entry chunk referenced by index.html. */
function sizes(dir) {
  const out = { js: 0, css: 0, main: 0, chunks: 0 }
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.js')) {
        const s = statSync(p).size
        out.js += s
        out.chunks++
        if (e.name.startsWith('index-')) out.main = Math.max(out.main, s)
      } else if (e.name.endsWith('.css')) out.css += statSync(p).size
    }
  }
  walk(dir)
  return out
}
const dirSize = (d) => {
  let t = 0
  for (const e of readdirSync(d, { withFileTypes: true })) t += e.isDirectory() ? dirSize(join(d, e.name)) : statSync(join(d, e.name)).size
  return t
}
const kb = (n) => Math.round(n / 1024)
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]

const rows = []
for (let i = 0; i < runs; i++) {
  const dir = mkdtempSync(join(tmpdir(), 'tron-wallet-startup-'))
  const f = (n) => join(dir, n)
  writeFileSync(f('keys.json'), JSON.stringify([{ id: 1, address: 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy', privateKey: randomBytes(32).toString('hex') }]))
  const env = {
    ...process.env,
    KEYS_FILE: f('keys.json'), NODES_FILE: f('nodes.json'), VAULT_FILE: f('vault.json'), TOKENS_FILE: f('tokens.json'),
    CONTACTS_FILE: f('contacts.json'), OFFLINE_FILE: f('offline.json'), NFTS_FILE: f('nfts.json'), RECURRING_FILE: f('recurring.json'), INVOICES_FILE: f('invoices.json')
  }
  const app = await electron.launch({ args: [resolve('.'), `--user-data-dir=${f('ud')}`], env })
  try {
    const page = await app.firstWindow()
    await page.waitForSelector('nav[aria-label="tabs"] button', { timeout: 30000 })
    await page.waitForFunction(() => performance.getEntriesByName('app-mounted').length > 0)
    await page.waitForFunction(() => performance.getEntriesByName('first-contentful-paint').length > 0)
    const created = await app.evaluate(() => process.getCreationTime())
    const marks = await app.evaluate(() => globalThis.__startupMarks)
    const r = await page.evaluate(() => {
      const o = performance.timeOrigin
      const e = (n) => o + (performance.getEntriesByName(n)[0]?.startTime ?? NaN)
      return {
        fcp: e('first-contentful-paint'), boot: e('boot-start'), mounted: e('app-mounted'),
        requests: performance.getEntriesByType('resource').filter((x) => /\.(js|css)/.test(x.name)).length
      }
    })
    // interactive from the outside: a tab click is handled and the new tab is marked active
    const tc = Date.now()
    await page.locator('nav[aria-label="tabs"] button').nth(1).click()
    await page.waitForFunction(() => document.querySelectorAll('.tabs button.on').length === 1)
    const click = Date.now() - tc
    const rel = (x) => Math.round(x - created)
    rows.push({
      mainLoaded: rel(marks.mainLoaded), appReady: rel(marks.appReady), handlers: rel(marks.handlersRegistered),
      windowCreated: rel(marks.windowCreated), readyToShow: rel(marks.readyToShow), didFinishLoad: rel(marks.didFinishLoad),
      rendererBoot: rel(r.boot), fcp: rel(r.fcp), interactive: rel(r.mounted), tabClickMs: click, requests: r.requests
    })
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
const keys = Object.keys(rows[0])
const med = Object.fromEntries(keys.map((k) => [k, median(rows.map((x) => x[k]))]))
const bundle = { renderer: sizes('out/renderer'), mainBytes: dirSize('out/main'), preloadBytes: dirSize('out/preload') }
if (process.argv.includes('--json')) console.log(JSON.stringify({ runs: rows, median: med, bundle }, null, 1))
else {
  console.log(`startup, ${runs} runs, ms since the main process was created (median, min-max)`)
  for (const k of keys) {
    const v = rows.map((x) => x[k])
    console.log(`${k.padEnd(14)} ${String(med[k]).padStart(6)}   ${Math.min(...v)}-${Math.max(...v)}`)
  }
  const b = bundle.renderer
  console.log(`renderer: entry chunk ${kb(b.main)} KB, js total ${kb(b.js)} KB in ${b.chunks} files, css ${kb(b.css)} KB; main ${kb(bundle.mainBytes)} KB; preload ${kb(bundle.preloadBytes)} KB`)
}
