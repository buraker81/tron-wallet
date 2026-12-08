import { describe, expect, it } from 'vitest'
import { feeShapes, parseBatch, splitCsv, sumShapeFees, toResultCsv, totalsByAsset, MAX_ROWS, type BatchToken } from '../src/shared/batch'
import { assessAmount } from '../src/shared/review'

const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const B = 'TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA'
const C = 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp'
const TOKENS: BatchToken[] = [
  { id: 'shasta:trc20:TG3X', type: 'trc20', address: 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs', symbol: 'USDT', decimals: 6 },
  { id: 'shasta:trc20:TDxz', type: 'trc20', address: 'TDxz9RnLbKvZL1JwFDKgFEfbRFydMzNTBf', symbol: 'MBB', decimals: 18 },
  { id: 'shasta:trc10:1000655', type: 'trc10', address: '1000655', symbol: 'TT', decimals: 6 }
]

describe('splitCsv', () => {
  it('handles quotes, comments, blank lines, CRLF and BOM', () => {
    const r = splitCsv('﻿# comment\r\n\r\n' + A + ',1,,"a, ""b"""\r\n' + B + ',2\r\n')
    expect(r).toEqual([
      { line: 3, cells: [A, '1', '', 'a, "b"'] },
      { line: 4, cells: [B, '2'] }
    ])
  })
  it('detects semicolon and tab delimiters', () => {
    expect(splitCsv(`${A};1;USDT`)[0].cells).toEqual([A, '1', 'USDT'])
    expect(splitCsv(`${A}\t1`)[0].cells).toEqual([A, '1'])
  })
  it('counts lines across a quoted newline', () => {
    const r = splitCsv(`${A},1,,"x\ny"\n${B},2`)
    expect(r.map((x) => x.line)).toEqual([1, 3])
  })
})

describe('parseBatch', () => {
  it('parses TRX, token by symbol / contract / trc10 id, skips the header', () => {
    const { rows, errors } = parseBatch(
      `address,amount,token,note\n${A},12.5\n${B},3,usdt,salary\n${C},0.000000000000000001,TDxz9RnLbKvZL1JwFDKgFEfbRFydMzNTBf\n${A},7,1000655`,
      TOKENS
    )
    expect(errors).toEqual([])
    expect(rows.map((r) => r.errors)).toEqual([[], [], [], []])
    expect(rows[0]).toMatchObject({ asset: 'trx', raw: 12_500_000n, symbol: 'TRX', line: 2 })
    expect(rows[1]).toMatchObject({ asset: 'shasta:trc20:TG3X', raw: 3_000_000n, note: 'salary' })
    expect(rows[2].raw).toBe(1n)
    expect(rows[3]).toMatchObject({ asset: 'shasta:trc10:1000655', raw: 7_000_000n })
  })
  it('rejects bad amounts without touching floats', () => {
    const bad = ['', '-1', '1e3', '1,5', '0', '0.0000001', 'abc', '1.2.3']
    for (const amt of bad) {
      const { rows } = parseBatch(`${A},"${amt}"`, TOKENS)
      expect(rows[0].errors.length, amt).toBeGreaterThan(0)
    }
    expect(parseBatch(`${A},.5`, TOKENS).rows[0].raw).toBe(500_000n)
    expect(parseBatch(`${A},5.`, TOKENS).rows[0].raw).toBe(5_000_000n)
  })
  it('rejects bad address, unknown and ambiguous tokens, long notes, extra columns', () => {
    const dup = [...TOKENS, { ...TOKENS[0], id: 'x', address: 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf' }]
    expect(parseBatch('Tshort,1', TOKENS).rows[0].errors[0]).toMatch(/not a TRON address/)
    expect(parseBatch(`${A},1,FOO`, TOKENS).rows[0].errors[0]).toMatch(/unknown token/)
    expect(parseBatch(`${A},1,usdt`, dup).rows[0].errors[0]).toMatch(/ambiguous/)
    expect(parseBatch(`${A},1,,${'x'.repeat(129)}`, TOKENS).rows[0].errors[0]).toMatch(/note is longer/)
    expect(parseBatch(`${A},1,,n,extra`, TOKENS).rows[0].errors[0]).toMatch(/more than 4/)
  })
  it('flags exact duplicates, only counts same-address rows', () => {
    const { rows } = parseBatch(`${A},1\n${A},1\n${A},2\n${B},1`, TOKENS)
    expect(rows.map((r) => r.dupOf)).toEqual([undefined, 1, undefined, undefined])
    expect(rows.map((r) => r.addressCount)).toEqual([3, 3, 3, 1])
  })
  it('enforces the row limit', () => {
    const text = Array.from({ length: MAX_ROWS + 3 }, () => `${A},1`).join('\n')
    const r = parseBatch(text, TOKENS)
    expect(r.rows.length).toBe(MAX_ROWS)
    expect(r.errors[0]).toMatch(/limit/)
  })
})

describe('totals and fee shapes', () => {
  const { rows } = parseBatch(`${A},1.5\n${B},2.5\n${B},1\n${C},3,usdt\n${C},4,usdt`, TOKENS)
  it('sums per asset in raw units', () => {
    const t = totalsByAsset(rows)
    expect(t.get('trx')).toMatchObject({ raw: 5_000_000n, count: 3 })
    expect(t.get('shasta:trc20:TG3X')).toMatchObject({ raw: 7_000_000n, count: 2 })
  })
  it('groups into shapes; a new address pays activation once', () => {
    const shapes = feeShapes(rows, { [A]: true, [B]: false, [C]: null })
    const by = Object.fromEntries(shapes.map((s) => [s.key, s]))
    expect(by['trx|a'].count).toBe(2)
    expect(by['trx|n']).toMatchObject({ count: 1, sample: 1 })
    expect(by['shasta:trc20:TG3X|a'].count).toBe(2)
    expect(sumShapeFees(shapes, { 'trx|a': 0, 'trx|n': 1, 'shasta:trc20:TG3X|a': 1.4 })).toBeCloseTo(3.8)
  })
})

describe('toResultCsv', () => {
  it('quotes and guards spreadsheet formulas', () => {
    const { rows } = parseBatch(`${A},1,,"=cmd, x"\n${B},2`, TOKENS)
    const csv = toResultCsv(rows, { 1: { state: 'sent', txid: 'ab' }, 2: { state: 'failed', message: 'say "no"' } })
    const lines = csv.trim().split('\n')
    expect(lines[0]).toBe('line,address,amount,token,note,status,txid,message')
    expect(lines[1]).toBe(`1,${A},1,TRX,"'=cmd, x",sent,ab,`)
    expect(lines[2]).toBe(`2,${B},2,TRX,,failed,,"say ""no"""`)
  })
})

describe('assessAmount', () => {
  it('flags over balance and near-total sends', () => {
    expect(assessAmount(11, 10, 'TRX')[0].severity).toBe('high')
    expect(assessAmount(9.5, 10, 'TRX')[0].severity).toBe('medium')
    expect(assessAmount(5, 10, 'TRX')).toEqual([])
    expect(assessAmount(5, null, 'TRX')).toEqual([])
  })
})
