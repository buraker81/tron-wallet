import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_OPEN,
  addDays,
  amountEquals,
  batchText,
  dueStart,
  lastPaid,
  localYmd,
  matchPayments,
  nextOccurrence,
  occurrences,
  periodsOf,
  recurringReminders,
  validateInput,
  type RecurringInput,
  type RecurringTemplate,
  type SentCandidate
} from '../src/shared/recurring'

const A = 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL'
const B = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const USDT = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime()

const tpl = (over: Partial<RecurringTemplate> = {}): RecurringTemplate => ({
  id: 't1', label: 'rent', network: 'shasta', from: B, to: A, token: 'trx', amount: '25', memo: '',
  schedule: { type: 'monthly', day: 1 }, startDate: '2026-05-25', createdAt: 0, settled: {}, ...over
})

describe('schedules', () => {
  it('monthly day 31 clips to the month end', () => {
    const s = { type: 'monthly', day: 31 } as const
    expect(occurrences(s, '2026-01-01', '2026-01-01', '2026-06-30')).toEqual(['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31', '2026-06-30'])
  })
  it('day 29 / 30 in February: leap and non-leap years', () => {
    expect(occurrences({ type: 'monthly', day: 29 }, '2024-01-01', '2024-02-01', '2024-02-29')).toEqual(['2024-02-29'])
    expect(occurrences({ type: 'monthly', day: 29 }, '2025-01-01', '2025-02-01', '2025-03-01')).toEqual(['2025-02-28'])
    expect(occurrences({ type: 'monthly', day: 30 }, '2028-01-01', '2028-02-01', '2028-02-29')).toEqual(['2028-02-29'])
  })
  it('does not occur before the start date', () => {
    expect(occurrences({ type: 'monthly', day: 5 }, '2026-03-10', '2026-01-01', '2026-04-30')).toEqual(['2026-04-05'])
  })
  it('weekly: every sunday, across a year end', () => {
    expect(occurrences({ type: 'weekly', weekday: 0 }, '2025-12-01', '2025-12-20', '2026-01-10')).toEqual(['2025-12-21', '2025-12-28', '2026-01-04'])
  })
  it('every N days from the anchor, including before the anchor', () => {
    const s = { type: 'every', days: 10, anchor: '2026-03-05' } as const
    expect(occurrences(s, '2026-03-01', '2026-03-01', '2026-04-05')).toEqual(['2026-03-05', '2026-03-15', '2026-03-25', '2026-04-04'])
    expect(occurrences(s, '2026-02-01', '2026-02-20', '2026-03-05')).toEqual(['2026-02-23', '2026-03-05'])
  })
  it('nextOccurrence is strictly after', () => {
    const s = { type: 'monthly', day: 15 } as const
    expect(nextOccurrence(s, '2026-01-01', '2026-02-15')).toBe('2026-03-15')
    expect(nextOccurrence(s, '2026-06-01', '2026-01-01')).toBe('2026-06-15')
    expect(addDays('2024-02-28', 2)).toBe('2024-03-01')
  })
})

describe('DST', () => {
  const old = process.env.TZ
  afterEach(() => {
    if (old === undefined) delete process.env.TZ
    else process.env.TZ = old
  })
  for (const tz of ['America/New_York', 'Europe/Istanbul', 'Australia/Lord_Howe']) {
    it(`weekly occurrences are calendar days in ${tz} and local midnights round-trip`, () => {
      process.env.TZ = tz
      const days = occurrences({ type: 'weekly', weekday: 1 }, '2026-01-01', '2026-03-01', '2026-04-30')
      expect(days).toEqual(['2026-03-02', '2026-03-09', '2026-03-16', '2026-03-23', '2026-03-30', '2026-04-06', '2026-04-13', '2026-04-20', '2026-04-27'])
      for (const d of days) expect(localYmd(dueStart(d))).toBe(d)
      expect(localYmd(dueStart('2026-03-08'))).toBe('2026-03-08')
      expect(localYmd(dueStart('2026-11-01'))).toBe('2026-11-01')
    })
    it(`state follows the local date at 23:30 and 00:30 in ${tz}`, () => {
      process.env.TZ = tz
      const t = tpl({ schedule: { type: 'monthly', day: 9 }, startDate: '2026-03-01' })
      expect(periodsOf(t, new Date(2026, 2, 9, 0, 30).getTime()).status).toBe('due')
      expect(periodsOf(t, new Date(2026, 2, 8, 23, 30).getTime()).status).toBe('soon')
      expect(periodsOf(t, new Date(2026, 2, 10, 0, 30).getTime()).status).toBe('overdue')
    })
  }
})

describe('periods and state', () => {
  const t = tpl()
  it('soon within 3 days, due today, overdue after', () => {
    expect(periodsOf(t, at(2026, 5, 29)).status).toBe('soon')
    expect(periodsOf(t, at(2026, 5, 28)).open.find((p) => p.date === '2026-06-01')).toBeUndefined()
    expect(periodsOf(t, at(2026, 6, 1)).status).toBe('due')
    expect(periodsOf(t, at(2026, 6, 2)).status).toBe('overdue')
  })
  it('settled periods are not open; next due moves on', () => {
    const s = tpl({ settled: { '2026-06-01': { kind: 'paid', at: 1 } } })
    const p = periodsOf(s, at(2026, 6, 2))
    expect(p.status).toBe('none')
    expect(p.nextDue).toBe('2026-07-01')
  })
  it('only the last MAX_OPEN past periods are open, older ones are missed', () => {
    const p = periodsOf(tpl({ startDate: '2026-01-01' }), at(2026, 6, 15))
    expect(p.open.map((x) => x.date)).toEqual(['2026-04-01', '2026-05-01', '2026-06-01'])
    expect(p.open).toHaveLength(MAX_OPEN)
    expect(p.missed).toEqual(['2026-01-01', '2026-02-01', '2026-03-01'])
  })
  it('skipping the oldest open period lets an older missed one surface', () => {
    const p = periodsOf(tpl({ startDate: '2026-01-01', settled: { '2026-04-01': { kind: 'skipped', at: 1 } } }), at(2026, 6, 15))
    expect(p.open.map((x) => x.date)).toEqual(['2026-03-01', '2026-05-01', '2026-06-01'])
    expect(p.missed).toEqual(['2026-01-01', '2026-02-01'])
  })
  it('nothing before the start date', () => {
    const p = periodsOf(tpl({ startDate: '2026-09-01' }), at(2026, 6, 15))
    expect(p.open).toEqual([])
    expect(p.nextDue).toBe('2026-09-01')
  })
  it('lastPaid ignores skipped', () => {
    const s = tpl({ settled: { '2026-04-01': { kind: 'paid', at: 5, txid: 'a' }, '2026-05-01': { kind: 'skipped', at: 6 } } })
    expect(lastPaid(s)).toEqual({ date: '2026-04-01', at: 5, txid: 'a', manual: undefined })
  })
})

describe('paid matching', () => {
  const sent = (over: Partial<SentCandidate> = {}): SentCandidate => ({ txid: 'x1', time: at(2026, 6, 1), counterparty: A, token: 'trx', value: 25, ok: true, ...over })
  const now = at(2026, 6, 2)
  it('matches recipient + token + amount inside the window', () => {
    expect(matchPayments(tpl(), [sent()], now)).toEqual([{ date: '2026-06-01', txid: 'x1', time: at(2026, 6, 1) }])
  })
  it('accepts an early payment up to 3 days before', () => {
    expect(matchPayments(tpl(), [sent({ time: at(2026, 5, 29) })], at(2026, 6, 1))).toHaveLength(1)
    expect(matchPayments(tpl(), [sent({ time: at(2026, 5, 20) })], at(2026, 6, 1))).toHaveLength(0)
  })
  it('rejects other recipient, token, amount, failed or foreign txs', () => {
    expect(matchPayments(tpl(), [sent({ counterparty: B })], now)).toEqual([])
    expect(matchPayments(tpl(), [sent({ token: USDT })], now)).toEqual([])
    expect(matchPayments(tpl(), [sent({ value: 24.999 })], now)).toEqual([])
    expect(matchPayments(tpl(), [sent({ ok: false })], now)).toEqual([])
  })
  it('token templates match the contract only', () => {
    const t = tpl({ token: USDT, amount: '100.5' })
    expect(matchPayments(t, [sent({ token: USDT, value: 100.5 })], now)).toHaveLength(1)
    expect(matchPayments(t, [sent({ token: 'trx', value: 100.5 })], now)).toHaveLength(0)
  })
  it('one tx settles one period, oldest first; used txids are not reused', () => {
    const t = tpl({ schedule: { type: 'every', days: 1, anchor: '2026-06-01' }, startDate: '2026-06-01' })
    const m = matchPayments(t, [sent({ txid: 'a', time: at(2026, 6, 1) }), sent({ txid: 'b', time: at(2026, 6, 2) })], at(2026, 6, 2))
    expect(m.map((x) => [x.date, x.txid])).toEqual([['2026-06-01', 'a'], ['2026-06-02', 'b']])
    const again = matchPayments(tpl({ settled: { '2026-06-01': { kind: 'paid', at: 1, txid: 'x1' } } }), [sent()], now)
    expect(again).toEqual([])
  })
  it('a payment of the previous month does not settle this one', () => {
    expect(matchPayments(tpl(), [sent({ time: at(2026, 5, 10) })], now)).toEqual([])
  })
  it('amount compare tolerates float noise only', () => {
    expect(amountEquals('0.1', 0.1 + 0.2 - 0.2)).toBe(true)
    expect(amountEquals('1000000.123456', 1000000.123456)).toBe(true)
    expect(amountEquals('1', 1.01)).toBe(false)
  })
})

describe('validation', () => {
  const ok: RecurringInput = { label: 'rent', network: 'shasta', from: B, to: A, token: 'trx', amount: '25', memo: '', schedule: { type: 'monthly', day: 1 }, startDate: '2026-06-01' }
  it('accepts a good template', () => expect(validateInput(ok)).toBeUndefined())
  it('rejects bad fields', () => {
    expect(validateInput({ ...ok, label: ' ' })).toMatch(/label/)
    expect(validateInput({ ...ok, to: 'abc' })).toMatch(/recipient/)
    expect(validateInput({ ...ok, to: B })).toMatch(/payer/)
    expect(validateInput({ ...ok, amount: '0' })).toMatch(/amount/)
    expect(validateInput({ ...ok, amount: '1e3' })).toMatch(/amount/)
    expect(validateInput({ ...ok, token: 'xyz' })).toMatch(/token/)
    expect(validateInput({ ...ok, memo: 'é'.repeat(70) })).toMatch(/memo/)
    expect(validateInput({ ...ok, startDate: '2026-02-30' })).toMatch(/date/)
    expect(validateInput({ ...ok, schedule: { type: 'monthly', day: 32 } })).toMatch(/day/)
    expect(validateInput({ ...ok, schedule: { type: 'weekly', weekday: 7 } })).toMatch(/weekday/)
    expect(validateInput({ ...ok, schedule: { type: 'every', days: 0, anchor: '2026-01-01' } })).toMatch(/interval/)
  })
})

describe('reminders and batch', () => {
  it('overdue and due are due now, soon is coming up; other networks are skipped', () => {
    const now = at(2026, 6, 2)
    const r = recurringReminders('shasta', [tpl(), tpl({ id: 't2', network: 'nile' }), tpl({ id: 't3', schedule: { type: 'monthly', day: 4 } })], now)
    expect(r.map((x) => [x.id, x.due])).toEqual([
      ['recurring:shasta:t1:2026-06-01', true],
      ['recurring:shasta:t3:2026-06-04', false]
    ])
    expect(r[0].message).toContain('1 day overdue')
    expect(r[1].message).toContain('due in 2 days')
    expect(r[0]).toMatchObject({ kind: 'recurring', address: B, target: { tab: 'recurring', templateId: 't1' } })
  })
  it('batchText quotes memos with commas', () => {
    expect(batchText([tpl({ memo: 'rent, june' }), tpl({ token: USDT, amount: '9.5' })])).toBe(`${A},25,trx,"rent, june"\n${A},9.5,${USDT},`)
  })
})
