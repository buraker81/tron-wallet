/**
 * Main-process benchmark: every IPC-facing function that touches the history cache, on a synthetic ~100k-row
 * account. Reports total ms and the longest event-loop block per scenario (what makes a window "Not Responding").
 *   npm run bench            builds bench/.data on first use (needs the network once), then measures
 *   npm run bench -- --rebuild | --reps=5 | --json | --offline (build from bench/fixtures, no network; or BENCH_OFFLINE=1)
 */
import { DATA, GENESIS } from './env.mts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const args = process.argv.slice(2)
const REPS = Number(args.find((a) => a.startsWith('--reps='))?.slice(7) || 3)
const JSON_OUT = args.includes('--json')
const LIMIT_MS = 100

if (args.includes('--rebuild') || !existsSync(join(DATA, 'cache.sqlite'))) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'build.mts'), ...(args.includes('--offline') ? ['--offline'] : [])], { stdio: 'inherit' })
  if (r.status) process.exit(r.status)
}

const { setNetwork } = await import('../src/main/client')
// ADR 0047: the engine runs in-process here (this measures the engine itself; in the app it runs in a utility
// process behind src/main/historyCache.ts), with its host wired straight to the main-process modules
const hc = await import('../src/main/historyEngine')
hc.setHost((await import('../src/main/historyHost')).localHost())
const { EMPTY_FILTERS } = await import('../src/shared/historyData')
setNetwork('shasta')

const USDT = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
const base = { days: 30, filters: EMPTY_FILTERS, page: 0, pageSize: 100, tokens: [] as { contract: string; balance: number | null }[] }
const q = (o: Partial<typeof base> & { anomaly?: any }) => ({ ...base, ...o })
const tokens = [{ contract: USDT, balance: 1000 }]

// Event-loop lateness sampler: a 5 ms interval records how late it fires. (perf_hooks.monitorEventLoopDelay was
// tried first but did not report a 200 ms synchronous block on Node 24, so it is not used.)
const RES = 5
let last = 0
let maxLate = 0
let timer: NodeJS.Timeout | undefined
const start = () => {
  maxLate = 0
  last = performance.now()
  timer = setInterval(() => {
    const n = performance.now()
    maxLate = Math.max(maxLate, n - last - RES)
    last = n
  }, RES)
}
const stop = () => clearInterval(timer)
const tick = () => new Promise<void>((r) => setTimeout(r, 25))

interface Row {
  name: string
  ms: number
  block: number
}
const rows: Row[] = []

/** run `fn` REPS times; total ms = median, longest block = max over the runs (minus the 5 ms sampling floor) */
async function measure(name: string, fn: (i: number) => Promise<unknown>, reps = REPS): Promise<void> {
  const ms: number[] = []
  let block = 0
  for (let i = 0; i < reps; i++) {
    await tick()
    start()
    const t = performance.now()
    await fn(i)
    ms.push(performance.now() - t)
    await tick() // let the monitor see a block that ended with the call
    stop()
    block = Math.max(block, maxLate)
  }
  ms.sort((a, b) => a - b)
  const row = { name, ms: Math.round(ms[ms.length >> 1]), block: Math.max(0, Math.round(block)) }
  rows.push(row)
  if (!JSON_OUT) console.log(`${row.block > LIMIT_MS ? '!!' : 'ok'}  ${name.padEnd(46)} ${String(row.ms).padStart(7)} ms  block ${String(row.block).padStart(6)} ms`)
}


// ADR 0053: totals straight from the stored day summaries, before the index is loaded (none on a fresh cache)
await measure('historySummary 1000d (stored day sums)', () => hc.historySummary(GENESIS, 1000), 1)

// cold account load: first query of the process (SQLite pages -> items, merge, anomalies)
await measure('cold load: historyQuery 30d', () => hc.historyQuery(GENESIS, q({})), 1)

await measure('historyQuery 30d', () => hc.historyQuery(GENESIS, q({})))
await measure('historyQuery 1y', () => hc.historyQuery(GENESIS, q({ days: 365 })))
await measure('historyQuery all (1000d)', () => hc.historyQuery(GENESIS, q({ days: 1000 })))
await measure('historyQuery all, USDT balance series', () => hc.historyQuery(GENESIS, q({ days: 1000, tokens })))
await measure('historyQuery all, page 50', () => hc.historyQuery(GENESIS, q({ days: 1000, page: 50 })))
await measure('historyQuery all, search text', () =>
  hc.historyQuery(GENESIS, q({ days: 1000, filters: { ...EMPTY_FILTERS, search: 'abc' } }))
)
await measure('historyQuery all, kind+direction filter', () =>
  hc.historyQuery(GENESIS, q({ days: 1000, filters: { ...EMPTY_FILTERS, kinds: ['trc20'], direction: 'in' } }))
)
await measure('historyQuery all, anomaly params changed', (i) =>
  hc.historyQuery(GENESIS, q({ days: 1000, anomaly: { largeFactor: 5.5 + i } }))
)
await measure('historyAnomalies 30d', () => hc.historyAnomalies(GENESIS, 30))
await measure('historyAnomalies 1000d, params changed', (i) => hc.historyAnomalies(GENESIS, 1000, { largeFactor: 7.5 + i }))
await measure('historyExport 30d', () => hc.historyExport(GENESIS, { days: 30, filters: EMPTY_FILTERS }))
await measure('historyExport all', () => hc.historyExport(GENESIS, { days: 1000, filters: EMPTY_FILTERS }))
await measure('windowTotals 30d (insights advice)', () => hc.windowTotals(GENESIS, 30))
await measure('counterparties all, by count (W47, target < 20 ms)', () => hc.counterparties(GENESIS, { days: 0, by: 'count', limit: 25 }))
await measure('counterparties 1y, by usdt (W47)', () => hc.counterparties(GENESIS, { days: 365, by: 'usdt', limit: 25 }))
await measure('pastRecipients (send safety)', () => hc.pastRecipients(GENESIS))
await measure('liveContext (live alerts)', () => hc.liveContext(GENESIS))
await measure('approvalHistory (approvals tab)', () => hc.approvalHistory(GENESIS))

// a sync page arrives (one new row), then the history tab re-queries
await measure('new row arrives, then historyQuery 30d', async (i) => {
  const now = Date.now()
  hc.insertRows('shasta', GENESIS, 'all', [
    {
      txID: `bench-new-${now}-${i}`,
      block_timestamp: now,
      ret: [{ contractRet: 'SUCCESS', fee: 0 }],
      raw_data: { contract: [{ type: 'TransferContract', parameter: { value: { owner_address: '41' + '11'.repeat(20), to_address: '41' + '22'.repeat(20), amount: 1_000_000 } } }] },
      signature: ['x']
    }
  ])
  await new Promise((r) => setTimeout(r, 50)) // addToAccount is async
  return hc.historyQuery(GENESIS, q({}))
})

if (JSON_OUT) console.log(JSON.stringify(rows, null, 2))
else {
  console.log('\n| scenario | total ms | longest block ms |\n|---|---:|---:|')
  for (const r of rows) console.log(`| ${r.name} | ${r.ms} | ${r.block}${r.block > LIMIT_MS ? ' (over)' : ''} |`)
  const over = rows.filter((r) => r.block > LIMIT_MS)
  console.log(over.length ? `\n${over.length} scenario(s) block the event loop for more than ${LIMIT_MS} ms` : `\nall scenarios stay under ${LIMIT_MS} ms`)
}
process.exit(0)
