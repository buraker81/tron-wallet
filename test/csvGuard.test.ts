import { describe, expect, it } from 'vitest'
import { csvCell, formulaGuard } from '../src/shared/csvGuard'
import { historyCsv } from '../src/shared/historyCsv'
import { toResultCsv } from '../src/shared/batch'
import { redactSecrets } from '../src/shared/redact'

describe('csv formula guard', () => {
  it('guards every dangerous prefix, including arithmetic-looking text', () => {
    for (const s of ['=1+1', '+1', '-2+3+cmd|x', '@SUM(A1)', '\tcmd', '\rcmd', '-1']) {
      expect(formulaGuard(s)).toBe(`'${s}`)
    }
    expect(formulaGuard('hello')).toBe('hello')
    expect(formulaGuard('T9abc')).toBe('T9abc')
  })
  it('writes numbers as numbers and quotes after guarding', () => {
    expect(csvCell(-12.5)).toBe('-12.5')
    expect(csvCell('-2+3+cmd|x')).toBe(`'-2+3+cmd|x`)
    expect(csvCell('\tx,y')).toBe(`"'\tx,y"`)
  })
  it('history and batch result CSV use it', () => {
    const item: any = {
      txid: 't', time: 0, type: 'x', kind: 'transfer', direction: 'out', sign: -1, value: 5, unit: 'trx', result: 'SUCCESS',
      paidByMe: true, feeTrx: 0, fees: {}, energy: 0, bandwidth: 0, note: '-2+3+cmd|x'
    }
    const out = historyCsv([item])
    expect(out).toContain(`'-2+3+cmd|x`)
    expect(out).toContain(',-5,')
    const rows: any = [{ line: 2, address: 'T', amount: '1', symbol: 'TRX', note: '\tcmd' }]
    expect(toResultCsv(rows, {})).toContain(`'\tcmd`)
  })
})

describe('redactSecrets', () => {
  it('removes plain and url-encoded keys, ignores empty / short', () => {
    const msg = 'GET https://x.io/abc%2Fdef123 failed with key abc/def123 and k'
    expect(redactSecrets(msg, ['abc/def123', '', undefined, 'k'])).toBe('GET https://x.io/*** failed with key *** and k')
  })
})
