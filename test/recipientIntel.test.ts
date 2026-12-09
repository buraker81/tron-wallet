import { describe, expect, it } from 'vitest'
import { classifyTags, cleanTagText, intelFindings, parseAccountTags, parseContractInfo } from '../src/shared/recipientIntel'
import { assessRecipient, needsConfirm } from '../src/shared/sendSafety'

const none = { redTag: '', greyTag: '', blueTag: '', publicTag: '' }
const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const B = 'TMuA6YqfCeX8EhbfYEg5y7S4DqzSJireY9'

describe('tag parsing', () => {
  it('reads the account tag shape and rejects error bodies', () => {
    expect(parseAccountTags({ blueTag: '', greyTag: '', redTag: '', publicTag: 'Binance-Cold 1', chainTags: {} })?.publicTag).toBe('Binance-Cold 1')
    expect(parseAccountTags({ msg: 'Contracts are not supported yet.', code: '1000' })).toBeNull()
    expect(parseAccountTags(null)).toBeNull()
    expect(parseAccountTags('x')).toBeNull()
  })
  it('sanitises and caps text', () => {
    expect(cleanTagText('a‮b\nc')).toBe('a b c')
    expect(cleanTagText('x'.repeat(200)).length).toBe(60)
    expect(cleanTagText(5)).toBe('')
  })
  it('reads contract info', () => {
    const c = parseContractInfo({ data: [{ name: 'TetherToken', verify_status: 2, redTag: '', publicTag: 'USDT Token' }] })
    expect(c).toMatchObject({ name: 'TetherToken', verified: true })
    expect(parseContractInfo({ data: [{ verify_status: 0 }] })?.verified).toBe(false)
    expect(parseContractInfo({ data: [] })).toBeNull()
  })
})

describe('classifyTags', () => {
  it('red tag and scam words are scam', () => {
    expect(classifyTags({ ...none, redTag: 'Fake_Phishing123' }).level).toBe('scam')
    expect(classifyTags({ ...none, publicTag: 'Known scammer' }).level).toBe('scam')
  })
  it('grey is caution, blue / public is a label, nothing is none', () => {
    expect(classifyTags({ ...none, greyTag: 'Suspicious' }).level).toBe('caution')
    expect(classifyTags({ ...none, publicTag: 'Binance-Cold 1' })).toEqual({ level: 'label', label: 'Binance-Cold 1' })
    expect(classifyTags(none).level).toBe('none')
    expect(classifyTags(null).level).toBe('none')
  })
})

describe('intelFindings', () => {
  it('blacklisted recipient of a token send is a high finding with a confirm tick', () => {
    const f = intelFindings({ blacklisted: true, symbol: 'USDT' }, 'token')
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({ rule: 'blacklist', severity: 'high', needsConfirm: true })
    expect(f[0].message).toContain('USDT')
  })
  it('no finding when clean, unsupported, unknown or not a token send', () => {
    expect(intelFindings({ blacklisted: false }, 'token')).toEqual([])
    expect(intelFindings({ blacklisted: 'unsupported' }, 'token')).toEqual([])
    expect(intelFindings({ blacklisted: null }, 'token')).toEqual([])
    expect(intelFindings({ blacklisted: true }, 'trx')).toEqual([])
    expect(intelFindings(undefined, 'token')).toEqual([])
  })
  it('scam tag is high + confirm, grey is medium, label is info', () => {
    expect(intelFindings({ tags: { ...none, redTag: 'Scam' } }, 'trx')[0]).toMatchObject({ severity: 'high', needsConfirm: true })
    expect(intelFindings({ tags: { ...none, greyTag: 'Suspicious' } }, 'trx')[0]).toMatchObject({ severity: 'medium', needsConfirm: false })
    expect(intelFindings({ tags: { ...none, publicTag: 'Binance-Cold 1' } }, 'trx')[0]).toMatchObject({ severity: 'info' })
    expect(intelFindings({ tags: null }, 'trx')).toEqual([])
  })
  it('contract facts: verified is info, unverified is low', () => {
    expect(intelFindings({ contract: { name: 'TetherToken', verified: true, tags: none } }, 'trx')[0]).toMatchObject({ rule: 'contract', severity: 'info' })
    expect(intelFindings({ contract: { verified: false, tags: none } }, 'trx')[0]).toMatchObject({ rule: 'contract', severity: 'low' })
  })
})

describe('assessRecipient with intel', () => {
  const base = { to: B, from: A, kind: 'token' as const, own: [], contacts: [], past: [], historyKnown: true, facts: { activated: true, isContract: false } }
  it('blacklist blocks until confirmed and sorts first', () => {
    const f = assessRecipient({ ...base, intel: { blacklisted: true, symbol: 'USDT' } })
    expect(f[0].rule).toBe('blacklist')
    expect(needsConfirm(f)).toBe(true)
  })
  it('clean intel adds nothing that needs a tick', () => {
    expect(needsConfirm(assessRecipient({ ...base, intel: { blacklisted: false } }))).toBe(false)
  })
})
