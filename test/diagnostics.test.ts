import { beforeEach, describe, expect, it } from 'vitest'
import { SampleRing, formatReport, percentile, safeName, scrub } from '../src/shared/diagnostics'
import { recordIpc, resetDiagnostics, snapshot } from '../src/main/diagnostics'
import { MAX_NAMES, OTHER, recordRequest, recordSaved, requestSnapshot } from '../src/main/requestStats'

const ADDR_A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const ADDR_B = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
const TXID = 'a'.repeat(64)
const env = { app: '1.0.0', electron: '30.0.0', node: '20.0.0', chrome: '120.0.0', platform: 'win32', release: '10.0.19045', arch: 'x64', cpus: 8 }

describe('percentile / ring buffer', () => {
  it('nearest-rank percentile', () => {
    expect(percentile([], 95)).toBe(0)
    expect(percentile([5], 95)).toBe(5)
    const v = Array.from({ length: 100 }, (_, i) => i + 1)
    expect(percentile(v, 95)).toBe(95)
    expect(percentile(v, 50)).toBe(50)
    expect(percentile([3, 1, 2], 100)).toBe(3)
  })

  it('keeps only the samples of the window and computes max / p95 / over', () => {
    const r = new SampleRing(1000)
    for (let i = 0; i < 100; i++) r.push(1000 + i * 100, i === 50 ? 250 : 1) // 10 s of 100 ms samples, one 250 ms spike
    const s = r.stats(1000 + 99 * 100, 60_000)
    expect(s).toMatchObject({ samples: 100, max: 250, over: 1, p95: 1 })
    // a 3 s window sees the 30 newest samples (inclusive edge), which do not include the spike at i = 50
    const w = r.stats(1000 + 99 * 100, 3000)
    expect(w.samples).toBe(31)
    expect(w.max).toBe(1)
    expect(w.over).toBe(0)
  })

  it('overwrites the oldest samples when full and clears', () => {
    const r = new SampleRing(10)
    for (let i = 0; i < 25; i++) r.push(i, i)
    const w = r.window(24, 1000)
    expect(w).toHaveLength(10)
    expect(w[0]).toBe(24)
    expect(w[9]).toBe(15)
    r.clear()
    expect(r.stats(30, 1000).samples).toBe(0)
  })
})

describe('sanitising', () => {
  it('safeName keeps plain name characters only', () => {
    expect(safeName('wallet/getaccount')).toBe('wallet/getaccount')
    expect(safeName('a b\nc<script>')).toBe('a b?c?script?')
    expect(safeName('x'.repeat(200))).toHaveLength(80)
  })
  it('scrub removes addresses and long hex ids', () => {
    expect(scrub(`to ${ADDR_A} and ${TXID}`)).toBe('to :x and :x')
  })
  it('request names never carry addresses, ids or query strings', () => {
    resetDiagnostics()
    recordRequest('api.trongrid.io', `/v1/accounts/${ADDR_A}/transactions?limit=200&fingerprint=abc`)
    recordRequest('api.trongrid.io', `/v1/transactions/${TXID}`)
    recordRequest('api.trongrid.io', '/wallet/getaccount')
    const names = Object.keys(requestSnapshot().counts)
    expect(names.sort()).toEqual(['api.trongrid.io v1/accounts/:x/transactions', 'api.trongrid.io v1/transactions/:x', 'api.trongrid.io wallet/getaccount'])
  })
  it('request counters are bounded', () => {
    resetDiagnostics()
    for (let i = 0; i < MAX_NAMES + 50; i++) recordRequest('api.trongrid.io', `/x${i}`)
    recordRequest('api.trongrid.io', '/x0')
    const c = requestSnapshot().counts
    expect(Object.keys(c).length).toBe(MAX_NAMES + 1)
    expect(c[OTHER]).toBe(50)
    expect(c['api.trongrid.io x0']).toBe(2)
  })
})

describe('ipc timing and snapshot', () => {
  beforeEach(() => resetDiagnostics())

  it('aggregates per channel and keeps the slow calls', () => {
    for (const ms of [5, 10, 300]) recordIpc('historyQuery', ms, 1000)
    recordIpc('balances', 20, 2000)
    const s = snapshot({ env, index: [], uptimeSec: 5 }, 3000)
    expect(s.ipc.map((c) => c.channel)).toEqual(['historyQuery', 'balances'])
    expect(s.ipc[0]).toMatchObject({ count: 3, max: 300, total: 315 })
    expect(s.slow).toEqual([{ channel: 'historyQuery', ms: 300, at: 1000 }])
  })

  it('bounds the slow list and renames odd channel names', () => {
    for (let i = 0; i < 50; i++) recordIpc('c', 150 + i, i)
    recordIpc('bad name\n' + ADDR_A, 1)
    const s = snapshot({ env, index: [], uptimeSec: 1 })
    expect(s.slow).toHaveLength(20)
    expect(s.slow[0].ms).toBe(199)
    for (const c of s.ipc) expect(c.channel.length).toBeLessThanOrEqual(40)
  })

  it('labels history indexes as #n and reset clears everything', () => {
    recordIpc('x', 1)
    recordRequest('h', '/p')
    const s = snapshot({ env, index: [{ rows: 10, bytes: 100 }, { rows: 20, bytes: 200 }], uptimeSec: 1 })
    expect(s.index.map((i) => i.account)).toEqual(['#1', '#2'])
    resetDiagnostics()
    const z = snapshot({ env, index: [], uptimeSec: 1 })
    expect(z.ipc).toEqual([])
    expect(z.requests).toEqual([])
    expect(z.lag.samples).toBe(0)
  })
})

describe('report', () => {
  it('a populated state contains none of the test addresses, txids or amounts', () => {
    resetDiagnostics()
    recordRequest('api.trongrid.io', `/v1/accounts/${ADDR_A}/transactions/trc20?only_confirmed=true`)
    recordRequest('api.trongrid.io', `/wallet/gettransactionbyid/${TXID}`)
    recordRequest('api.trongrid.io', `/wallet/getaccount?address=${ADDR_B}`)
    recordSaved(`/v1/accounts/${ADDR_B}`)
    recordIpc('historyQuery', 250)
    recordIpc(`sendTrx ${ADDR_A}`, 120) // a channel name never holds an address; even a hostile one is scrubbed
    const text = formatReport(snapshot({ env, index: [{ rows: 100000, bytes: 9e6 }], uptimeSec: 100 }))
    for (const secret of [ADDR_A, ADDR_B, TXID]) expect(text).not.toContain(secret)
    expect(text).not.toMatch(/T[1-9A-HJ-NP-Za-km-z]{33}/)
    expect(text).toContain('historyQuery')
    expect(text).toContain('api.trongrid.io v1/accounts/:x/transactions/trc20')
    expect(text).toContain('#1: 100000 rows')
    expect(text).toContain('win32 10.0.19045 x64, 8 cpus')
    expect(text).toContain('max ')
  })

  it('includes the history engine process (W50, ADR 0047)', () => {
    const engine = {
      state: 'ready',
      restarts: 1,
      lag: { samples: 600, max: 31.5, p95: 4, over: 0, windowMs: 60_000 },
      memory: { heapUsed: 50e6, heapTotal: 80e6, rss: 250e6, arrayBuffers: 22e6 },
      uptimeSec: 40,
      index: [{ rows: 1, bytes: 1 }]
    }
    const s = snapshot({ env, index: [], uptimeSec: 100, engine })
    expect(s.engine).toEqual({ state: 'ready', restarts: 1, lag: engine.lag, memory: engine.memory, uptimeSec: 40 })
    const text = formatReport(s)
    expect(text).toContain('history engine process: ready, restarts 1, uptime 40 s')
    expect(text).toContain('lag max 31.5 ms')
    expect(formatReport(snapshot({ env, index: [], uptimeSec: 1 }))).not.toContain('history engine')
  })
})

import { hostName } from '../src/main/requestStats'
describe('hostName', () => {
  it('keeps well-known public hosts', () => {
    expect(hostName('api.trongrid.io')).toBe('api.trongrid.io')
    expect(hostName('api.shasta.trongrid.io:443')).toBe('api.shasta.trongrid.io')
  })
  it('masks custom hosts and key-like subdomains', () => {
    expect(hostName('my-node.example.net')).toBe('custom-host')
    expect(hostName('3f2b8c1e-aaaa-bbbb-cccc-1234567890ab.example.net')).toBe('custom-host')
    expect(hostName('3f2b8c1eaaaabbbbcccc1234567890ab.trongrid.io')).toBe(':x.trongrid.io')
  })
})
