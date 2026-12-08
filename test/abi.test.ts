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
  trxToSun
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
    expect(() => parseSignature('f((uint256,address))')).toThrow(/Tuple/)
    expect(() => parseSignature('f(uint256[][])')).toThrow(/Unsupported/)
  })
})

describe('types', () => {
  it('canonicalType', () => {
    expect(canonicalType('uint')).toBe('uint256')
    expect(canonicalType('int[3]')).toBe('int256[3]')
    expect(canonicalType('uint8')).toBe('uint8')
  })
  it('isSupportedType', () => {
    for (const t of ['address', 'bool', 'string', 'bytes', 'bytes32', 'bytes1', 'uint8', 'int256', 'address[]', 'uint256[2]']) {
      expect(isSupportedType(t), t).toBe(true)
    }
    for (const t of ['bytes33', 'bytes0', 'uint257', 'uint0', 'foo', 'uint256[0]', 'address[][]']) {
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
