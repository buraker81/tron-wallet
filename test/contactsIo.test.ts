import { describe, expect, it } from 'vitest'
import {
  contactsToCsv,
  contactsToJson,
  countByStatus,
  defaultTicked,
  diffContacts,
  normalizeTags,
  parseContactsFile,
  parseCsv,
  type ExistingContact
} from '../src/shared/contactsIo'
import { addLabel, buildLabels, type PartyLabel } from '../src/shared/labels'

const A = 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL'
const B = 'TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA'
const C = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
// same first 3 / last 4 characters as A, different middle
const A_LIKE = A.slice(0, 5) + 'x'.repeat(25) + A.slice(-4)
const isAddr = (s: string) => (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(s) ? s : undefined)
const opts = { normalizeAddress: isAddr }

const saved: ExistingContact[] = [{ id: 'c1', label: 'exchange', address: A, network: 'any', note: 'deposit', tags: ['cex'] }]

describe('csv parser', () => {
  it('handles BOM, CRLF, quotes, doubled quotes and newlines in quotes', () => {
    const rows = parseCsv('﻿a,b\r\n"x,1","he said ""hi"""\r\n"two\nlines",z\r\n\r\n')
    expect(rows).toEqual([['a', 'b'], ['x,1', 'he said "hi"'], ['two\nlines', 'z']])
  })
  it('rejects an unterminated quote', () => {
    expect(() => parseCsv('a,"b')).toThrow(/unterminated/)
  })
})

describe('parse file', () => {
  it('reads the CSV format, lower-cases and dedupes tags', () => {
    const rows = parseContactsFile(`address,name,note,tags\n${A},Binance,"hot, wallet",CEX;Big;cex\n`)
    expect(rows).toEqual([{ address: A, name: 'Binance', note: 'hot, wallet', tags: ['cex', 'big'], network: undefined }])
  })
  it('needs address and name columns', () => {
    expect(() => parseContactsFile('foo,bar\n1,2')).toThrow(/header/)
  })
  it('reads JSON in the export shape, a bare array and the contacts.json shape', () => {
    expect(parseContactsFile(JSON.stringify({ version: 1, contacts: [{ address: A, name: 'x', tags: ['a'], network: 'nile' }] }))[0]).toMatchObject({ name: 'x', network: 'nile' })
    expect(parseContactsFile(JSON.stringify([{ address: A, label: 'y' }]))[0].name).toBe('y')
    expect(() => parseContactsFile('{"a":1}')).toThrow(/array/)
    expect(() => parseContactsFile('{oops')).toThrow(/JSON/)
  })
  it('refuses too many rows', () => {
    const body = Array.from({ length: 5001 }, () => `${A},n,,`).join('\n')
    expect(() => parseContactsFile('address,name,note,tags\n' + body)).toThrow(/Too many/)
  })
})

describe('round trip', () => {
  const list: ExistingContact[] = [
    { id: '1', label: 'a, "quoted"', address: A, network: 'mainnet', note: 'line1\nline2', tags: ['x', 'y'] },
    { id: '2', label: '=cmd()', address: B, network: 'any', note: '-5 trx', tags: [] }
  ]
  it('csv keeps names, notes and tags, and the formula guard is undone on import', () => {
    const csv = contactsToCsv(list)
    expect(csv).toContain("'=cmd()")
    const back = parseContactsFile(csv)
    expect(back.map((r) => [r.address, r.name, r.note, r.tags])).toEqual(list.map((c) => [c.address, c.label, c.note, c.tags]))
  })
  it('json keeps the network', () => {
    const back = parseContactsFile(contactsToJson(list))
    expect(back.map((r) => r.network)).toEqual(['mainnet', 'any'])
    expect(back[0].name).toBe('a, "quoted"')
  })
})

describe('diff', () => {
  const raw = (address: string, name: string, extra: Partial<{ note: string; tags: string[]; network: string }> = {}) => ({ address, name, note: '', tags: [], ...extra })

  it('classifies new / changed / identical / invalid', () => {
    const rows = diffContacts(
      [
        raw(C, 'genesis'),
        raw(A, 'renamed', { note: 'deposit', tags: ['cex'] }),
        raw('nope', 'x'),
        raw(B, ''),
        raw(B, 'ok', { tags: Array.from({ length: 9 }, (_, i) => 't' + i) }),
        raw(B, 'n'.repeat(41))
      ],
      saved,
      opts
    )
    expect(rows.map((r) => r.status)).toEqual(['new', 'changed', 'invalid', 'invalid', 'invalid', 'invalid'])
    expect(rows[1].existing).toMatchObject({ id: 'c1', label: 'exchange' })
    expect(rows[2].error).toMatch(/valid TRON address/)
    expect(defaultTicked(rows)).toEqual([0, 1])
    expect(countByStatus(rows)).toMatchObject({ new: 1, changed: 1, invalid: 4 })
  })

  it('identical when name, note and tags match', () => {
    expect(diffContacts([raw(A, 'exchange', { note: 'deposit', tags: ['cex'] })], saved, opts)[0].status).toBe('identical')
  })

  it('flags a lookalike of a saved contact and never pre-ticks it', () => {
    const rows = diffContacts([raw(A_LIKE, 'friend')], saved, opts)
    expect(rows[0].status).toBe('lookalike')
    expect(rows[0].lookalikeOf).toEqual({ address: A, label: 'exchange' })
    expect(defaultTicked(rows)).toEqual([])
  })

  it('flags a lookalike of a known own address too', () => {
    const rows = diffContacts([raw(A_LIKE, 'friend')], [], { ...opts, known: [{ address: A, label: '#1 main' }] })
    expect(rows[0].status).toBe('lookalike')
  })

  it('marks a repeated address in the file as invalid', () => {
    const rows = diffContacts([raw(C, 'one'), raw(C, 'two')], [], opts)
    expect(rows.map((r) => r.status)).toEqual(['new', 'invalid'])
    expect(rows[1].error).toMatch(/duplicate/)
  })

  it('keeps the network of the saved contact on a match, and rejects an unknown network', () => {
    const own: ExistingContact[] = [{ id: 'c2', label: 'x', address: B, network: 'nile', note: '', tags: [] }]
    const rows = diffContacts([raw(B, 'y', { network: 'any' }), raw(C, 'z', { network: 'moon' })], own, opts)
    expect(rows[0]).toMatchObject({ status: 'changed', network: 'nile' })
    expect(rows[1].status).toBe('invalid')
  })

  it('treats a saved contact without tags like an empty list', () => {
    const old: ExistingContact[] = [{ id: 'c3', label: 'x', address: B, network: 'any', note: '' }]
    expect(diffContacts([raw(B, 'x')], old, opts)[0].status).toBe('identical')
  })
})

describe('tags', () => {
  it('normalizes strings and arrays', () => {
    expect(normalizeTags(' A; b,A ,,')).toEqual(['a', 'b'])
    expect(normalizeTags(['X', 'x', ' y '])).toEqual(['x', 'y'])
    expect(normalizeTags(undefined)).toEqual([])
  })
})

describe('label precedence', () => {
  const book = (order: ('own' | 'contact' | 'watch' | 'token' | 'tag')[]) => {
    const b: Record<string, PartyLabel> = {}
    const add = {
      own: () => addLabel(b, A, { kind: 'own', text: '#1' }),
      contact: () => addLabel(b, A, { kind: 'contact', text: 'friend' }),
      watch: () => addLabel(b, A, { kind: 'watch-only', text: 'watch-only #2' }),
      token: () => addLabel(b, A, { kind: 'token', text: 'USDT token' }),
      tag: () => addLabel(b, A, { kind: 'tag', text: 'tronscan: x' })
    }
    for (const o of order) add[o]()
    return b[A].kind
  }
  it('own > contact > watch-only > token > tag whatever the insertion order', () => {
    expect(book(['tag', 'token', 'watch', 'contact', 'own'])).toBe('own')
    expect(book(['own', 'contact', 'watch', 'token', 'tag'])).toBe('own')
    expect(book(['watch', 'contact'])).toBe('contact')
    expect(book(['tag', 'watch'])).toBe('watch-only')
    expect(book(['tag', 'token'])).toBe('token')
  })
  it('buildLabels: a watch-only key does not hide a contact, a signable key does', () => {
    const keys = [
      { id: 1, label: 'main', address: A, canSign: true },
      { id: 2, label: 'watch', address: B, canSign: false }
    ]
    const l = buildLabels({ keys, contacts: [{ address: A, label: 'dup' }, { address: B, label: 'bob' }], tags: [{ address: C, text: 'scam!', scam: true }] })
    expect(l[A]).toEqual({ kind: 'own', text: '#1 main' })
    expect(l[B]).toEqual({ kind: 'contact', text: 'bob' })
    expect(l[C].kind).toBe('scam')
  })
})
