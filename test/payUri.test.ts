import { describe, expect, it } from 'vitest'
import { buildPayUri, isPayUri, parsePayUri } from '../src/shared/payUri'

const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'

describe('parsePayUri', () => {
  it('parses a bare address as TRX', () => {
    expect(parsePayUri(`tron:${A}`)).toEqual({ ok: true, request: { address: A, token: 'trx' } })
  })
  it('parses all fields and decodes the memo', () => {
    const r = parsePayUri(`TRON:${A}?amount=12.5&token=${USDT}&memo=order%20%2342%20%C3%BC&network=Shasta`)
    expect(r).toEqual({ ok: true, request: { address: A, amount: '12.5', token: USDT, memo: 'order #42 ü', network: 'shasta' } })
  })
  it('accepts trc10 ids, trx case-insensitively and tron://', () => {
    expect(parsePayUri(`tron://${A}?token=1000655`)).toMatchObject({ ok: true, request: { token: '1000655' } })
    expect(parsePayUri(`tron:${A}?token=TRX`)).toMatchObject({ ok: true, request: { token: 'trx' } })
  })
  it('ignores unknown parameters', () => {
    expect(parsePayUri(`tron:${A}?label=x&amount=1`)).toMatchObject({ ok: true, request: { amount: '1' } })
  })
  it.each([
    ['not a uri', 'bitcoin:abc'],
    ['bad address', 'tron:T123'],
    ['non-base58 char', `tron:${A.slice(0, 33)}0`],
    ['exponent', `tron:${A}?amount=1e6`],
    ['negative', `tron:${A}?amount=-1`],
    ['comma', `tron:${A}?amount=1,5`],
    ['zero', `tron:${A}?amount=0.000`],
    ['too many fraction digits', `tron:${A}?amount=0.${'1'.repeat(19)}`],
    ['empty amount', `tron:${A}?amount=`],
    ['token symbol', `tron:${A}?token=USDT`],
    ['bad network', `tron:${A}?network=eth`],
    ['duplicate', `tron:${A}?amount=1&amount=2`],
    ['req- param', `tron:${A}?req-foo=1`],
    ['bad percent', `tron:${A}?memo=%E0%A4%A`],
    ['control char memo', `tron:${A}?memo=a%00b`],
    ['long memo', `tron:${A}?memo=${'a'.repeat(129)}`],
    ['long multibyte memo', `tron:${A}?memo=${encodeURIComponent('ü'.repeat(65))}`],
    ['huge', `tron:${A}?memo=${'a'.repeat(2000)}`]
  ])('rejects %s', (_n, uri) => {
    expect(parsePayUri(uri).ok).toBe(false)
  })
})

describe('buildPayUri', () => {
  it('omits defaults', () => {
    expect(buildPayUri({ address: A })).toBe(`tron:${A}`)
    expect(buildPayUri({ address: A, amount: '5', token: 'trx' })).toBe(`tron:${A}?amount=5`)
  })
  it('round trips with encoding', () => {
    const req = { address: A, amount: '0.000001', token: USDT, memo: 'a&b=c #1 ü', network: 'nile' as const }
    const uri = buildPayUri(req)
    expect(uri).toContain('memo=a%26b%3Dc%20%231%20%C3%BC')
    expect(parsePayUri(uri)).toEqual({ ok: true, request: req })
  })
  it('throws on invalid fields', () => {
    expect(() => buildPayUri({ address: A, amount: '1e3' })).toThrow()
    expect(() => buildPayUri({ address: 'x' })).toThrow()
  })
})

it('isPayUri', () => {
  expect(isPayUri(` tron:${A}`)).toBe(true)
  expect(isPayUri(A)).toBe(false)
})
