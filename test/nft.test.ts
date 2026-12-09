import { describe, expect, it } from 'vitest'
import {
  fillTokenId, isPublicHost, normalizeGateway, parseIndexerPage, parseNftMetadata, readLimited, resolveNftUri
} from '../src/shared/nft'

const stream = (parts: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      parts.forEach((p) => c.enqueue(p))
      c.close()
    }
  })

describe('resolveNftUri', () => {
  it('maps ipfs uris to the gateway', () => {
    expect(resolveNftUri('ipfs://bafyabc/1.json')).toEqual({ kind: 'http', url: 'https://ipfs.io/ipfs/bafyabc/1.json' })
    expect(resolveNftUri('ipfs://ipfs/QmX/a.png', 'https://gw.example.org/ipfs')).toEqual({ kind: 'http', url: 'https://gw.example.org/ipfs/QmX/a.png' })
  })
  it('rejects traversal and bad ipfs uris', () => {
    expect(resolveNftUri('ipfs://').kind).toBe('invalid')
    expect(resolveNftUri('ipfs://cid/../x').kind).toBe('invalid')
  })
  it('decodes data uris', () => {
    expect(resolveNftUri('data:application/json;base64,e30=')).toEqual({ kind: 'data', mime: 'application/json', base64: 'e30=' })
    expect(resolveNftUri('data:application/json,%7B%22a%22%3A1%7D')).toEqual({ kind: 'data', mime: 'application/json', text: '{"a":1}' })
  })
  it('accepts public http(s), refuses local hosts, other schemes and credentials', () => {
    expect(resolveNftUri('https://nft.example.com/a/1').kind).toBe('http')
    expect(resolveNftUri('http://127.0.0.1/x').kind).toBe('invalid')
    expect(resolveNftUri('http://192.168.1.2/x').kind).toBe('invalid')
    expect(resolveNftUri('http://localhost:8080/x').kind).toBe('invalid')
    expect(resolveNftUri('file:///etc/passwd').kind).toBe('invalid')
    expect(resolveNftUri('javascript:alert(1)').kind).toBe('invalid')
    expect(resolveNftUri('https://user:pw@example.com/').kind).toBe('invalid')
    expect(resolveNftUri('empty').kind).toBe('invalid')
  })
  it('fills {id}', () => expect(fillTokenId('https://x.io/{id}.json', '7')).toBe('https://x.io/7.json'))
})

describe('hosts and gateway', () => {
  it('classifies hosts', () => {
    for (const h of ['localhost', '10.0.0.1', '172.16.0.1', '169.254.169.254', '100.64.0.1', '[::1]', 'fd00::1', 'fe80::1', '2130706433', '0x7f000001', 'a.local'])
      expect(isPublicHost(h), h).toBe(false)
    for (const h of ['ipfs.io', '8.8.8.8', '172.32.0.1', '2606:4700::1111']) expect(isPublicHost(h), h).toBe(true)
  })
  it('normalizes the gateway', () => {
    expect(normalizeGateway('')).toBe('https://ipfs.io/ipfs/')
    expect(normalizeGateway('https://dweb.link')).toBe('https://dweb.link/')
    expect(() => normalizeGateway('http://ipfs.io/ipfs/')).toThrow()
    expect(() => normalizeGateway('https://127.0.0.1/ipfs/')).toThrow()
    expect(() => normalizeGateway('https://a.io/ipfs/?x=1')).toThrow()
  })
})

describe('parseNftMetadata', () => {
  it('reads name, image and both attribute shapes', () => {
    const m = parseNftMetadata(JSON.stringify({ name: 'Ape #1', image: 'ipfs://c/1.png', attributes: [{ trait_type: 'Hat', value: 'Red' }, { trait_type: 'Level', value: 5 }] }))
    expect(m.name).toBe('Ape #1')
    expect(m.image).toBe('ipfs://c/1.png')
    expect(m.attributes).toEqual([{ trait: 'Hat', value: 'Red' }, { trait: 'Level', value: '5' }])
    expect(parseNftMetadata('{"attributes":{"a":"b"}}').attributes).toEqual([{ trait: 'a', value: 'b' }])
  })
  it('caps and cleans strings, drops unknown fields', () => {
    const m = parseNftMetadata(JSON.stringify({ name: 'x'.repeat(500) + '‮', script: '<script>', description: 'a\u0000b' }))
    expect(m.name!.length).toBe(120)
    expect(m.name).not.toContain('‮')
    expect(m.description).toBe('ab')
    expect(Object.keys(m).sort()).toEqual(['attributes', 'description', 'name'])
  })
  it('rejects non objects and bad json', () => {
    expect(() => parseNftMetadata('[1]')).toThrow()
    expect(() => parseNftMetadata('<html>')).toThrow()
  })
  it('limits the attribute count', () => {
    const attributes = Array.from({ length: 200 }, (_, i) => ({ trait_type: 't' + i, value: i }))
    expect(parseNftMetadata(JSON.stringify({ attributes })).attributes).toHaveLength(64)
  })
})

describe('readLimited', () => {
  it('returns bodies within the limit', async () => {
    const out = await readLimited(stream([new Uint8Array([1, 2]), new Uint8Array([3])]), 10)
    expect(Array.from(out)).toEqual([1, 2, 3])
  })
  it('throws when the limit is exceeded', async () => {
    await expect(readLimited(stream([new Uint8Array(6), new Uint8Array(6)]), 10)).rejects.toThrow(/larger than/)
  })
})

describe('parseIndexerPage', () => {
  it('keeps numeric ids only', () => {
    expect(parseIndexerPage({ total: 3, data: [{ token_id: '1' }, { token_id: 'x' }, { token_id: '22' }] })).toEqual({ total: 3, ids: ['1', '22'] })
    expect(parseIndexerPage(null)).toEqual({ total: 0, ids: [] })
  })
})
