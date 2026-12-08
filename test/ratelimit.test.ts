import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RateLimitError, checkedFetch, throttled } from '../src/main/ratelimit'

let host = 0
/** fresh queue per test (queues are module-level, keyed by host) */
const key = () => `host-${++host}`

const rateLimited = (message = 'request rate exceeded, suspended for 2 s') =>
  Object.assign(new Error('HTTP 429'), { response: { status: 429, data: { Error: message } } })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('throttled', () => {
  it('spaces requests by minIntervalMs', async () => {
    const k = key()
    const starts: number[] = []
    const run = () => throttled(k, { concurrency: 10, minIntervalMs: 100 }, async () => starts.push(Date.now()))
    const all = Promise.all([run(), run(), run()])
    await vi.runAllTimersAsync()
    await all
    expect(starts).toEqual([1_000_000, 1_000_100, 1_000_200])
  })

  it('limits concurrency', async () => {
    const k = key()
    let active = 0
    let peak = 0
    const run = () =>
      throttled(k, { concurrency: 2, minIntervalMs: 0 }, async () => {
        peak = Math.max(peak, ++active)
        await new Promise((r) => setTimeout(r, 50))
        active--
      })
    const all = Promise.all([run(), run(), run(), run(), run()])
    await vi.runAllTimersAsync()
    await all
    expect(peak).toBe(2)
  })

  it('pauses the host for the suspension time and retries on 429', async () => {
    const k = key()
    const calls: number[] = []
    const fn = vi.fn(async () => {
      calls.push(Date.now())
      if (calls.length === 1) throw rateLimited()
      return 'ok'
    })
    const p = throttled(k, { concurrency: 1, minIntervalMs: 0 }, fn)
    await vi.runAllTimersAsync()
    await expect(p).resolves.toBe('ok')
    expect(fn).toHaveBeenCalledTimes(2)
    // "suspended for 2 s" → 2000 ms + 300 ms margin + up to 200 ms jitter
    expect(calls[1] - calls[0]).toBeGreaterThanOrEqual(2300)
    expect(calls[1] - calls[0]).toBeLessThan(2600)
  })

  it('a pause holds back other requests to the same host', async () => {
    const k = key()
    const order: string[] = []
    let first = true
    const a = throttled(k, { concurrency: 5, minIntervalMs: 0 }, async () => {
      if (first) {
        first = false
        throw rateLimited()
      }
      order.push(`a@${Date.now()}`)
    })
    await vi.advanceTimersByTimeAsync(0)
    const b = throttled(k, { concurrency: 5, minIntervalMs: 0 }, async () => order.push(`b@${Date.now()}`))
    await vi.advanceTimersByTimeAsync(1000)
    expect(order).toEqual([])
    await vi.runAllTimersAsync()
    await Promise.all([a, b])
    expect(order).toHaveLength(2)
  })

  it('gives up with a RateLimitError after the retries', async () => {
    const k = key()
    const fn = vi.fn(async () => {
      throw Object.assign(new Error('x'), { status: 503 })
    })
    const p = throttled(k, { concurrency: 1, minIntervalMs: 0 }, fn)
    const check = expect(p).rejects.toThrow(RateLimitError)
    await vi.runAllTimersAsync()
    await check
    expect(fn).toHaveBeenCalledTimes(5)
  })

  it('does not retry other errors', async () => {
    const fn = vi.fn(async () => {
      throw Object.assign(new Error('boom'), { response: { status: 500 } })
    })
    await expect(throttled(key(), { concurrency: 1, minIntervalMs: 0 }, fn)).rejects.toThrow('boom')
    expect(fn).toHaveBeenCalledTimes(1)
  })
})

describe('checkedFetch', () => {
  it('turns rate-limit responses into axios-like errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"Error":"suspended for 5 s"}', { status: 429 })))
    await expect(checkedFetch('http://x')).rejects.toMatchObject({
      response: { status: 429, data: { Error: 'suspended for 5 s' } }
    })
  })

  it('passes other responses through', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 404 })))
    expect((await checkedFetch('http://x')).status).toBe(404)
  })

  it('works with throttled end to end', async () => {
    let n = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => (++n === 1 ? new Response('suspended for 1 s', { status: 403 }) : new Response('{}', { status: 200 })))
    )
    const p = throttled(key(), { concurrency: 1, minIntervalMs: 0 }, () => checkedFetch('http://x').then((r) => r.status))
    await vi.runAllTimersAsync()
    await expect(p).resolves.toBe(200)
    expect(n).toBe(2)
  })
})
