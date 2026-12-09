import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_WAIT_MS, STARVE_EVERY, throttled, withPriority, type Priority } from '../src/main/ratelimit'

let host = 0
const key = () => `prio-host-${++host}`

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
})
afterEach(() => vi.useRealTimers())

/** keyless TronGrid: about 3 requests/s, one at a time */
const KEYLESS = { concurrency: 1, minIntervalMs: 334 }

const start = (k: string, p: Priority, log: string[], name: string, policy = KEYLESS) =>
  withPriority(p, () => throttled(k, policy, async () => void log.push(name)))

describe('queue priority classes', () => {
  it('serves high before normal before low, FIFO inside a class', async () => {
    const k = key()
    const log: string[] = []
    // the first call takes the free slot at once; the rest queue
    const all = [
      start(k, 'low', log, 'first'),
      start(k, 'low', log, 'low1'),
      start(k, 'normal', log, 'normal1'),
      start(k, 'low', log, 'low2'),
      start(k, 'high', log, 'high1'),
      start(k, 'normal', log, 'normal2'),
      start(k, 'high', log, 'high2')
    ]
    await vi.runAllTimersAsync()
    await Promise.all(all)
    expect(log).toEqual(['first', 'high1', 'high2', 'normal1', 'normal2', 'low1', 'low2'])
  })

  it('defaults to normal without withPriority', async () => {
    const k = key()
    const log: string[] = []
    const all = [
      start(k, 'low', log, 'first'),
      start(k, 'low', log, 'low'),
      throttled(k, KEYLESS, async () => void log.push('plain'))
    ]
    await vi.runAllTimersAsync()
    await Promise.all(all)
    expect(log).toEqual(['first', 'plain', 'low'])
  })

  it('a retry after a 429 keeps its class', async () => {
    const k = key()
    const log: string[] = []
    let failed = false
    const hi = withPriority('high', () =>
      throttled(k, KEYLESS, async () => {
        if (!failed) {
          failed = true
          throw Object.assign(new Error('HTTP 429'), { response: { status: 429, data: { Error: 'suspended for 1 s' } } })
        }
        log.push('high-retry')
      })
    )
    const lo = start(k, 'low', log, 'low')
    await vi.runAllTimersAsync()
    await Promise.all([hi, lo])
    expect(log).toEqual(['high-retry', 'low'])
  })
})

describe('starvation guard', () => {
  it('low progresses while high keeps arriving (every STARVE_EVERY grants)', async () => {
    const k = key()
    const log: string[] = []
    const all: Promise<unknown>[] = [start(k, 'high', log, 'h0')]
    all.push(start(k, 'low', log, 'LOW'))
    for (let i = 1; i < 30; i++) all.push(start(k, 'high', log, `h${i}`))
    await vi.runAllTimersAsync()
    await Promise.all(all)
    const at = log.indexOf('LOW')
    expect(at).toBeGreaterThan(0)
    expect(at).toBeLessThanOrEqual(STARVE_EVERY + 1)
  })

  it('a request that waited longer than MAX_WAIT_MS is served next whatever its class', async () => {
    const k = key()
    const log: string[] = []
    const slow = { concurrency: 1, minIntervalMs: 3000 }
    const all: Promise<unknown>[] = [start(k, 'high', log, 'h0', slow)]
    all.push(start(k, 'low', log, 'LOW', slow))
    for (let i = 1; i < 20; i++) all.push(start(k, 'high', log, `h${i}`, slow))
    await vi.runAllTimersAsync()
    await Promise.all(all)
    // spacing 3 s: LOW is older than 8 s from the 4th grant on, so it cannot come after position ~5
    expect(log.indexOf('LOW')).toBeLessThanOrEqual(Math.ceil(MAX_WAIT_MS / 3000) + 2)
  })
})

describe('perceived speed: 20 accounts, keyless mainnet (3 req/s)', () => {
  const ACCOUNTS = 20
  const REQ_PER_ACCOUNT = 3 // getaccount, getaccountresource, USDT balanceOf
  const SELECTED = 14

  /** time (ms since start) at which the selected account and every account have all their requests answered */
  async function simulate(prioritized: boolean): Promise<{ selected: number; all: number }> {
    const k = key()
    const t0 = Date.now()
    const done: number[] = []
    const jobs: Promise<unknown>[] = []
    for (let a = 0; a < ACCOUNTS; a++) {
      const p: Priority = prioritized ? (a === SELECTED ? 'high' : 'low') : 'normal'
      const mine = Array.from({ length: REQ_PER_ACCOUNT }, () => withPriority(p, () => throttled(k, KEYLESS, async () => Date.now() - t0)))
      jobs.push(Promise.all(mine).then((ts) => (done[a] = Math.max(...ts))))
    }
    await vi.runAllTimersAsync()
    await Promise.all(jobs)
    return { selected: done[SELECTED], all: Math.max(...done) }
  }

  it('selected account fresh within ~2 s (was ~15 s in arrival order); total drain time unchanged', async () => {
    const before = await simulate(false)
    const after = await simulate(true)
    // cached values make "every account shows a value" immediate (0 ms); the real refresh of all still takes `all`
    console.log(
      `[perceived] selected fresh: before ${(before.selected / 1000).toFixed(1)} s, after ${(after.selected / 1000).toFixed(1)} s; ` +
        `all refreshed: before ${(before.all / 1000).toFixed(1)} s, after ${(after.all / 1000).toFixed(1)} s; ` +
        `every account shows a value: before ${(before.all / 1000).toFixed(1)} s (no cache), after 0 s (cache)`
    )
    expect(before.selected).toBeGreaterThan(10_000)
    expect(after.selected).toBeLessThanOrEqual(2000)
    expect(Math.abs(after.all - before.all)).toBeLessThan(1000)
  })
})
