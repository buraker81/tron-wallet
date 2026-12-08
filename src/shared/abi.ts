/**
 * Pure helpers for custom contract calls: parse a function signature, validate / normalize parameter values
 * typed as strings in the UI, convert TRX amounts. Big numbers stay decimal strings (no float).
 */
import { toRawUnits } from './units'

export interface ParsedSignature {
  /** canonical form passed to TronWeb, e.g. transfer(address,uint256) */
  signature: string
  name: string
  types: string[]
}

export interface CallParam {
  type: string
  value: unknown
}

const BASE58_ADDR = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
const HEX_ADDR = /^41[0-9a-fA-F]{40}$/

/** "uint" → "uint256", "int" → "int256" (canonical names are what the selector is hashed from) */
export function canonicalType(type: string): string {
  const m = /^(u?int)(\[.*)?$/.exec(type)
  return m ? `${m[1]}256${m[2] ?? ''}` : type
}

/** split a comma-separated type list ("uint256, string") into canonical types; empty string → [] */
export function parseTypeList(list: string): string[] {
  const s = list.replace(/\s+/g, '')
  if (!s) return []
  if (/[()]/.test(s)) throw new Error('Tuple types are not supported')
  const types = s.split(',').map(canonicalType)
  for (const t of types) if (!isSupportedType(t)) throw new Error(`Unsupported type: ${t || '(empty)'}`)
  return types
}

/** "transfer(address, uint)" → { signature: "transfer(address,uint256)", name, types } */
export function parseSignature(sig: string): ParsedSignature {
  const s = sig.replace(/\s+/g, '')
  const m = /^([A-Za-z_$][A-Za-z0-9_$]*)\((.*)\)$/.exec(s)
  if (!m) throw new Error('Signature must look like name(type1,type2)')
  const types = parseTypeList(m[2])
  return { signature: `${m[1]}(${types.join(',')})`, name: m[1], types }
}

const ELEMENT = /^(address|bool|string|bytes([1-9]|[12][0-9]|3[0-2])?|u?int(8|16|24|32|40|48|56|64|72|80|88|96|104|112|120|128|136|144|152|160|168|176|184|192|200|208|216|224|232|240|248|256))$/

/** element types plus one array dimension (T[] or T[k]) */
export function isSupportedType(type: string): boolean {
  const m = /^([a-z0-9]+)(\[(\d*)\])?$/.exec(type)
  return !!m && ELEMENT.test(m[1]) && (m[3] === undefined || m[3] === '' || Number(m[3]) > 0)
}

function parseInteger(type: string, raw: string): string {
  const m = /^(u?)int(\d+)$/.exec(type)!
  const unsigned = m[1] === 'u'
  const bits = BigInt(m[2])
  const s = raw.trim().replace(/_/g, '')
  let v: bigint
  if (/^-?\d+$/.test(s)) v = BigInt(s)
  else if (/^0x[0-9a-fA-F]+$/.test(s)) v = BigInt(s)
  else throw new Error(`${type}: "${raw}" is not an integer (decimal or 0x hex)`)
  const min = unsigned ? 0n : -(1n << (bits - 1n))
  const max = unsigned ? (1n << bits) - 1n : (1n << (bits - 1n)) - 1n
  if (v < min || v > max) throw new Error(`${type}: ${s} is out of range`)
  return v.toString()
}

function parseElement(type: string, raw: string): unknown {
  const s = raw.trim()
  if (type === 'address') {
    if (BASE58_ADDR.test(s) || HEX_ADDR.test(s)) return s
    if (/^0x[0-9a-fA-F]{40}$/.test(s)) return '41' + s.slice(2)
    throw new Error(`address: "${raw}" is not a TRON address (T… or 41… hex)`)
  }
  if (type === 'bool') {
    if (/^(true|1)$/i.test(s)) return true
    if (/^(false|0)$/i.test(s)) return false
    throw new Error(`bool: "${raw}" must be true / false`)
  }
  if (type === 'string') return raw
  if (/^u?int\d+$/.test(type)) return parseInteger(type, s)
  if (type === 'bytes') {
    if (/^0x([0-9a-fA-F]{2})*$/.test(s)) return s
    throw new Error(`bytes: "${raw}" must be 0x followed by an even number of hex digits`)
  }
  const n = Number(/^bytes(\d+)$/.exec(type)![1])
  if (new RegExp(`^0x[0-9a-fA-F]{${n * 2}}$`).test(s)) return s.toLowerCase()
  throw new Error(`${type}: must be 0x followed by exactly ${n * 2} hex digits`)
}

/** array input: a JSON array, or a comma-separated list (not for string[]) */
function splitArray(type: string, raw: string): string[] {
  const s = raw.trim()
  if (s.startsWith('[')) {
    let arr: unknown
    try {
      arr = JSON.parse(s)
    } catch {
      throw new Error(`${type}: invalid JSON array`)
    }
    if (!Array.isArray(arr)) throw new Error(`${type}: expected an array`)
    return arr.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))
  }
  if (!s) return []
  if (type.startsWith('string[')) throw new Error(`${type}: use a JSON array, e.g. ["a","b"]`)
  return s.split(',').map((x) => x.trim())
}

/** Validate and normalize one value typed in the UI. Throws a readable error. */
export function parseParam(type: string, raw: string): unknown {
  if (!isSupportedType(type)) throw new Error(`Unsupported type: ${type}`)
  const m = /^([a-z0-9]+)\[(\d*)\]$/.exec(type)
  if (!m) return parseElement(type, raw)
  const items = splitArray(type, raw)
  if (m[2] && items.length !== Number(m[2])) throw new Error(`${type}: needs exactly ${m[2]} items, got ${items.length}`)
  return items.map((x) => parseElement(m[1], x))
}

/** error message for one value, or undefined when valid */
export function paramError(type: string, raw: string): string | undefined {
  try {
    parseParam(type, raw)
    return undefined
  } catch (e: any) {
    return e.message
  }
}

/** TRX decimal string → sun as a number (call value, fee limit) */
export function trxToSun(trx: string, label = 'amount'): number {
  const s = String(trx ?? '').trim() || '0'
  let raw: bigint
  try {
    raw = toRawUnits(s, 6)
  } catch {
    throw new Error(`${label}: "${trx}" is not a TRX amount (max 6 decimals)`)
  }
  if (raw > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${label}: too large`)
  return Number(raw)
}

/** A custom contract call as typed in the contract tab. All values are strings. */
export interface ContractCallInput {
  contract: string
  /** e.g. transfer(address,uint256) */
  signature: string
  /** one value per type in the signature */
  values: string[]
  /** TRX sent with the call (payable functions), decimal string */
  callValue: string
  /** max TRX burned for energy (send mode), decimal string */
  feeLimit: string
}

export interface PreparedCall {
  contract: string
  signature: string
  params: CallParam[]
  callValueSun: number
  feeLimitSun: number
}

/** Validate everything and produce TronWeb arguments. Throws the first error. */
export function prepareCall(c: ContractCallInput): PreparedCall {
  const contract = String(c.contract ?? '').trim()
  if (!BASE58_ADDR.test(contract) && !HEX_ADDR.test(contract)) throw new Error('Contract address must be a TRON address (T…)')
  const sig = parseSignature(c.signature)
  const values = c.values ?? []
  if (values.length !== sig.types.length) {
    throw new Error(`${sig.signature} takes ${sig.types.length} parameters, got ${values.length}`)
  }
  const params = sig.types.map((type, i) => {
    try {
      return { type, value: parseParam(type, values[i]) }
    } catch (e: any) {
      throw new Error(`parameter ${i + 1}: ${e.message}`)
    }
  })
  const callValueSun = trxToSun(c.callValue, 'call value')
  const feeLimitSun = trxToSun(c.feeLimit || '100', 'fee limit')
  if (feeLimitSun <= 0) throw new Error('fee limit must be above 0')
  return { contract, signature: sig.signature, params, callValueSun, feeLimitSun }
}

/** Revert reason from a constant call result: Error(string) payload, or the node's hex message. */
export function revertReason(constantResult?: string, messageHex?: string): string {
  const r = (constantResult ?? '').replace(/^0x/, '')
  if (r.startsWith('08c379a0') && r.length >= 8 + 128) {
    const len = Number(BigInt('0x' + r.slice(8 + 64, 8 + 128)))
    const hex = r.slice(8 + 128, 8 + 128 + len * 2)
    return hexToUtf8(hex)
  }
  if (r.startsWith('4e487b71') && r.length >= 8 + 64) return `panic 0x${BigInt('0x' + r.slice(8, 72)).toString(16)}`
  return messageHex ? hexToUtf8(messageHex) : ''
}

function hexToUtf8(hex: string): string {
  const bytes = new Uint8Array((hex.match(/../g) ?? []).map((h) => parseInt(h, 16)))
  return new TextDecoder().decode(bytes)
}
