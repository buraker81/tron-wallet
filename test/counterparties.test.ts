// W47 / ADR 0044: counterparties over the columnar history index, checked against a plain object-based reference.
import { describe, expect, it } from 'vitest'
import { HistoryColumns, buildMergedSteps, counterpartiesSteps } from '../src/shared/historyColumns'
import { mergeFeeds } from '../src/shared/historyData'
import { runSync } from '../src/shared/chunked'
import { ZERO_FEES } from '../src/shared/txtypes'
import type { Counterparty, CounterpartySort, HistoryItem } from '../src/shared/types'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 9, 12)
const ME = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const A = 'TAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1'
const B = 'TBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2'
const C = 'TCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC3'
const USDT = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
const MBB = 'TDxz9RnLbKvZL1JwFDKgFEfbRFydMzNTBf'

let seq = 0
const txid = () => (++seq).toString(16).padStart(64, '0')

function item(o: Partial<HistoryItem>): HistoryItem {
  return {
    txid: txid(),
    time: NOW - DAY,
    type: 'Transfer',
    kind: 'transfer',
    direction: 'out',
    sign: -1,
    result: 'SUCCESS',
    paidByMe: true,
    feeTrx: 0,
    fees: { ...ZERO_FEES },
    energy: 0,
    bandwidth: 0,
    ...o
  }
}
const trx = (cp: string, value: number, dir: 'in' | 'out', o: Partial<HistoryItem> = {}) =>
  item({ counterparty: cp, value, unit: 'trx', amount: `${value} trx`, direction: dir, sign: dir === 'in' ? 1 : -1, paidByMe: dir === 'out', ...o })
const token = (cp: string, contract: string, unit: string, value: number, dir: 'in' | 'out', o: Partial<HistoryItem> = {}) =>
  item({
    kind: 'trc20',
    type: `${unit} transfer`,
    counterparty: cp,
    value,
    unit,
    amount: `${value} ${unit}`,
    tokenContract: contract,
    isUsdt: contract === USDT,
    direction: dir,
    sign: dir === 'in' ? 1 : -1,
    paidByMe: dir === 'out',
    ...o
  })

function load(all: HistoryItem[], tokens: HistoryItem[] = []) {
  const cols = new HistoryColumns()
  all.forEach((x) => cols.set('all', x.txid, x))
  tokens.forEach((x, i) => cols.set('trc20', `${x.txid}:${i}`, x))
  const view = runSync(buildMergedSteps(cols, 64))
  return { cols, view, merged: mergeFeeds(all, tokens) }
}
const run = (m: ReturnType<typeof load>, by: CounterpartySort = 'count', days = 0, limit = 25) =>
  runSync(counterpartiesSteps(m.cols, m.view, { from: days ? NOW - days * DAY : 0, self: ME, by, limit }, 16))

/** the same aggregation over merged items */
function reference(merged: HistoryItem[], from: number): Map<string, Counterparty> {
  const out = new Map<string, Counterparty>()
  for (const x of merged) {
    if (x.time < from || !x.counterparty || x.counterparty === ME || (x.direction !== 'in' && x.direction !== 'out')) continue
    let r = out.get(x.counterparty)
    if (!r) out.set(x.counterparty, (r = { address: x.counterparty, count: 0, countIn: 0, countOut: 0, flows: [], feeTrx: 0, first: x.time, last: x.time }))
    r.count++
    if (x.direction === 'in') r.countIn++
    else r.countOut++
    r.first = Math.min(r.first, x.time)
    r.last = Math.max(r.last, x.time)
    if (x.paidByMe) r.feeTrx += x.feeTrx
    if (x.result === 'SUCCESS' && x.value && x.sign) {
      const key = x.type === 'Transfer' ? 'trx' : x.isUsdt ? 'usdt' : x.tokenContract
      if (key) {
        let f = r.flows.find((y) => y.token === key)
        if (!f) r.flows.push((f = { token: key, unit: x.unit ?? '', in: 0, out: 0 }))
        if (x.sign > 0) f.in += x.value
        else f.out += x.value
      }
    }
  }
  return out
}

describe('counterpartiesSteps', () => {
  it('aggregates counts, volume per token, fees and first / last', () => {
    const m = load(
      [
        trx(A, 10, 'out', { time: NOW - 5 * DAY, feeTrx: 0.5 }),
        trx(A, 4, 'in', { time: NOW - 2 * DAY }),
        trx(B, 1, 'out', { time: NOW - 1 * DAY, feeTrx: 0.25 }),
        trx(ME, 99, 'out'),
        item({ type: 'Freeze', kind: 'stake', direction: 'out', sign: 0 })
      ],
      [token(C, USDT, 'usdt', 25, 'in', { time: NOW - 3 * DAY }), token(A, MBB, 'mbb', 7.5, 'out', { time: NOW - 4 * DAY }), token(A, USDT, 'usdt', 3, 'out', { time: NOW - 4 * DAY })]
    )
    const { rows, distinct } = run(m)
    expect(distinct).toBe(3)
    const a = rows.find((r) => r.address === A)!
    expect(a).toMatchObject({ count: 4, countIn: 1, countOut: 3, feeTrx: 0.5, first: NOW - 5 * DAY, last: NOW - 2 * DAY })
    expect(a.flows).toEqual([
      { token: 'trx', unit: 'trx', in: 4, out: 10 },
      { token: 'usdt', unit: 'usdt', in: 0, out: 3 },
      { token: MBB, unit: 'mbb', in: 0, out: 7.5 }
    ])
    expect(rows[0].address).toBe(A)
    expect(rows.find((r) => r.address === C)!.flows).toEqual([{ token: 'usdt', unit: 'usdt', in: 25, out: 0 }])
    expect(rows.some((r) => r.address === ME)).toBe(false)
  })

  it('a contract call with an overlaid token transfer counts once, to the real recipient, with the call fee', () => {
    const call = item({ kind: 'contract-call', type: 'TriggerSmart', counterparty: USDT, value: undefined, feeTrx: 13, direction: 'out', sign: 0 })
    const t = token(B, USDT, 'usdt', 40, 'out', { txid: call.txid, time: call.time })
    const { rows } = run(load([call], [t]))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ address: B, count: 1, feeTrx: 13, flows: [{ token: 'usdt', unit: 'usdt', in: 0, out: 40 }] })
  })

  it('failed txs count but carry no volume; range cuts old rows', () => {
    const m = load([trx(A, 5, 'out', { result: 'REVERT' }), trx(A, 6, 'out', { time: NOW - 100 * DAY }), trx(B, 1, 'in', { time: NOW - 40 * DAY })])
    expect(run(m, 'count', 0).rows.find((r) => r.address === A)).toMatchObject({ count: 2, flows: [{ token: 'trx', in: 0, out: 6 }] })
    const r30 = run(m, 'count', 30)
    expect(r30.distinct).toBe(1)
    expect(r30.rows[0]).toMatchObject({ address: A, count: 1, flows: [] })
    expect(run(m, 'count', 90).distinct).toBe(2)
  })

  it('sorts by count, trx volume or usdt volume; limit keeps the best', () => {
    const m = load(
      [trx(A, 1, 'out'), trx(A, 1, 'out'), trx(A, 1, 'out'), trx(B, 50, 'in'), trx(C, 20, 'out')],
      [token(C, USDT, 'usdt', 9, 'in'), token(B, USDT, 'usdt', 1, 'in')]
    )
    expect(run(m, 'count').rows.map((r) => r.address)[0]).toBe(A)
    expect(run(m, 'trx').rows.map((r) => r.address)).toEqual([B, C, A])
    expect(run(m, 'usdt').rows.map((r) => r.address).slice(0, 2)).toEqual([C, B])
    expect(run(m, 'trx', 0, 2).rows.map((r) => r.address)).toEqual([B, C])
    expect(run(m, 'trx', 0, 2).distinct).toBe(3)
  })

  it('empty history', () => {
    expect(run(load([]))).toEqual({ rows: [], distinct: 0 })
  })

  it('matches the object reference on random histories', () => {
    let s = 12345
    const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296)
    const cps = [A, B, C, ME, 'TDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD4', 'TEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE5']
    const all: HistoryItem[] = []
    const tokens: HistoryItem[] = []
    for (let i = 0; i < 400; i++) {
      const cp = cps[Math.floor(rnd() * cps.length)]
      const dir = rnd() < 0.5 ? 'in' : 'out'
      const time = NOW - Math.floor(rnd() * 200 * DAY)
      const fee = rnd() < 0.5 ? Math.round(rnd() * 20) / 4 : 0
      const result = rnd() < 0.9 ? 'SUCCESS' : 'REVERT'
      const r = rnd()
      if (r < 0.5) all.push(trx(cp, Math.ceil(rnd() * 100) / 4, dir, { time, feeTrx: fee, result }))
      else if (r < 0.7) all.push(item({ kind: 'stake', type: 'Freeze', counterparty: rnd() < 0.5 ? cp : undefined, time }))
      else if (r < 0.85) tokens.push(token(cp, USDT, 'usdt', Math.ceil(rnd() * 40), dir, { time, feeTrx: fee, result }))
      else {
        const call = item({ kind: 'contract-call', type: 'TriggerSmart', counterparty: USDT, feeTrx: fee, time, direction: 'out', sign: 0 })
        all.push(call)
        tokens.push(token(cp, rnd() < 0.5 ? MBB : USDT, 'mbb', Math.ceil(rnd() * 9), 'out', { txid: call.txid, time }))
      }
    }
    const m = load(all, tokens)
    for (const days of [0, 30, 120]) {
      const want = reference(m.merged, days ? NOW - days * DAY : 0)
      const { rows, distinct } = run(m, 'count', days, 100)
      expect(distinct).toBe(want.size)
      expect(rows).toHaveLength(want.size)
      for (const got of rows) {
        const w = want.get(got.address)!
        expect(got.count).toBe(w.count)
        expect(got.countIn).toBe(w.countIn)
        expect(got.first).toBe(w.first)
        expect(got.last).toBe(w.last)
        expect(got.feeTrx).toBeCloseTo(w.feeTrx, 9)
        const flows = (x: Counterparty) => Object.fromEntries(x.flows.map((f) => [f.token, [f.in, f.out]]))
        expect(flows(got)).toEqual(flows(w))
      }
      expect(rows.map((r) => r.count)).toEqual([...rows.map((r) => r.count)].sort((a, b) => b - a))
    }
  })
})
