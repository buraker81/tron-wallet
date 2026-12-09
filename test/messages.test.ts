import { describe, expect, it } from 'vitest'
import {
  checkAccountName,
  checkMessage,
  decodeAccountName,
  formatSigned,
  normalizeSignature,
  parseSignedMessage,
  verdictOf
} from '../src/shared/messages'

const ADDR = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const SIG = '0x' + 'ab'.repeat(65)

describe('parseSignedMessage', () => {
  const json = (o: object) => JSON.stringify(o)
  it('round trips formatSigned', () => {
    const p = parseSignedMessage(formatSigned({ address: ADDR, message: 'hi\nthere', signature: SIG }))
    expect(p).toEqual({ ok: true, value: { address: ADDR, message: 'hi\nthere', signature: SIG, standard: 'TIP-191' } })
  })
  it('accepts a missing standard and a signature without 0x, normalizes case', () => {
    const p = parseSignedMessage(json({ address: ADDR, message: 'm', signature: 'AB'.repeat(65) }))
    expect(p.ok && p.value.signature).toBe(SIG)
  })
  it('keeps the message byte for byte', () => {
    const p = parseSignedMessage(json({ address: ADDR, message: '  spaced \n', signature: SIG }))
    expect(p.ok && p.value.message).toBe('  spaced \n')
  })
  it.each([
    ['not json', 'not valid JSON'],
    ['[]', 'expected a JSON object'],
    [json({ address: ADDR, signature: SIG }), 'missing "message"'],
    [json({ address: ADDR, message: '', signature: SIG }), 'empty'],
    [json({ address: ADDR, message: 'm' }), 'missing "signature"'],
    [json({ address: ADDR, message: 'm', signature: '0x12' }), '65 bytes'],
    [json({ address: 'T123', message: 'm', signature: SIG }), 'address'],
    [json({ message: 'm', signature: SIG }), 'address'],
    [json({ address: ADDR, message: 'm', signature: SIG, standard: 'EIP-712' }), 'unsupported standard']
  ])('rejects %s', (text, part) => {
    const p = parseSignedMessage(text)
    expect(p.ok).toBe(false)
    expect(!p.ok && p.error).toContain(part)
  })
})

describe('helpers', () => {
  it('normalizeSignature', () => {
    expect(normalizeSignature(' ' + 'AB'.repeat(65) + ' ')).toBe(SIG)
    expect(normalizeSignature('zz')).toBeUndefined()
  })
  it('checkMessage', () => {
    expect(checkMessage('')).toBeDefined()
    expect(checkMessage('x')).toBeUndefined()
    expect(checkMessage('x'.repeat(100_001))).toBeDefined()
  })
  it('verdictOf', () => {
    expect(verdictOf(undefined, ADDR)).toBe('invalid')
    expect(verdictOf(ADDR, ADDR)).toBe('match')
    expect(verdictOf(ADDR, ' ' + ADDR + ' ')).toBe('match')
    expect(verdictOf(ADDR, 'Tother')).toBe('mismatch')
    expect(verdictOf(ADDR, '')).toBe('unchecked')
  })
  it('checkAccountName', () => {
    expect(checkAccountName('')).toBeDefined()
    expect(checkAccountName(' a')).toBeDefined()
    expect(checkAccountName('a\nb')).toBeDefined()
    expect(checkAccountName('savings')).toBeUndefined()
    expect(checkAccountName('ü'.repeat(100))).toBeUndefined() // 200 bytes
    expect(checkAccountName('ü'.repeat(101))).toContain('202 bytes')
  })
  it('decodeAccountName', () => {
    expect(decodeAccountName(undefined)).toBe('')
    expect(decodeAccountName('736176696e6773')).toBe('savings')
  })
})
