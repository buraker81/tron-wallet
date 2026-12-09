// Real-app responsiveness on the 100k-row bench account (`npm run bench:app`, after `npm run build` and `npm run bench`
// once so bench/.data exists): main-process event-loop lag (10 ms timer lateness), renderer long tasks and memory
// after each step of a history / insights walk (`heap` = V8 heap, `arrayBuffers` = typed arrays outside it, e.g. the
// columnar history index of ADR 0042) and, since W50, the history engine process's lag / heap (ADR 0047). Scratch
// key/node files; the bench cache is read, never the real one.
import { _electron as electron } from 'playwright'
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
const ROOT = new URL('..', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'tron-wallet-bench-app-'))
writeFileSync(join(dir, 'keys.json'), JSON.stringify([{ id: 1, address: 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy', privateKey: '11'.repeat(32) }]))
if (!existsSync(join(ROOT, 'bench/.data/cache.sqlite'))) throw new Error('run `npm run bench` once first (builds bench/.data)')
const env = { ...process.env, KEYS_FILE: join(dir, 'keys.json'), NODES_FILE: join(dir, 'nodes.json'), VAULT_FILE: join(dir, 'vault.json'),
  TOKENS_FILE: join(dir, 'tokens.json'), CONTACTS_FILE: join(dir, 'contacts.json'), CACHE_FILE: join(ROOT, 'bench/.data/cache.sqlite') }
const app = await electron.launch({ args: [ROOT, `--user-data-dir=${join(dir, 'ud')}`], cwd: ROOT, env })
await app.evaluate(() => {
  let last = performance.now(); globalThis.__lag = []
  setInterval(() => { const n = performance.now(); globalThis.__lag.push(n - last - 10); last = n }, 10)
})
const page = await app.firstWindow()
await page.waitForSelector('nav[aria-label="tab groups"]', { timeout: 30000 })
await page.evaluate(() => {
  globalThis.__lt = []
  new PerformanceObserver((l) => { for (const e of l.getEntries()) globalThis.__lt.push(Math.round(e.duration)) }).observe({ entryTypes: ['longtask'] })
})
const report = async (label) => {
  const main = await app.evaluate(() => { const l = globalThis.__lag; globalThis.__lag = []; const m = process.memoryUsage(); return { max: Math.round(Math.max(0, ...l)), over50: l.filter((x) => x > 50).length, heap: Math.round(m.heapUsed / 1e6), ab: Math.round(m.arrayBuffers / 1e6), rss: Math.round(m.rss / 1e6) } })
  const r = await page.evaluate(() => { const t = globalThis.__lt; globalThis.__lt = []; return { long: t.length, max: Math.max(0, ...t), sum: t.reduce((a, b) => a + b, 0), heap: Math.round((performance.memory?.usedJSHeapSize || 0) / 1e6) } })
  // W50 (ADR 0047): the history engine process's own lag / memory, through the diagnostics channel; reset per step
  const e = await page.evaluate(async () => {
    const d = await window.api.diagnostics()
    await window.api.resetDiagnostics()
    return d.engine
  })
  const engine = e?.lag ? `| engine ${e.state} lag max ${Math.round(e.lag.max)} ms heap ${Math.round(e.memory.heapUsed / 1e6)} rss ${Math.round(e.memory.rss / 1e6)}` : `| engine ${e?.state ?? 'n/a'}`
  console.log(label.padEnd(28), 'main lag max', main.max, 'ms (>50ms x' + main.over50 + ') heap', main.heap, 'arrayBuffers', main.ab, 'rss', main.rss, '| renderer longtasks', r.long, 'max', r.max, 'sum', r.sum, 'heap', r.heap, engine)
}
await page.waitForTimeout(3000); await report('startup')
const groups = page.locator('nav[aria-label="tab groups"] button')
const tab = async (g, name) => { await groups.nth(g).click(); await page.locator('nav[aria-label="tabs"] button', { hasText: name }).first().click() }
await tab(3, 'history'); await page.waitForTimeout(8000); await report('history open (cold)')
const shown = await page.locator('table tbody tr').count()
if (!shown) throw new Error('history shows no rows (engine not answering?)')
for (const r of ['90d', '1y', 'all']) { const b = page.getByRole('button', { name: r, exact: true }); if (await b.count()) { await b.first().click(); await page.waitForTimeout(2500); await report('history ' + r) } }
const next = page.getByRole('button', { name: /next|›|→/ }); if (await next.count()) { await next.first().click(); await page.waitForTimeout(1500); await report('history next page') }
await tab(3, 'insights'); await page.waitForTimeout(8000); await report('insights')
await tab(0, 'send-trx'); await page.waitForTimeout(3000); await report('back to send')
await tab(3, 'history'); await page.waitForTimeout(4000); await report('history again (warm)')

await app.close()
