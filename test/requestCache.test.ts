import { describe, expect, it, vi } from 'vitest'
import { RequestCache, fresh, isBroadcast, ttlFor } from '../src/main/requestCache'
import { endpointName } from '../src/main/requestStats'

const setup = () => {
  let t = 1_000
  const cache = new RequestCache(() => t)
  const advance = (ms: number) => (t += ms)
  return { cache, advance }
}
const getAccount = (c: RequestCache, fn: () => Promise<any>, payload: unknown = { address: 'A' }) =>
  c.run('node', 'wallet/getaccount', payload, 'post', fn)

describe('RequestCache', () => {
  it('shares one in-flight request', async () => {
    const { cache } = setup()
    const fn = vi.fn(async () => ({ balance: 1 }))
    const [a, b] = await Promise.all([getAccount(cache, fn), getAccount(cache, fn)])
    expect(fn).toHaveBeenCalledTimes(1)
    expect(a).toEqual(b)
  })

  it('serves from cache within the TTL and refetches after it', async () => {
    const { cache, advance } = setup()
    const fn = vi.fn(async () => ({ balance: 1 }))
    await getAccount(cache, fn)
    advance(3_000)
    await getAccount(cache, fn)
    expect(fn).toHaveBeenCalledTimes(1)
    advance(1_500)
    await getAccount(cache, fn)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('keys by payload and by scope', async () => {
    const { cache } = setup()
    const fn = vi.fn(async () => ({}))
    await getAccount(cache, fn, { address: 'A' })
    await getAccount(cache, fn, { address: 'B' })
    await cache.run('other', 'wallet/getaccount', { address: 'A' }, 'post', fn)
    expect(fn).toHaveBeenCalledTimes(3)
  })

  it('never caches errors', async () => {
    const { cache } = setup()
    const fn = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ ok: 1 })
    await expect(getAccount(cache, fn)).rejects.toThrow('boom')
    expect(await getAccount(cache, fn)).toEqual({ ok: 1 })
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('hands every caller its own copy', async () => {
    const { cache } = setup()
    const fn = async () => ({ list: [1, 2] })
    const a: any = await getAccount(cache, fn)
    a.list.push(3)
    expect(await getAccount(cache, fn)).toEqual({ list: [1, 2] })
  })

  it('never caches builders, signing or broadcast paths', async () => {
    const { cache } = setup()
    const fn = vi.fn(async () => ({}))
    for (const p of ['wallet/createtransaction', 'wallet/triggersmartcontract', 'wallet/getnowblock', 'wallet/getsignweight', 'wallet/broadcasttransaction', 'wallet/gettransactionbyid']) {
      expect(ttlFor(p)).toBeUndefined()
      await cache.run('n', p, { x: 1 }, 'post', fn)
      await cache.run('n', p, { x: 1 }, 'post', fn)
    }
    expect(fn).toHaveBeenCalledTimes(12)
    expect(cache.size).toBe(0)
  })

  it('a broadcast drops account reads but keeps the slow ones', async () => {
    const { cache } = setup()
    const fn = vi.fn(async () => ({}))
    await getAccount(cache, fn)
    await cache.run('node', 'wallet/getchainparameters', {}, 'post', fn)
    expect(isBroadcast('wallet/broadcasttransaction')).toBe(true)
    await cache.run('node', 'wallet/broadcasttransaction', { a: 1 }, 'post', async () => ({}))
    await getAccount(cache, fn)
    await cache.run('node', 'wallet/getchainparameters', {}, 'post', fn)
    expect(fn).toHaveBeenCalledTimes(3) // account twice, chain parameters once
  })

  it('a read already in flight when state changes is not shared afterwards', async () => {
    const { cache } = setup()
    let release!: () => void
    const slow = vi.fn(() => new Promise<any>((r) => (release = () => r({ balance: 1 }))))
    const first = getAccount(cache, slow)
    cache.flushShort()
    const fn = vi.fn(async () => ({ balance: 2 }))
    expect(await getAccount(cache, fn)).toEqual({ balance: 2 })
    release()
    await first
    expect(await getAccount(cache, vi.fn())).toEqual({ balance: 2 })
  })

  it('fresh() skips the cached value but refreshes it', async () => {
    const { cache } = setup()
    await getAccount(cache, async () => ({ balance: 1 }))
    const f = await fresh(() => getAccount(cache, async () => ({ balance: 2 })))
    expect(f).toEqual({ balance: 2 })
    expect(await getAccount(cache, vi.fn())).toEqual({ balance: 2 })
  })
})

describe('endpointName', () => {
  it('drops addresses, hashes, ids and keys', () => {
    expect(endpointName('v1/accounts/TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy/transactions?limit=200')).toBe('v1/accounts/:x/transactions')
    expect(endpointName('/wallet/getaccount')).toBe('wallet/getaccount')
    expect(endpointName('/walletsolidity/getdelegatedresourceaccountindexv2')).toBe('walletsolidity/getdelegatedresourceaccountindexv2')
    expect(endpointName('/' + 'ab'.repeat(32) + '/wallet/getnowblock')).toBe(':x/wallet/getnowblock')
  })
})

describe('RequestCache and queue priority (ADR 0048)', () => {
  it('a high caller does not wait on a low request that is already in flight', async () => {
    const { withPriority } = await import('../src/main/ratelimit')
    const { cache } = setup()
    const fn = vi.fn(async () => ({ balance: 1 }))
    const low = withPriority('low', () => getAccount(cache, fn))
    const high = withPriority('high', () => getAccount(cache, fn))
    await Promise.all([low, high])
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('same or lower class still shares', async () => {
    const { withPriority } = await import('../src/main/ratelimit')
    const { cache } = setup()
    const fn = vi.fn(async () => ({ balance: 1 }))
    await Promise.all([
      withPriority('high', () => getAccount(cache, fn)),
      withPriority('high', () => getAccount(cache, fn)),
      withPriority('low', () => getAccount(cache, fn))
    ])
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
