/**
 * Diagnostics collector (W48, docs/decisions/0045-diagnostics.md). Always on, in memory, bounded; nothing is written
 * or sent anywhere. Event-loop lag sampler, IPC timing (channel name + duration only, never arguments), snapshot for
 * the settings panel. The pure parts (ring buffer, percentile, report) live in src/shared/diagnostics.ts.
 */
import { performance } from 'node:perf_hooks'
import {
  LAG_WINDOW_MS,
  SLOW_MS,
  SampleRing,
  percentile,
  safeName,
  scrub,
  type DiagnosticsSnapshot,
  type EngineInfo,
  type IndexInfo,
  type IpcStat,
  type LagStats,
  type SlowCall
} from '../shared/diagnostics'
import { requestSnapshot, resetRequestStats } from './requestStats'

const SAMPLE_MS = 100
/** 60 s of samples at the nominal rate, with headroom for a timer that fires early after a stall */
const lag = new SampleRing((LAG_WINDOW_MS / SAMPLE_MS) * 2)
let timer: ReturnType<typeof setInterval> | undefined

/** Start the event-loop lag sampler (idempotent). The timer does not keep the process alive. */
export function startSampler(): void {
  if (timer) return
  let expected = performance.now() + SAMPLE_MS
  timer = setInterval(() => {
    const now = performance.now()
    lag.push(Date.now(), Math.max(0, now - expected))
    expected = now + SAMPLE_MS
  }, SAMPLE_MS)
  timer.unref()
}

/** Lag statistics of this process over the last 60 s (also used inside the history engine process). */
export const lagStats = (now: number = Date.now()): LagStats => lag.stats(now, LAG_WINDOW_MS)

export function stopSampler(): void {
  if (timer) clearInterval(timer)
  timer = undefined
}

// ---------- IPC timing ----------

const RECENT = 100
const MAX_CHANNELS = 400
const MAX_SLOW = 20
interface ChannelStat {
  count: number
  max: number
  total: number
  recent: number[]
  at: number
}
const channels = new Map<string, ChannelStat>()
const slow: SlowCall[] = []

/** Record one finished IPC call. Only the channel name and the duration are kept. */
export function recordIpc(channel: string, ms: number, now: number = Date.now()): void {
  const name = safeName(scrub(channel), 40)
  let c = channels.get(name)
  if (!c) {
    if (channels.size >= MAX_CHANNELS) return
    c = { count: 0, max: 0, total: 0, recent: [], at: 0 }
    channels.set(name, c)
  }
  c.count++
  c.total += ms
  if (ms > c.max) c.max = ms
  c.recent[c.at] = ms
  c.at = (c.at + 1) % RECENT
  if (ms > SLOW_MS) {
    slow.unshift({ channel: name, ms, at: now })
    if (slow.length > MAX_SLOW) slow.length = MAX_SLOW
  }
}

/** Wrap an IPC handler body so its whole duration (including awaited work) is recorded. */
export async function timed<T>(channel: string, fn: () => Promise<T> | T): Promise<T> {
  const t0 = performance.now()
  try {
    return await fn()
  } finally {
    recordIpc(channel, performance.now() - t0)
  }
}

export function resetDiagnostics(): void {
  lag.clear()
  channels.clear()
  slow.length = 0
  resetRequestStats()
}

// ---------- snapshot ----------

export interface SnapshotInput {
  env: DiagnosticsSnapshot['env']
  index: Omit<IndexInfo, 'account'>[]
  uptimeSec: number
  engine?: EngineInfo
}

export function snapshot(input: SnapshotInput, now: number = Date.now()): DiagnosticsSnapshot {
  const ipc: IpcStat[] = [...channels.entries()]
    .map(([channel, c]) => ({ channel, count: c.count, max: c.max, p95: percentile(c.recent, 95), total: c.total }))
    .sort((a, b) => b.max - a.max)
  const rs = requestSnapshot()
  const requests = [
    ...Object.entries(rs.counts).map(([name, count]) => ({ name, count, saved: 0 })),
    ...Object.entries(rs.saved).map(([name, saved]) => ({ name: `cache ${name}`, count: 0, saved }))
  ].sort((a, b) => b.count + b.saved - (a.count + a.saved))
  const m = process.memoryUsage()
  return {
    takenAt: now,
    uptimeSec: input.uptimeSec,
    env: input.env,
    lag: lag.stats(now, LAG_WINDOW_MS),
    memory: { heapUsed: m.heapUsed, heapTotal: m.heapTotal, rss: m.rss, arrayBuffers: m.arrayBuffers },
    ipc,
    slow: [...slow],
    requests,
    index: input.index.map((x, i) => ({ account: `#${i + 1}`, rows: x.rows, bytes: x.bytes })),
    engine: input.engine
      ? { state: input.engine.state, restarts: input.engine.restarts, lag: input.engine.lag, memory: input.engine.memory, uptimeSec: input.engine.uptimeSec }
      : undefined
  }
}
