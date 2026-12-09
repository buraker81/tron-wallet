import { afterEach, describe, expect, it, vi } from 'vitest'
import { OFFLINE_MESSAGE, assertOnline, setOfflineFlag } from '../src/main/offlineGuard'
import { checkedFetch, throttled } from '../src/main/ratelimit'

afterEach(() => setOfflineFlag(false))

describe('offline guard', () => {
  it('lets requests through while online', async () => {
    expect(() => assertOnline()).not.toThrow()
    await expect(throttled('t', { concurrency: 1, minIntervalMs: 0 }, async () => 'ok')).resolves.toBe('ok')
  })

  it('refuses queued requests and fetches while offline, without running them', async () => {
    setOfflineFlag(true)
    const fn = vi.fn(async () => 'x')
    await expect(throttled('t', { concurrency: 1, minIntervalMs: 0 }, fn)).rejects.toThrow(OFFLINE_MESSAGE)
    expect(fn).not.toHaveBeenCalled()
    const f = vi.spyOn(globalThis, 'fetch')
    await expect(checkedFetch('https://example.com')).rejects.toThrow(OFFLINE_MESSAGE)
    expect(f).not.toHaveBeenCalled()
    f.mockRestore()
  })
})
