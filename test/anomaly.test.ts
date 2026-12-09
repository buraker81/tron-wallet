import { describe, expect, it } from 'vitest'
import { DEFAULT_ANOMALY_PARAMS, detectAnomalies, detectAnomaliesSteps, isLookalike, severityCounts } from '../src/shared/anomaly'
import { runSync } from '../src/shared/chunked'
import { totals } from '../src/shared/historyData'
import { ZERO_FEES } from '../src/shared/txtypes'
import type { HistoryItem } from '../src/shared/types'

const T0 = Date.UTC(2026, 5, 1, 12)
const ME = 'TMeMeMeMeMeMeMeMeMeMeMeMeMeMeMeMeMe'
const FRIEND = 'TFriendAAAAAAAAAAAAAAAAAAAAAAAAXyZ9'
const FAKE = 'TFriBBBBBBBBBBBBBBBBBBBBBBBBBBBXyZ9'
const OTHER = 'TOtherCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'

let n = 0
function item(p: Partial<HistoryItem>): HistoryItem {
  return {
    txid: `tx${n++}`,
    time: T0,
    type: 'Transfer',
    kind: 'transfer',
    direction: 'out',
    sign: 0,
    result: 'SUCCESS',
    paidByMe: false,
    feeTrx: 0,
    fees: { ...ZERO_FEES },
    energy: 0,
    bandwidth: 0,
    ...p
  }
}
const send = (to: string, value: number, time: number, p: Partial<HistoryItem> = {}) =>
  item({ counterparty: to, value, unit: 'trx', sign: -1, paidByMe: true, direction: 'out', time, ...p })
const receive = (from: string, value: number, time: number, p: Partial<HistoryItem> = {}) =>
  item({ counterparty: from, value, unit: 'trx', sign: 1, direction: 'in', time, ...p })

const ctx = { own: [ME], listed: [{ contract: 'TUsdtReal', symbol: 'USDT' }] }
const rules = (xs: HistoryItem[], p = DEFAULT_ANOMALY_PARAMS) => detectAnomalies(xs, ctx, p).map((a) => a.rule)

describe('isLookalike', () => {
  it('matches same start (after T) and end', () => {
    expect(isLookalike(FAKE, FRIEND, 3, 4)).toBe(true)
    expect(isLookalike(FRIEND, FRIEND, 3, 4)).toBe(false)
    expect(isLookalike(OTHER, FRIEND, 3, 4)).toBe(false)
  })
})

describe('detectAnomalies', () => {
  it('flags a lookalike sender and a later send to the lookalike', () => {
    const xs = [send(FRIEND, 10, T0), receive(FAKE, 0.001, T0 + 1000), send(FAKE, 10, T0 + 2000)]
    const out = detectAnomalies(xs, ctx)
    const poison = out.filter((a) => a.rule === 'poisoning')
    expect(poison).toHaveLength(2)
    expect(poison[0].message).toContain('you sent to')
    expect(out.some((a) => a.rule === 'dust')).toBe(true)
  })

  it('does not flag the real address', () => {
    expect(rules([send(FRIEND, 10, T0), receive(FRIEND, 5, T0 + 1)])).not.toContain('poisoning')
  })

  it('flags zero-value third-party token transfers and fake tokens', () => {
    const z = item({ kind: 'trc20', value: 0, unit: 'usdt', tokenContract: 'TUsdtFake', counterparty: OTHER, direction: 'in' })
    const r = rules([z])
    expect(r).toContain('zero-value')
    expect(r).toContain('fake-token')
  })

  it('flags a large outflow against the median', () => {
    const xs = [1, 2, 3, 4, 5].map((i) => send(FRIEND, 10, T0 + i * 3_600_000))
    xs.push(send(OTHER, 1000, T0 + 10 * 3_600_000))
    const a = detectAnomalies(xs, ctx).find((x) => x.rule === 'large-out')
    expect(a?.severity).toBe('high') // new recipient
  })

  it('flags the sweeper pattern', () => {
    const xs = [receive(FRIEND, 100, T0), send(OTHER, 99, T0 + 30_000)]
    expect(rules(xs)).toContain('sweep')
    expect(rules([receive(FRIEND, 100, T0), send(OTHER, 99, T0 + 600_000)])).not.toContain('sweep')
  })

  it('flags one burst per window', () => {
    const xs = Array.from({ length: 10 }, (_, i) => send(FRIEND, 1, T0 + i * 30_000))
    expect(rules(xs).filter((r) => r === 'burst')).toHaveLength(1)
  })

  it('flags permission changes, unlimited approvals and failed txs that burned fees', () => {
    const xs = [
      item({ kind: 'permission', type: 'AccountPermissionUpdate', paidByMe: true }),
      item({ kind: 'contract-call', paidByMe: true, tokenContract: 'TUsdtReal', approval: { spender: OTHER, unlimited: true, amount: '1' } }),
      item({ kind: 'contract-call', paidByMe: true, result: 'OUT_OF_ENERGY', feeTrx: 8 })
    ]
    const out = detectAnomalies(xs, ctx)
    expect(severityCounts(out).high).toBe(2)
    expect(out.map((a) => a.rule)).toContain('failed-fee')
  })
})

describe('incoming fee totals', () => {
  it('counts sender fees once per txid and unknown TRC20 receipts separately', () => {
    const t = totals([
      receive(OTHER, 5, T0, { txid: 'a', feeTrx: 1.1, fees: { ...ZERO_FEES, activation: 1.1 }, createdAccount: true }),
      item({ txid: 'b', kind: 'trc20', direction: 'in', counterparty: OTHER, feeTrx: 13, fees: { ...ZERO_FEES, energy: 13 }, receipt: true }),
      item({ txid: 'b', kind: 'trc20', direction: 'in', counterparty: OTHER, feeTrx: 13, fees: { ...ZERO_FEES, energy: 13 }, receipt: true }),
      item({ txid: 'c', kind: 'trc20', direction: 'in', counterparty: OTHER })
    ])
    expect(t.incoming.txs).toBe(2)
    expect(t.incoming.fee).toBeCloseTo(14.1)
    expect(t.incoming.fees.energy).toBe(13)
    expect(t.incoming.activations).toBe(1)
    expect(t.incoming.unknown).toBe(1)
    expect(t.fee).toBe(0) // none paid by this address
  })
})

describe('blacklisted-sender', () => {
  const usdtIn = (from: string, p: Partial<HistoryItem> = {}) =>
    item({ kind: 'trc20', counterparty: from, value: 50, unit: 'usdt', sign: 1, direction: 'in', isUsdt: true, ...p })
  const withBl = (xs: HistoryItem[], bl: string[]) => detectAnomalies(xs, { ...ctx, blacklisted: bl }).map((a) => a.rule)

  it('flags incoming USDT from a blacklisted sender only', () => {
    expect(withBl([usdtIn(OTHER)], [OTHER])).toContain('blacklisted-sender')
    expect(withBl([usdtIn(OTHER)], [FRIEND])).not.toContain('blacklisted-sender')
    expect(withBl([usdtIn(OTHER)], [])).not.toContain('blacklisted-sender')
  })
  it('ignores outgoing transfers and non-USDT tokens', () => {
    expect(withBl([usdtIn(OTHER, { sign: -1, direction: 'out', paidByMe: true })], [OTHER])).not.toContain('blacklisted-sender')
    expect(withBl([usdtIn(OTHER, { isUsdt: false, unit: 'fake' })], [OTHER])).not.toContain('blacklisted-sender')
  })
  it('is high severity', () => {
    expect(detectAnomalies([usdtIn(OTHER)], { ...ctx, blacklisted: [OTHER] }).find((a) => a.rule === 'blacklisted-sender')?.severity).toBe('high')
  })
})

describe('detectAnomaliesSteps / lookalike index', () => {
  const rnd = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 4294967296
  }
  const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz123456789'
  const addr = (r: () => number, head = '', tail = '') => {
    let mid = ''
    for (let i = 0; i < 30 - head.length - tail.length; i++) mid += ALPHA[Math.floor(r() * ALPHA.length)]
    return 'T' + head + mid + tail
  }

  /** account with many recipients and lookalikes of them (same first 3 / last 4), in shuffled time order */
  function account() {
    const r = rnd(42)
    const real = Array.from({ length: 60 }, () => addr(r))
    const fakes = real.slice(0, 40).map((a) => addr(r, a.slice(1, 4), a.slice(-4)))
    const xs: HistoryItem[] = []
    let t = T0
    for (const a of real) xs.push(send(a, 10 + r() * 50, (t += 3_600_000)))
    for (const f of fakes) {
      xs.push(receive(f, 0.001, (t += 60_000)))
      if (r() < 0.5) xs.push(send(f, 5, (t += 60_000)))
    }
    for (let i = 0; i < 80; i++) xs.push(receive(real[i % 60], 3 + r(), (t += 7_200_000)))
    return xs.sort(() => r() - 0.5)
  }

  /** the previous implementation: scan every trusted address for each counterparty */
  function bruteForcePoisoned(xs: HistoryItem[]): Set<string> {
    const first = new Map<string, number>([[ME, -Infinity]])
    for (const x of [...xs].sort((a, b) => a.time - b.time)) {
      if (x.paidByMe && x.sign < 0 && x.value && x.result === 'SUCCESS' && x.counterparty && !first.has(x.counterparty)) first.set(x.counterparty, x.time)
    }
    const trusted = [...first.keys()]
    const out = new Set<string>()
    for (const x of xs) {
      const cp = x.counterparty
      if (!cp || cp === ME) continue
      const mine = first.get(cp) ?? Infinity
      if (trusted.find((t) => t !== cp && (first.get(t) ?? Infinity) < mine && isLookalike(cp, t, 3, 4))) out.add(x.txid)
    }
    return out
  }

  it('flags exactly the txs the full scan flags', () => {
    const xs = account()
    const got = new Set(detectAnomalies(xs, ctx).filter((a) => a.rule === 'poisoning').map((a) => a.txid))
    const want = bruteForcePoisoned(xs)
    expect(want.size).toBeGreaterThan(20)
    expect(got).toEqual(want)
  })

  it('the stepwise run gives the same flags, in the same order', () => {
    const xs = account()
    expect(runSync(detectAnomaliesSteps(xs, ctx))).toEqual(detectAnomalies(xs, ctx))
  })

  it('yields between slices on a long history', () => {
    const xs = Array.from({ length: 12_000 }, (_, i) => send(FRIEND, 1, T0 + i * 1000))
    const g = detectAnomaliesSteps(xs, ctx)
    let yields = 0
    while (!g.next().done) yields++
    expect(yields).toBeGreaterThan(3)
  })
})
