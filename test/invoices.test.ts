import { describe, expect, it } from 'vitest'
import {
  changedStates,
  dedupePayments,
  evaluateAll,
  formatRaw,
  invoiceUri,
  invoicesCsv,
  numberToAmount,
  validateInvoice,
  type Invoice,
  type InvoiceView,
  type Payment
} from '../src/shared/invoices'

const ME = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const USDT = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
const T0 = 1_000_000
const HOUR = 3_600_000

const inv = (o: Partial<Invoice> = {}): Invoice => ({
  id: 'i1', label: 'order 1', network: 'shasta', address: ME, token: 'trx', decimals: 6, symbol: 'TRX', amount: '25',
  memo: '', createdAt: T0, expiresAt: T0 + 24 * HOUR, attached: [], ...o
})
const pay = (o: Partial<Payment> = {}): Payment => ({
  txid: 'a'.repeat(64), time: T0 + HOUR, network: 'shasta', address: ME, token: 'trx', amount: '25', ok: true, ...o
})
const tx = (c: string) => c.repeat(64)

describe('evaluateAll', () => {
  it('open without payments, expired after the deadline', () => {
    expect(evaluateAll([inv()], [], T0 + HOUR).i1.state).toBe('open')
    expect(evaluateAll([inv()], [], T0 + 25 * HOUR).i1.state).toBe('expired')
    expect(evaluateAll([inv({ expiresAt: 0 })], [], T0 + 9999 * HOUR).i1.state).toBe('open')
  })

  it('an exact payment inside the window pays the invoice', () => {
    const e = evaluateAll([inv()], [pay()], T0 + 2 * HOUR).i1
    expect(e.state).toBe('paid')
    expect(e.matched).toHaveLength(1)
    expect(e.paid).toBe('25')
  })

  it('money that arrived wins over expiry', () => {
    expect(evaluateAll([inv()], [pay()], T0 + 99 * HOUR).i1.state).toBe('paid')
  })

  it('payments before creation, after expiry, failed, wrong token / address / network are ignored', () => {
    const list = [
      pay({ txid: tx('1'), time: T0 - 1 }),
      pay({ txid: tx('2'), time: T0 + 25 * HOUR }),
      pay({ txid: tx('3'), ok: false }),
      pay({ txid: tx('4'), token: USDT }),
      pay({ txid: tx('5'), address: 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL' }),
      pay({ txid: tx('6'), network: 'nile' })
    ]
    const e = evaluateAll([inv()], list, T0 + 2 * HOUR).i1
    expect(e.state).toBe('open')
    expect(e.candidates).toHaveLength(0)
  })

  it('a different amount is a candidate, not a match; attaching it makes underpaid / overpaid', () => {
    const p = pay({ amount: '10' })
    const e = evaluateAll([inv()], [p], T0 + 2 * HOUR).i1
    expect(e.state).toBe('open')
    expect(e.candidates).toEqual([{ payment: p, reason: 'amount' }])
    const under = evaluateAll([inv({ attached: [p.txid] })], [p], T0 + 2 * HOUR).i1
    expect(under.state).toBe('underpaid')
    expect(under.paid).toBe('10')
    const over = evaluateAll([inv({ attached: [p.txid] })], [pay({ amount: '30.5' })], T0 + 2 * HOUR).i1
    expect(over.state).toBe('overpaid')
    expect(over.paid).toBe('30.5')
  })

  it('two partial payments with the memo add up to paid', () => {
    const i = inv({ memo: 'INV-7' })
    const list = [pay({ txid: tx('1'), amount: '10', memo: 'INV-7' }), pay({ txid: tx('2'), amount: '15', memo: 'INV-7', time: T0 + 2 * HOUR })]
    expect(evaluateAll([i], list.slice(0, 1), T0 + 3 * HOUR).i1.state).toBe('underpaid')
    const e = evaluateAll([i], list, T0 + 3 * HOUR).i1
    expect(e.state).toBe('paid')
    expect(e.matched).toHaveLength(2)
  })

  it('memo invoice: another reference is ignored, a missing one is only a candidate', () => {
    const i = inv({ memo: 'INV-7' })
    const other = pay({ txid: tx('1'), memo: 'INV-8' })
    const none = pay({ txid: tx('2') })
    const e = evaluateAll([i], [other, none], T0 + 2 * HOUR).i1
    expect(e.state).toBe('open')
    expect(e.candidates).toEqual([{ payment: none, reason: 'memo' }])
  })

  it('same amount twice for one invoice is ambiguous, never settled', () => {
    const list = [pay({ txid: tx('1') }), pay({ txid: tx('2'), time: T0 + 2 * HOUR })]
    const e = evaluateAll([inv()], list, T0 + 3 * HOUR).i1
    expect(e.state).toBe('open')
    expect(e.matched).toHaveLength(0)
    expect(e.candidates.map((c) => c.reason)).toEqual(['ambiguous', 'ambiguous'])
    // the user picks the first one
    const picked = evaluateAll([inv({ attached: [tx('1')] })], list, T0 + 3 * HOUR).i1
    expect(picked.state).toBe('paid')
    expect(picked.candidates.map((c) => c.payment.txid)).toEqual([tx('2')])
  })

  it('two invoices with the same terms: the payment is ambiguous for both', () => {
    const a = inv({ id: 'a' })
    const b = inv({ id: 'b', label: 'order 2' })
    const r = evaluateAll([a, b], [pay()], T0 + 2 * HOUR)
    expect(r.a.state).toBe('open')
    expect(r.b.state).toBe('open')
    expect(r.a.candidates[0].reason).toBe('ambiguous')
    // attaching to one releases the other one from the ambiguity (the txid is claimed)
    const r2 = evaluateAll([{ ...a, attached: [pay().txid] }, b], [pay()], T0 + 2 * HOUR)
    expect(r2.a.state).toBe('paid')
    expect(r2.b.state).toBe('open')
    expect(r2.b.candidates).toHaveLength(0)
  })

  it('invoices that differ by amount or memo are not ambiguous', () => {
    const a = inv({ id: 'a' })
    const b = inv({ id: 'b', amount: '30' })
    const c = inv({ id: 'c', memo: 'X' })
    const r = evaluateAll([a, b, c], [pay()], T0 + 2 * HOUR)
    expect(r.a.state).toBe('paid')
    expect(r.b.state).toBe('open')
    expect(r.c.candidates).toHaveLength(0) // the payment settled invoice a
  })

  it('a payment that settles one invoice is not offered as a candidate of another', () => {
    const a = inv({ id: 'a' })
    const b = inv({ id: 'b', amount: '30' })
    const r = evaluateAll([a, b], [pay()], T0 + 2 * HOUR)
    expect(r.a.state).toBe('paid')
    expect(r.b.candidates).toHaveLength(0)
  })

  it('marked by hand is paid without a payment', () => {
    const e = evaluateAll([inv({ manual: { at: T0 } })], [], T0 + 99 * HOUR).i1
    expect(e.state).toBe('paid')
    expect(e.paid).toBe('0')
  })

  it('token invoices use the token decimals', () => {
    const i = inv({ token: USDT, decimals: 18, symbol: 'MBB', amount: '0.1' })
    const e = evaluateAll([i], [pay({ token: USDT, amount: '0.1' })], T0 + 2 * HOUR).i1
    expect(e.state).toBe('paid')
    expect(evaluateAll([i], [pay({ token: USDT, amount: '0.10000000000000001' })], T0 + 2 * HOUR).i1.state).toBe('open')
  })

  it('a live hit and the history row of the same tx count once; the memo-carrying row wins', () => {
    const live = pay({ memo: undefined })
    const row = pay({ memo: 'INV-7' })
    expect(dedupePayments([live, row])).toEqual([row])
    expect(dedupePayments([row, live])).toEqual([row])
    const e = evaluateAll([inv({ memo: 'INV-7' })], [live, row], T0 + 2 * HOUR).i1
    expect(e.state).toBe('paid')
    expect(e.matched).toHaveLength(1)
  })
})

describe('changedStates', () => {
  it('reports new, changed and unchanged', () => {
    const before = evaluateAll([inv()], [], T0 + HOUR)
    const after = evaluateAll([inv()], [pay()], T0 + HOUR)
    expect(changedStates(before, before)).toEqual([])
    expect(changedStates(before, after)).toEqual(['i1'])
    expect(changedStates({}, after)).toEqual(['i1'])
  })
})

describe('amounts and validation', () => {
  it('formatRaw / numberToAmount', () => {
    expect(formatRaw(25_000_000n, 6)).toBe('25')
    expect(formatRaw(1_500_000n, 6)).toBe('1.5')
    expect(formatRaw(1n, 6)).toBe('0.000001')
    expect(formatRaw(7n, 0)).toBe('7')
    expect(numberToAmount(25, 6)).toBe('25')
    expect(numberToAmount(0.1, 18)).toBe('0.1')
    expect(numberToAmount(1e-7, 6)).toBe('0')
    expect(numberToAmount(1.5e-6, 8)).toBe('0.0000015')
  })

  it('validateInvoice', () => {
    const base = { label: 'x', network: 'shasta' as const, address: ME, token: 'trx', amount: '5', memo: '', expireMinutes: 60 }
    expect(validateInvoice(base, 6)).toBeUndefined()
    expect(validateInvoice({ ...base, label: ' ' }, 6)).toMatch(/label/)
    expect(validateInvoice({ ...base, amount: '0' }, 6)).toMatch(/greater than zero/)
    expect(validateInvoice({ ...base, amount: '1.1234567' }, 6)).toMatch(/decimals/)
    expect(validateInvoice({ ...base, amount: 'abc' }, 6)).toMatch(/Invalid/)
    expect(validateInvoice({ ...base, memo: 'a\nb' }, 6)).toMatch(/control/)
    expect(validateInvoice({ ...base, memo: 'é'.repeat(100) }, 6)).toMatch(/longer/)
    expect(validateInvoice({ ...base, expireMinutes: -1 }, 6)).toMatch(/expiry/)
  })

  it('invoiceUri carries amount, token, memo and network', () => {
    const uri = invoiceUri({ address: ME, amount: '25', token: USDT, memo: 'INV 7', network: 'shasta' })
    expect(uri).toBe(`tron:${ME}?amount=25&token=${USDT}&memo=INV%207&network=shasta`)
    expect(invoiceUri({ address: ME, amount: '1', token: 'trx', memo: '', network: 'nile' })).toBe(`tron:${ME}?amount=1&network=nile`)
  })

  it('csv guards formulas and lists matched txids', () => {
    const i = inv({ label: '=HYPERLINK("x")' })
    const view: InvoiceView = { ...i, eval: evaluateAll([i], [pay()], T0 + HOUR).i1 }
    const lines = invoicesCsv([view]).trim().split('\n')
    expect(lines[0].startsWith('id,label,network')).toBe(true)
    expect(lines[1]).toContain(`"'=HYPERLINK(""x"")"`)
    expect(lines[1]).toContain('paid')
    expect(lines[1]).toContain('a'.repeat(64))
  })
})
