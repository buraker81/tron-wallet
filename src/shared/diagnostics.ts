/**
 * Diagnostics (W48, docs/decisions/0045-diagnostics.md): pure helpers shared by main (sampling) and the renderer
 * (report). Nothing here knows an address, txid, amount or key: only channel names, endpoint names and numbers.
 */

export interface LagStats {
  /** samples in the window */
  samples: number
  max: number
  p95: number
  /** samples later than SLOW_MS */
  over: number
  windowMs: number
}

export interface IpcStat {
  channel: string
  count: number
  max: number
  p95: number
  total: number
}

export interface SlowCall {
  channel: string
  ms: number
  /** epoch ms */
  at: number
}

export interface IndexInfo {
  /** `#1`, `#2`, ... never an address */
  account: string
  rows: number
  bytes: number
}

export interface DiagnosticsSnapshot {
  takenAt: number
  uptimeSec: number
  env: { app: string; electron: string; node: string; chrome: string; platform: string; release: string; arch: string; cpus: number }
  lag: LagStats
  memory: { heapUsed: number; heapTotal: number; rss: number; arrayBuffers: number }
  ipc: IpcStat[]
  slow: SlowCall[]
  requests: { name: string; count: number; saved: number }[]
  index: IndexInfo[]
  /** the history engine process (ADR 0047) */
  engine?: EngineInfo
}

/** History engine process (ADR 0047): its own event-loop lag and memory; state and restarts as seen by main. */
export interface EngineInfo {
  state: string
  restarts: number
  lag?: LagStats
  memory?: { heapUsed: number; heapTotal: number; rss: number; arrayBuffers: number }
  uptimeSec?: number
}

export const SLOW_MS = 100
export const LAG_WINDOW_MS = 60_000

/** Nearest-rank percentile of an unsorted list (0 for an empty list). */
export function percentile(values: ArrayLike<number>, p: number): number {
  const n = values.length
  if (!n) return 0
  const sorted = Array.from(values).sort((a, b) => a - b)
  const rank = Math.min(n, Math.max(1, Math.ceil((p / 100) * n)))
  return sorted[rank - 1]
}

/** Fixed-size ring of (time, value) samples; statistics over a trailing time window. */
export class SampleRing {
  private t: Float64Array
  private v: Float64Array
  private head = 0
  private size = 0
  constructor(readonly capacity: number) {
    this.t = new Float64Array(capacity)
    this.v = new Float64Array(capacity)
  }
  push(time: number, value: number): void {
    this.t[this.head] = time
    this.v[this.head] = value
    this.head = (this.head + 1) % this.capacity
    if (this.size < this.capacity) this.size++
  }
  clear(): void {
    this.head = 0
    this.size = 0
  }
  /** values newer than `now - windowMs`, newest first */
  window(now: number, windowMs: number): number[] {
    const out: number[] = []
    for (let i = 0; i < this.size; i++) {
      const k = (this.head - 1 - i + this.capacity) % this.capacity
      if (now - this.t[k] > windowMs) break
      out.push(this.v[k])
    }
    return out
  }
  stats(now: number, windowMs: number, slowMs: number = SLOW_MS): LagStats {
    const w = this.window(now, windowMs)
    let max = 0
    let over = 0
    for (const x of w) {
      if (x > max) max = x
      if (x > slowMs) over++
    }
    return { samples: w.length, max, p95: percentile(w, 95), over, windowMs }
  }
}

/** Only plain name characters survive in a name that goes into a report; the rest becomes `?`. */
export function safeName(s: string, max = 80): string {
  return s.replace(/[^A-Za-z0-9_./:#\- ()]/g, '?').slice(0, max)
}

const ADDRESS = /T[1-9A-HJ-NP-Za-km-z]{33}/g
const LONG_HEX = /[0-9a-fA-F]{40,}/g
/** Last line of defence for the report text: anything address-like or hash-like is removed. */
export function scrub(text: string): string {
  return text.replace(ADDRESS, ':x').replace(LONG_HEX, ':x')
}

const mb = (b: number): string => (b / 1048576).toFixed(1)
const ms = (n: number): string => (n >= 100 ? n.toFixed(0) : n.toFixed(1))

/** Plain-text report for pasting into a chat. No addresses, txids, amounts, labels or keys by construction. */
export function formatReport(s: DiagnosticsSnapshot): string {
  const L: string[] = []
  L.push('tron-wallet diagnostics')
  L.push(`taken ${new Date(s.takenAt).toISOString()}, uptime ${Math.round(s.uptimeSec)} s`)
  L.push(`app ${safeName(s.env.app)}, electron ${safeName(s.env.electron)}, node ${safeName(s.env.node)}, chrome ${safeName(s.env.chrome)}`)
  L.push(`os ${safeName(s.env.platform)} ${safeName(s.env.release)} ${safeName(s.env.arch)}, ${s.env.cpus} cpus`)
  L.push('')
  L.push(`event loop lag, last ${Math.round(s.lag.windowMs / 1000)} s (${s.lag.samples} samples)`)
  L.push(`  max ${ms(s.lag.max)} ms, p95 ${ms(s.lag.p95)} ms, over ${SLOW_MS} ms: ${s.lag.over}`)
  L.push('')
  L.push('memory (main process)')
  L.push(`  heap used ${mb(s.memory.heapUsed)} MB / ${mb(s.memory.heapTotal)} MB, rss ${mb(s.memory.rss)} MB, arrayBuffers ${mb(s.memory.arrayBuffers)} MB`)
  L.push('')
  if (s.engine) {
    const e = s.engine
    L.push(`history engine process: ${safeName(e.state, 20)}, restarts ${e.restarts}${e.uptimeSec !== undefined ? `, uptime ${Math.round(e.uptimeSec)} s` : ''}`)
    if (e.lag) L.push(`  lag max ${ms(e.lag.max)} ms, p95 ${ms(e.lag.p95)} ms, over ${SLOW_MS} ms: ${e.lag.over} (${e.lag.samples} samples)`)
    if (e.memory) L.push(`  heap used ${mb(e.memory.heapUsed)} MB / ${mb(e.memory.heapTotal)} MB, rss ${mb(e.memory.rss)} MB, arrayBuffers ${mb(e.memory.arrayBuffers)} MB`)
    L.push('')
  }
  L.push('ipc channels (slowest max first)')
  if (!s.ipc.length) L.push('  none')
  for (const c of s.ipc) L.push(`  ${safeName(c.channel)}: n ${c.count}, max ${ms(c.max)} ms, p95 ${ms(c.p95)} ms, total ${ms(c.total)} ms`)
  L.push('')
  L.push(`slow ipc calls (over ${SLOW_MS} ms, newest first)`)
  if (!s.slow.length) L.push('  none')
  for (const c of s.slow) L.push(`  ${new Date(c.at).toISOString().slice(11, 19)} ${safeName(c.channel)} ${ms(c.ms)} ms`)
  L.push('')
  L.push('provider requests (host endpoint: count, saved by cache)')
  if (!s.requests.length) L.push('  none')
  for (const r of s.requests) L.push(`  ${safeName(r.name)}: ${r.count}${r.saved ? `, saved ${r.saved}` : ''}`)
  L.push('')
  L.push('history index (loaded accounts)')
  if (!s.index.length) L.push('  none')
  for (const i of s.index) L.push(`  ${safeName(i.account, 12)}: ${i.rows} rows, ${mb(i.bytes)} MB`)
  return scrub(L.join('\n')) + '\n'
}
