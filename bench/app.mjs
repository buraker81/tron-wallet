// Real-app responsiveness on the 100k-row bench account (`npm run bench:app`, after `npm run build` and `npm run bench`
// once so bench/.data exists): main-process event-loop lag (10 ms timer lateness), renderer long tasks and memory
// after each step of a history / insights walk (`heap` = V8 heap, `arrayBuffers` = typed arrays outside it, e.g. the
// columnar history index of ADR 0042) and, since W50, the history engine process's lag / heap (ADR 0047). Scratch
// key/node files; the bench cache is read, never the real one.
//   --json            print the steps as one JSON document (CI artifact) instead of the human lines
//   --max-lag=<ms>    exit 1 when the main-process or engine lag of a history / insights step exceeds it (report only
//                     without the flag)
//   writes a markdown table to $GITHUB_STEP_SUMMARY when set. Data folder: BENCH_DATA (default bench/.data).
import { _electron as electron } from 'playwright'
import { mkdtempSync, writeFileSync, existsSync, appendFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
// resolve() drops the trailing separator: on Windows a quoted arg ending in \ escapes its closing quote
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const args = process.argv.slice(2)
const JSON_OUT = args.includes('--json')
const MAX_LAG = Number(args.find((a) => a.startsWith('--max-lag='))?.slice(10) || 0)
const DATA = process.env.BENCH_DATA || join(ROOT, 'bench/.data')
const steps = []
const dir = mkdtempSync(join(tmpdir(), 'tron-wallet-bench-app-'))
writeFileSync(join(dir, 'keys.json'), JSON.stringify([{ id: 1, address: 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy', privateKey: '11'.repeat(32) }]))
if (!existsSync(join(DATA, 'cache.sqlite'))) throw new Error('run `npm run bench` once first (builds bench/.data)')
const env = { ...process.env, KEYS_FILE: join(dir, 'keys.json'), NODES_FILE: join(dir, 'nodes.json'), VAULT_FILE: join(dir, 'vault.json'),
  TOKENS_FILE: join(dir, 'tokens.json'), CONTACTS_FILE: join(dir, 'contacts.json'), CACHE_FILE: join(DATA, 'cache.sqlite') }
// first launch on a cold CI runner (Windows: Defender scans the fresh electron.exe) can take well over 30 s
const t0 = Date.now()
const app = await electron.launch({ args: [ROOT, `--user-data-dir=${join(dir, 'ud')}`], cwd: ROOT, env, timeout: 180_000 })
const appLog = []
app.process().stdout?.on('data', (d) => appLog.push(String(d)))
app.process().stderr?.on('data', (d) => appLog.push(String(d)))
process.on('exit', (code) => { if (code) console.error('app output:\n' + appLog.join('').slice(-4000)) })
if (!JSON_OUT) console.log(`launch ${Date.now() - t0} ms`)
await app.evaluate(() => {
  let last = performance.now(); globalThis.__lag = []
  setInterval(() => { const n = performance.now(); globalThis.__lag.push(n - last - 10); last = n }, 10)
})
const page = await app.firstWindow()
await page.waitForSelector('nav[aria-label="tab groups"]', { timeout: 120_000 })
const launchMs = Date.now() - t0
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
  steps.push({ step: label, main, renderer: r, engine: e?.lag ? { state: e.state, lagMax: Math.round(e.lag.max), heap: Math.round(e.memory.heapUsed / 1e6), rss: Math.round(e.memory.rss / 1e6) } : { state: e?.state ?? 'n/a' } })
  if (!JSON_OUT) console.log(label.padEnd(28), 'main lag max', main.max, 'ms (>50ms x' + main.over50 + ') heap', main.heap, 'arrayBuffers', main.ab, 'rss', main.rss, '| renderer longtasks', r.long, 'max', r.max, 'sum', r.sum, 'heap', r.heap, engine)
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

const info = { platform: process.platform, arch: process.arch, node: process.version, electron: createRequire(import.meta.url)('electron/package.json').version }
const gated = steps.filter((x) => /^(history|insights)/.test(x.step))
const over = gated.filter((x) => x.main.max > MAX_LAG || (x.engine.lagMax ?? 0) > MAX_LAG)
const failed = MAX_LAG > 0 && over.length > 0
if (JSON_OUT) console.log(JSON.stringify({ info, launchMs, maxLagMs: MAX_LAG || null, failed, steps }, null, 2))
if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = steps.map((x) => `| ${x.step} | ${x.main.max} | ${x.main.over50} | ${x.main.heap} | ${x.engine.lagMax ?? '-'} | ${x.engine.heap ?? '-'} | ${x.renderer.long} | ${x.renderer.max} |`)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
    `### bench:app on ${info.platform}/${info.arch} (Electron ${info.electron}, Node ${info.node})`, '', `launch to first window: ${launchMs} ms`, '',
    '| step | main lag max ms | main lag >50ms | main heap MB | engine lag max ms | engine heap MB | renderer longtasks | renderer longest ms |',
    '|---|---:|---:|---:|---:|---:|---:|---:|', ...rows, '',
    MAX_LAG ? (failed ? `Over the ${MAX_LAG} ms limit: ${over.map((x) => x.step).join(', ')}` : `All history / insights steps within ${MAX_LAG} ms`) : 'Report only (no --max-lag).', ''
  ].join('\n'))
}
if (failed) { console.error(`lag over ${MAX_LAG} ms in: ${over.map((x) => x.step).join(', ')}`); process.exit(1) }
