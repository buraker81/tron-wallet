import { describe, expect, it } from 'vitest'
import {
  canonicalType,
  isSupportedType,
  paramError,
  parseParam,
  parseSignature,
  parseTypeList,
  prepareCall,
  revertReason,
  trxToSun,
  collectAddresses,
  entrySignature,
  exampleValue,
  formatDecoded,
  groupMethods,
  mapAddresses,
  normalizeAbi,
  paramType,
  proxyHint,
  typeToParam
} from '../src/shared/abi'

const ADDR = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const ADDR2 = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'

describe('parseSignature', () => {
  it('canonicalizes spaces and uint / int aliases', () => {
    expect(parseSignature(' transfer(address, uint) ')).toEqual({
      signature: 'transfer(address,uint256)',
      name: 'transfer',
      types: ['address', 'uint256']
    })
    expect(parseSignature('f(int[],uint8)').signature).toBe('f(int256[],uint8)')
    expect(parseSignature('name()').types).toEqual([])
  })

  it('rejects malformed signatures and unsupported types', () => {
    expect(() => parseSignature('transfer')).toThrow(/name\(type1,type2\)/)
    expect(() => parseSignature('1bad()')).toThrow()
    expect(() => parseSignature('f(uint7)')).toThrow(/Unsupported type: uint7/)
    expect(() => parseSignature('f(address,)')).toThrow(/Unsupported/)
    expect(() => parseSignature('f(())')).toThrow(/Unsupported/)
    expect(() => parseSignature('f((uint256,address)')).toThrow()
  })
})

describe('types', () => {
  it('canonicalType', () => {
    expect(canonicalType('uint')).toBe('uint256')
    expect(canonicalType('int[3]')).toBe('int256[3]')
    expect(canonicalType('uint8')).toBe('uint8')
  })
  it('isSupportedType', () => {
    for (const t of ['address', 'bool', 'string', 'bytes', 'bytes32', 'bytes1', 'uint8', 'int256', 'address[]', 'uint256[2]', 'address[][]', '(uint256,address)[2][]']) {
      expect(isSupportedType(t), t).toBe(true)
    }
    for (const t of ['bytes33', 'bytes0', 'uint257', 'uint0', 'foo', 'uint256[0]', '()', '(uint7)[]']) {
      expect(isSupportedType(t), t).toBe(false)
    }
  })
  it('parseTypeList', () => {
    expect(parseTypeList('')).toEqual([])
    expect(parseTypeList('uint, string ,address[]')).toEqual(['uint256', 'string', 'address[]'])
    expect(() => parseTypeList('uint256,nope')).toThrow(/nope/)
  })
})

describe('parseParam', () => {
  it('addresses: base58, 41 hex, 0x hex', () => {
    expect(parseParam('address', ` ${ADDR} `)).toBe(ADDR)
    expect(parseParam('address', '41' + 'a'.repeat(40))).toBe('41' + 'a'.repeat(40))
    expect(parseParam('address', '0x' + 'b'.repeat(40))).toBe('41' + 'b'.repeat(40))
    expect(() => parseParam('address', 'TBad')).toThrow(/not a TRON address/)
  })

  it('integers stay exact decimal strings, with range checks', () => {
    const big = '115792089237316195423570985008687907853269984665640564039457584007913129639935' // 2^256-1
    expect(parseParam('uint256', big)).toBe(big)
    expect(() => parseParam('uint256', big.slice(0, -1) + '6')).toThrow(/out of range/)
    expect(parseParam('uint256', '0xff')).toBe('255')
    expect(parseParam('uint256', '1_000_000')).toBe('1000000')
    expect(parseParam('uint8', '255')).toBe('255')
    expect(() => parseParam('uint8', '256')).toThrow(/out of range/)
    expect(() => parseParam('uint256', '-1')).toThrow(/out of range/)
    expect(parseParam('int8', '-128')).toBe('-128')
    expect(() => parseParam('int8', '128')).toThrow(/out of range/)
    expect(() => parseParam('uint256', '1.5')).toThrow(/not an integer/)
    expect(() => parseParam('uint256', '1e6')).toThrow(/not an integer/)
    expect(() => parseParam('uint256', '')).toThrow(/not an integer/)
  })

  it('bool, string, bytes', () => {
    expect(parseParam('bool', 'TRUE')).toBe(true)
    expect(parseParam('bool', '0')).toBe(false)
    expect(() => parseParam('bool', 'yes')).toThrow(/true \/ false/)
    expect(parseParam('string', ' keep spaces ')).toBe(' keep spaces ')
    expect(parseParam('bytes', '0x')).toBe('0x')
    expect(parseParam('bytes', '0xabcd')).toBe('0xabcd')
    expect(() => parseParam('bytes', '0xabc')).toThrow(/even/)
    expect(parseParam('bytes32', '0x' + 'AB'.repeat(32))).toBe('0x' + 'ab'.repeat(32))
    expect(() => parseParam('bytes32', '0x' + 'ab'.repeat(31))).toThrow(/64 hex digits/)
    expect(parseParam('bytes4', '0xa9059cbb')).toBe('0xa9059cbb')
  })

  it('arrays: comma-separated or JSON, with element validation and fixed length', () => {
    expect(parseParam('address[]', `${ADDR}, ${ADDR2}`)).toEqual([ADDR, ADDR2])
    expect(parseParam('address[]', JSON.stringify([ADDR]))).toEqual([ADDR])
    expect(parseParam('uint256[]', '[1, "2", "0x10"]')).toEqual(['1', '2', '16'])
    expect(parseParam('uint256[]', '')).toEqual([])
    expect(parseParam('string[]', '["a,b","c"]')).toEqual(['a,b', 'c'])
    expect(() => parseParam('string[]', 'a,b')).toThrow(/JSON array/)
    expect(() => parseParam('uint256[]', '1, x')).toThrow(/not an integer/)
    expect(() => parseParam('uint256[2]', '1,2,3')).toThrow(/exactly 2/)
    expect(() => parseParam('uint256[]', '[1,')).toThrow(/invalid JSON/)
  })

  it('paramError returns the message or undefined', () => {
    expect(paramError('uint256', '5')).toBeUndefined()
    expect(paramError('uint256', 'x')).toMatch(/not an integer/)
  })
})

describe('trxToSun', () => {
  it('converts without float rounding', () => {
    expect(trxToSun('1.000001')).toBe(1_000_001)
    expect(trxToSun('')).toBe(0)
    expect(trxToSun('100')).toBe(100_000_000)
    expect(() => trxToSun('0.0000001', 'call value')).toThrow(/call value/)
    expect(() => trxToSun('abc')).toThrow(/not a TRX amount/)
    expect(() => trxToSun('99999999999999')).toThrow(/too large/)
  })
})

describe('prepareCall', () => {
  const base = { contract: ADDR2, signature: 'transfer(address,uint)', values: [ADDR, '29000000'], callValue: '', feeLimit: '' }

  it('produces TronWeb arguments', () => {
    expect(prepareCall(base)).toEqual({
      contract: ADDR2,
      signature: 'transfer(address,uint256)',
      params: [
        { type: 'address', value: ADDR },
        { type: 'uint256', value: '29000000' }
      ],
      callValueSun: 0,
      feeLimitSun: 100_000_000
    })
    expect(prepareCall({ ...base, callValue: '1.5', feeLimit: '20' })).toMatchObject({ callValueSun: 1_500_000, feeLimitSun: 20_000_000 })
  })

  it('reports the failing field', () => {
    expect(() => prepareCall({ ...base, contract: 'T123' })).toThrow(/Contract address/)
    expect(() => prepareCall({ ...base, values: [ADDR] })).toThrow(/takes 2 parameters, got 1/)
    expect(() => prepareCall({ ...base, values: [ADDR, '-5'] })).toThrow(/parameter 2: uint256/)
    expect(() => prepareCall({ ...base, feeLimit: '0' })).toThrow(/fee limit/)
  })
})

describe('revertReason', () => {
  it('decodes Error(string)', () => {
    const raw =
      '08c379a0' +
      '0000000000000000000000000000000000000000000000000000000000000020' +
      '000000000000000000000000000000000000000000000000000000000000001e' +
      '536166654d6174683a207375627472616374696f6e206f766572666c6f770000'
    expect(revertReason(raw)).toBe('SafeMath: subtraction overflow')
  })
  it('panic codes and node messages', () => {
    expect(revertReason('4e487b71' + '11'.padStart(64, '0'))).toBe('panic 0x11')
    expect(revertReason('', Buffer.from('REVERT opcode executed').toString('hex'))).toBe('REVERT opcode executed')
    expect(revertReason('')).toBe('')
  })
})

describe('tuples and nested arrays (W10)', () => {
  it('parses tuple signatures canonically', () => {
    const p = parseSignature('swap( tuple(address, uint)[] , (uint8,bytes)[2], uint[][] )')
    expect(p.signature).toBe('swap((address,uint256)[],(uint8,bytes)[2],uint256[][])')
    expect(p.types).toEqual(['(address,uint256)[]', '(uint8,bytes)[2]', 'uint256[][]'])
    expect(parseTypeList('((uint8,bool),string)')).toEqual(['((uint8,bool),string)'])
  })

  it('parses a tuple from JSON', () => {
    expect(parseParam('(address,uint256)', `["${ADDR}","1000"]`)).toEqual([ADDR, '1000'])
    expect(parseParam('(address,uint256)[]', `[["${ADDR}",1],["${ADDR2}","2"]]`)).toEqual([
      [ADDR, '1'],
      [ADDR2, '2']
    ])
    expect(parseParam('(bool,(uint8,string))', '[true,[3,"x"]]')).toEqual([true, ['3', 'x']])
  })

  it('parses nested and fixed arrays', () => {
    expect(parseParam('uint256[][]', '[[1,2],[3]]')).toEqual([['1', '2'], ['3']])
    expect(parseParam('uint8[2][]', '[[1,2],[3,4]]')).toEqual([['1', '2'], ['3', '4']])
    expect(parseParam('uint8[]', '1, 2')).toEqual(['1', '2'])
  })

  it('reports errors with a path', () => {
    expect(paramError('uint8[2][]', '[[1,2],[3]]')).toMatch(/needs exactly 2 items, got 1/)
    expect(paramError('(address,uint256)[]', `[["${ADDR}","1"],["${ADDR}","-1"]]`)).toMatch(/value\[1\]\.1: uint256: -1 is out of range/)
    expect(paramError('(address,uint256)', `["${ADDR}"]`)).toMatch(/needs 2 fields, got 1/)
    expect(paramError('(address,uint256)', '1,2')).toMatch(/enter JSON/)
    expect(paramError('uint256[][]', '[1,2]')).toMatch(/expected an array/)
    expect(paramError('(uint8)', '[1.5]')).toMatch(/string for numbers/)
    expect(paramError('uint256[][]', `[[${'1,'.repeat(1000)}1]]`)).toMatch(/more than 1000/)
  })

  it('accepts objects when the ABI names the components', () => {
    const comps = [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' }
    ]
    expect(parseParam('(address,uint256)[]', `[{"to":"${ADDR}","amount":"5"}]`, { type: 'tuple[]', components: comps })).toEqual([[ADDR, '5']])
    expect(paramError('(address,uint256)', `{"to":"${ADDR}"}`, { type: 'tuple', components: comps })).toMatch(/missing field amount/)
  })

  it('maps and collects nested addresses', () => {
    const v = parseParam('(address,uint256)[]', `[["${ADDR}","1"],["${ADDR2}","2"]]`)
    expect(collectAddresses('(address,uint256)[]', v)).toEqual([ADDR, ADDR2])
    expect(mapAddresses('(address,uint256)[]', v, (a) => a.toLowerCase())).toEqual([
      [ADDR.toLowerCase(), '1'],
      [ADDR2.toLowerCase(), '2']
    ])
    expect(mapAddresses('uint256[]', ['1'], () => 'x')).toEqual(['1'])
  })

  it('prepareCall carries tuple types', () => {
    const c = prepareCall({ contract: ADDR2, signature: 'f((address,uint)[])', values: [`[["${ADDR}",1]]`], callValue: '', feeLimit: '' })
    expect(c.signature).toBe('f((address,uint256)[])')
    expect(c.params).toEqual([{ type: '(address,uint256)[]', value: [[ADDR, '1']] }])
  })

  it('exampleValue', () => {
    expect(exampleValue('(address,uint256)[]')).toBe('[["T…","1"]]')
    expect(exampleValue('uint8[2]')).toBe('["1","1"]')
  })
})

describe('abi entries', () => {
  const tronAbi = {
    entrys: [
      { type: 'Constructor', inputs: [] },
      { type: 'Function', name: 'balanceOf', constant: true, stateMutability: 'View', inputs: [{ name: 'who', type: 'address' }], outputs: [{ type: 'uint256' }] },
      { type: 'Function', name: 'decimals', constant: true, inputs: [], outputs: [{ type: 'uint8' }] },
      {
        type: 'Function', name: 'multi', stateMutability: 'Payable',
        inputs: [
          { name: 'items', type: 'tuple[]', components: [{ name: 'to', type: 'address' }, { name: 'n', type: 'uint' }] },
          { name: 'tid', type: 'trcToken' }
        ],
        outputs: []
      },
      { type: 'Function', name: 'multi', stateMutability: 'Nonpayable', inputs: [], outputs: [] },
      { type: 'Event', name: 'Transfer', inputs: [{ name: 'from', type: 'address', indexed: true }] },
      { type: 'Fallback', stateMutability: 'Payable' }
    ]
  }

  it('normalizes TRON entries and accepts wrapped artifacts', () => {
    const e = normalizeAbi(tronAbi)
    expect(e.map((x) => x.type)).toEqual(['constructor', 'function', 'function', 'function', 'function', 'event', 'fallback'])
    expect(e[1].stateMutability).toBe('view')
    expect(e[2].stateMutability).toBe('view')
    expect(e[3].stateMutability).toBe('payable')
    expect(normalizeAbi({ abi: tronAbi.entrys })).toHaveLength(7)
    expect(normalizeAbi(JSON.stringify(tronAbi.entrys))).toHaveLength(7)
    expect(() => normalizeAbi('nope')).toThrow(/valid JSON/)
    expect(() => normalizeAbi({ a: 1 })).toThrow(/array/)
    expect(() => normalizeAbi([])).toThrow(/no entries/)
  })

  it('builds signatures with tuples and groups methods', () => {
    const e = normalizeAbi(tronAbi)
    expect(entrySignature(e[3])).toBe('multi((address,uint256)[],uint256)')
    expect(paramType({ type: 'tuple[2][]', components: [{ type: 'bool' }] })).toBe('(bool)[2][]')
    expect(() => paramType({ type: 'tuple' })).toThrow(/components/)
    const g = groupMethods(e)
    expect(g.read.map(entrySignature)).toEqual(['balanceOf(address)', 'decimals()'])
    expect(g.write.map(entrySignature)).toEqual(['multi((address,uint256)[],uint256)', 'multi()'])
    expect(g.other).toBe(3)
  })

  it('detects proxies', () => {
    expect(proxyHint(normalizeAbi(tronAbi)).looksLikeProxy).toBe(false)
    const fn = (name: string) => ({ type: 'function', name, inputs: [], outputs: [] })
    expect(proxyHint(normalizeAbi([fn('implementation'), fn('upgradeTo')])).looksLikeProxy).toBe(true)
    expect(proxyHint(normalizeAbi([{ type: 'fallback' }, { type: 'event', name: 'Upgraded' }])).looksLikeProxy).toBe(true)
    expect(proxyHint(normalizeAbi([{ type: 'event', name: 'X' }])).looksLikeProxy).toBe(false)
  })
})

describe('formatDecoded', () => {
  const addr = (a: string) => `T(${a})`
  it('formats scalars, arrays and named tuples', () => {
    expect(formatDecoded({ type: 'uint256' }, 5n, addr)).toBe('5')
    expect(formatDecoded({ type: 'address' }, '0xab', addr)).toBe('T(0xab)')
    expect(formatDecoded({ type: 'uint8[]' }, [1n, 2n], addr)).toBe('["1","2"]')
    const p = typeToParam('(address,uint256)[]')
    p.components![0].name = 'to'
    expect(formatDecoded(p, [['0x1', 7n]], addr)).toBe('[{"to":"T(0x1)","_1":"7"}]')
    const t = { type: 'tuple', components: [{ name: 'ok', type: 'bool' }, { name: 'v', type: 'string' }] }
    expect(formatDecoded(t, [true, 'hi'], addr)).toBe('{"ok":"true","v":"hi"}')
  })
})
