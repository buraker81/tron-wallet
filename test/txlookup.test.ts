import { describe, expect, it } from 'vitest'
import { TronWeb } from 'tronweb'
import {
  EVENT_TOPICS, SELECTORS, callMovement, decodeEventSpec, decodeKnownCall, decodeKnownEvent, decodeStatic, eventMovement, formatUnits,
  lookupFindings, mergeMovements, parseTxRef, type FindingInput, type Movement
} from '../src/shared/txlookup'

const ID = 'a'.repeat(64)
const addr = (h: string) => `T${h.slice(0, 6)}`
const word = (v: bigint | string) => (typeof v === 'bigint' ? v.toString(16) : v).padStart(64, '0')
const aw = (h40: string) => word(h40)

describe('parseTxRef', () => {
  it('accepts a bare txid, 0x form and mixed case', () => {
    expect(parseTxRef(ID)).toBe(ID)
    expect(parseTxRef(`  0x${ID.toUpperCase()}\n`)).toBe(ID)
  })
  it('reads Tronscan links (hash and path style)', () => {
    expect(parseTxRef(`https://tronscan.org/#/transaction/${ID}`)).toBe(ID)
    expect(parseTxRef(`https://shasta.tronscan.org/#/transaction/${ID}/internal-transactions`)).toBe(ID)
    expect(parseTxRef(`https://nile.tronscan.org/transaction/${ID}?lang=en`)).toBe(ID)
  })
  it('rejects everything else', () => {
    expect(parseTxRef('')).toBeUndefined()
    expect(parseTxRef('abc')).toBeUndefined()
    expect(parseTxRef('a'.repeat(63))).toBeUndefined()
    expect(parseTxRef('g'.repeat(64))).toBeUndefined()
    expect(parseTxRef(`ftp://x/transaction/${ID}`)).toBeUndefined()
    expect(parseTxRef(`https://tronscan.org/#/transaction/${ID}ff`)).toBeUndefined()
  })
})

describe('tables match keccak256', () => {
  it('every selector is the first 4 bytes of its signature hash', () => {
    for (const [sel, m] of Object.entries(SELECTORS)) expect(TronWeb.sha3(m.sig, false).replace(/^0x/, '').slice(0, 8), m.sig).toBe(sel)
  })
  it('every event topic is the hash of a signature built from its spec', () => {
    for (const [topic, specs] of Object.entries(EVENT_TOPICS)) {
      const s = specs[0]
      const sig = `${s.name}(${s.params.map((p) => p.type).join(',')})`
      expect(TronWeb.sha3(sig, false).replace(/^0x/, ''), sig).toBe(topic)
    }
  })
  it('table param names match the type count', () => {
    for (const m of Object.values(SELECTORS)) {
      const n = m.sig.slice(m.sig.indexOf('(') + 1, -1)
      expect(m.names?.length ?? 0, m.sig).toBe(n ? n.split(',').length : 0)
    }
  })
})

describe('decodeStatic', () => {
  it('decodes the static types', () => {
    expect(decodeStatic('uint256', word(1234567n), addr)).toBe('1234567')
    expect(decodeStatic('address', aw('a614f803b6fd780986a42c78ec9c7f77e6ded13c'), addr)).toBe('Ta614f8')
    expect(decodeStatic('bool', word(1n), addr)).toBe('true')
    expect(decodeStatic('bool', word(0n), addr)).toBe('false')
    expect(decodeStatic('int256', 'f'.repeat(64), addr)).toBe('-1')
    expect(decodeStatic('bytes4', 'deadbeef' + '0'.repeat(56), addr)).toBe('0xdeadbeef')
  })
  it('refuses dynamic types and malformed words', () => {
    expect(decodeStatic('bytes', word(0n), addr)).toBeUndefined()
    expect(decodeStatic('address[]', word(0n), addr)).toBeUndefined()
    expect(decodeStatic('uint256', 'zz', addr)).toBeUndefined()
  })
})

describe('decodeKnownCall', () => {
  const to = 'b'.repeat(40)
  it('decodes transfer', () => {
    const c = decodeKnownCall(`a9059cbb${aw(to)}${word(2_500_000n)}`, addr)
    expect(c).toMatchObject({ source: 'table', name: 'transfer', signature: 'transfer(address,uint256)' })
    expect(c.params).toEqual([
      { name: 'to', type: 'address', value: 'Tbbbbbb', address: true },
      { name: 'amount', type: 'uint256', value: '2500000' }
    ])
  })
  it('decodes approve with the maximum amount', () => {
    const c = decodeKnownCall(`0x095ea7b3${aw(to)}${'f'.repeat(64)}`, addr)
    expect(c.params[1].value).toBe(((1n << 256n) - 1n).toString())
  })
  it('does not half decode: short data and unknown selectors give raw words', () => {
    const short = decodeKnownCall(`a9059cbb${aw(to)}`, addr)
    expect(short.source).toBe('unknown')
    expect(short.params).toEqual([])
    expect(short.words).toHaveLength(1)
    const unk = decodeKnownCall(`12345678${word(5n)}`, addr)
    expect(unk).toMatchObject({ source: 'unknown', selector: '12345678' })
    expect(unk.words).toEqual([word(5n)])
  })
  it('marks dynamic parameters instead of guessing', () => {
    const c = decodeKnownCall(`38ed1739${word(100n)}${word(1n)}${word(160n)}${aw(to)}${word(9999999999n)}${word(0n)}`, addr)
    expect(c.params.map((p) => p.value)).toEqual(['100', '1', '(dynamic)', 'Tbbbbbb', '9999999999'])
  })
  it('handles call data with no arguments', () => {
    expect(decodeKnownCall('d0e30db0', addr)).toMatchObject({ source: 'table', name: 'deposit', params: [] })
  })
})

describe('events', () => {
  const T = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
  const from = 'c'.repeat(40)
  const to = 'd'.repeat(40)
  it('decodes an ERC20 Transfer (value in data)', () => {
    const e = decodeKnownEvent({ address: 'TUSDT', topics: [T, aw(from), aw(to)], data: word(42n) }, 3, addr)
    expect(e).toMatchObject({ index: 3, name: 'Transfer', source: 'table' })
    expect(e.params.map((p) => p.value)).toEqual(['Tcccccc', 'Tdddddd', '42'])
    expect(eventMovement(e)).toMatchObject({ kind: 'trc20', from: 'Tcccccc', to: 'Tdddddd', token: 'TUSDT', raw: '42', source: 'event' })
  })
  it('decodes an ERC721 Transfer (tokenId indexed, no data)', () => {
    const e = decodeKnownEvent({ address: 'TNFT', topics: [T, aw(from), aw(to), word(77n)], data: '' }, 0, addr)
    expect(eventMovement(e)).toMatchObject({ kind: 'nft', tokenId: '77', token: 'TNFT' })
  })
  it('decodes Approval and flags unlimited', () => {
    const topic = '8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
    const e = decodeKnownEvent({ address: 'TTOK', topics: [topic, aw(from), aw(to)], data: 'f'.repeat(64) }, 0, addr)
    expect(eventMovement(e)).toMatchObject({ kind: 'approval', from: 'Tcccccc', to: 'Tdddddd', unlimited: true })
    const limited = decodeKnownEvent({ address: 'TTOK', topics: [topic, aw(from), aw(to)], data: word(5n) }, 0, addr)
    expect(eventMovement(limited)?.unlimited).toBe(false)
  })
  it('decodes ApprovalForAll', () => {
    const topic = '17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31'
    const e = decodeKnownEvent({ address: 'TNFT', topics: [topic, aw(from), aw(to)], data: word(1n) }, 0, addr)
    expect(eventMovement(e)).toMatchObject({ kind: 'approval', unlimited: true })
  })
  it('keeps unknown topics raw, and rejects topic counts that do not fit', () => {
    const e = decodeKnownEvent({ address: 'TX', topics: ['11'.repeat(32)], data: 'ab' }, 1, addr)
    expect(e).toMatchObject({ source: 'unknown', topic0: '11'.repeat(32), data: 'ab', params: [] })
    expect(decodeKnownEvent({ address: 'TX', topics: [T, aw(from)], data: word(1n) }, 0, addr).source).toBe('unknown')
    expect(decodeKnownEvent({ address: 'TX', topics: [T, aw(from), aw(to)], data: '' }, 0, addr).source).toBe('unknown')
  })
  it('decodeEventSpec uses the data decoder for dynamic types', () => {
    const spec = { name: 'Msg', params: [{ name: 'who', type: 'address', indexed: true }, { name: 'text', type: 'string', indexed: false }] }
    const p = decodeEventSpec(spec, { topics: ['00'.repeat(32), aw(from)], data: 'zz' }, addr, (types) => (types[0] === 'string' ? ['hello'] : undefined))
    expect(p?.map((x) => x.value)).toEqual(['Tcccccc', 'hello'])
    expect(decodeEventSpec(spec, { topics: ['00'.repeat(32), aw(from)], data: '' }, addr)).toBeUndefined()
  })
})

describe('movements', () => {
  const call = decodeKnownCall(`a9059cbb${aw('b'.repeat(40))}${word(5n)}`, addr)
  it('derives a call movement', () => {
    expect(callMovement('Towner', 'TTOK', call)).toMatchObject({ kind: 'trc20', from: 'Towner', to: 'Tbbbbbb', raw: '5', source: 'call' })
    expect(callMovement('Towner', 'TTOK', decodeKnownCall('12345678', addr))).toBeUndefined()
    const ap = decodeKnownCall(`095ea7b3${aw('b'.repeat(40))}${'f'.repeat(64)}`, addr)
    expect(callMovement('Towner', 'TTOK', ap)).toMatchObject({ kind: 'approval', unlimited: true })
  })
  it('events win over the same call movement; a different call movement is kept', () => {
    const ev: Movement = { kind: 'trc20', from: 'Towner', to: 'Tbbbbbb', token: 'TTOK', raw: '5', source: 'event' }
    const cm = callMovement('Towner', 'TTOK', call)!
    expect(mergeMovements([], [ev], [cm], true)).toEqual([ev])
    expect(mergeMovements([], [{ ...ev, raw: '6' }], [cm], true)).toHaveLength(2)
  })
  it('a failed tx shows what it tried to do', () => {
    const cm = callMovement('Towner', 'TTOK', call)!
    expect(mergeMovements([], [], [cm], false)).toEqual([{ ...cm, failed: true }])
  })
  it('formatUnits is exact', () => {
    expect(formatUnits(1_500_000n, 6)).toBe('1.5')
    expect(formatUnits('123456789012345678901234567890', 18)).toBe('123456789012.34567890123456789')
    expect(formatUnits(5n, 0)).toBe('5')
    expect(formatUnits(-1_000_000n, 6)).toBe('-1')
  })
})

describe('lookupFindings', () => {
  const MINE = 'TMine1234567890123456789012345678'
  const FRIEND = 'TFriend0000000000000000000000ABCD'
  const base: FindingInput = {
    owner: 'TSTRANGER',
    own: [MINE],
    trusted: [FRIEND],
    paid: [],
    pastKnown: true,
    movements: [],
    contractType: 'TriggerSmart',
    success: true,
    feeTrx: 0,
    listed: [{ contract: 'TUSDTreal', symbol: 'USDT' }],
    usdt: 'TUSDTreal',
    symbols: {},
    blacklisted: []
  }
  const tr = (m: Partial<Movement>): Movement => ({ kind: 'trc20', from: 'TSTRANGER', to: MINE, token: 'TUSDTreal', raw: '1000000', decimals: 6, source: 'event', ...m })
  const rules = (i: Partial<FindingInput>) => lookupFindings({ ...base, ...i }).map((f) => f.rule)

  it('flags a lookalike of a contact, not the contact itself', () => {
    expect(rules({ movements: [tr({ from: 'TFriend1111111111111111111111ABCD' })] })).toContain('poisoning')
    expect(rules({ movements: [tr({ from: FRIEND })] })).not.toContain('poisoning')
  })
  it('flags a zero-value transfer started by a third party; high when ours is involved', () => {
    expect(lookupFindings({ ...base, movements: [tr({ raw: '0', from: MINE, to: 'TFAKE' })] })[0]).toMatchObject({ rule: 'zero-value', severity: 'high' })
    expect(lookupFindings({ ...base, movements: [tr({ raw: '0', from: 'TA', to: 'TB' })] })[0]).toMatchObject({ rule: 'zero-value', severity: 'medium' })
    expect(rules({ owner: 'TSender', movements: [tr({ raw: '0', from: 'TSender' })] })).not.toContain('zero-value')
  })
  it('flags dust only into our own address, from a never-paid sender, with history known', () => {
    const dust = tr({ raw: '10', amount: '0.00001', decimals: 6 })
    expect(rules({ movements: [dust] })).toContain('dust')
    expect(rules({ movements: [dust], pastKnown: false })).not.toContain('dust')
    expect(rules({ movements: [dust], paid: ['TSTRANGER'] })).not.toContain('dust')
    expect(rules({ movements: [{ ...dust, to: 'TWatched' }] })).not.toContain('dust')
    expect(rules({ movements: [tr({ raw: '5000000', amount: '5' })] })).not.toContain('dust')
  })
  it('flags a fake token (same symbol, other contract), not the listed one', () => {
    expect(rules({ movements: [tr({ token: 'TFAKE', symbol: 'USDT' })] })).toContain('fake-token')
    expect(rules({ movements: [tr({})] })).not.toContain('fake-token')
  })
  it('flags blacklisted USDT senders into our address only', () => {
    expect(rules({ movements: [tr({})], blacklisted: ['TSTRANGER'] })).toContain('blacklisted-sender')
    expect(rules({ movements: [tr({ to: 'TWatched' })], blacklisted: ['TSTRANGER'] })).not.toContain('blacklisted-sender')
  })
  it('rates approvals: unlimited high, unknown spender medium, trusted low, revoke none', () => {
    const ap = (m: Partial<Movement>): Movement => ({ kind: 'approval', from: MINE, to: 'TSpender', token: 'TTOK', raw: '5', unlimited: false, source: 'event', ...m })
    expect(lookupFindings({ ...base, movements: [ap({ unlimited: true })] })[0].severity).toBe('high')
    expect(lookupFindings({ ...base, movements: [ap({})] })[0].severity).toBe('medium')
    expect(lookupFindings({ ...base, movements: [ap({ to: FRIEND })] })[0].severity).toBe('low')
    expect(lookupFindings({ ...base, movements: [ap({ raw: '0' })] })).toEqual([])
  })
  it('flags permission updates and failed txs that burned TRX', () => {
    expect(lookupFindings({ ...base, owner: MINE, contractType: 'AccountPermissionUpdate' })[0]).toMatchObject({ rule: 'permission', severity: 'high' })
    expect(lookupFindings({ ...base, contractType: 'AccountPermissionUpdate' })[0].severity).toBe('medium')
    expect(rules({ success: false, feeTrx: 3 })).toContain('failed-fee')
    expect(rules({ success: false, feeTrx: 0 })).not.toContain('failed-fee')
  })
  it('sorts high first', () => {
    const f = lookupFindings({ ...base, success: false, feeTrx: 1, movements: [tr({ raw: '0', from: MINE, to: 'TFAKE' })] })
    expect(f.map((x) => x.severity)).toEqual(['high', 'low'])
  })
})
