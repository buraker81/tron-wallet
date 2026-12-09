/**
 * Pure helpers for custom contract calls: parse a function signature (tuples and nested arrays included), validate /
 * normalize parameter values typed as strings in the UI, read ABI entries, format decoded outputs, convert TRX amounts.
 * Big numbers stay decimal strings (no float). See docs/decisions/0010-contract-abi.md.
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

const MAX_DEPTH = 8
const MAX_ITEMS = 1000

/** parsed type: an elementary name or tuple components (as type strings), plus array dimensions (null = dynamic) */
export interface TypeNode {
  base: string
  components?: string[]
  dims: (number | null)[]
}

/** split at top-level commas ("a,(b,c)[],d" → ["a","(b,c)[]","d"]); throws on unbalanced parentheses */
export function splitTop(list: string): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of list) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (depth < 0) throw new Error('Unbalanced parentheses in type list')
    if (ch === ',' && depth === 0) {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  if (depth !== 0) throw new Error('Unbalanced parentheses in type list')
  out.push(cur)
  return out
}

/** parse one type ("uint256[2][]", "(address,uint256)[]", "tuple(address,uint8)[]"); undefined when malformed */
export function parseTypeNode(type: string): TypeNode | undefined {
  let t = type.replace(/\s+/g, '')
  if (t.startsWith('tuple(')) t = t.slice(5)
  let base: string
  let rest: string
  let components: string[] | undefined
  if (t.startsWith('(')) {
    let depth = 0
    let close = -1
    for (let i = 0; i < t.length; i++) {
      if (t[i] === '(') depth++
      else if (t[i] === ')' && --depth === 0) {
        close = i
        break
      }
    }
    if (close < 0) return undefined
    const inner = t.slice(1, close)
    try {
      components = inner === '' ? [] : splitTop(inner)
    } catch {
      return undefined
    }
    base = ''
    rest = t.slice(close + 1)
  } else {
    const m = /^([A-Za-z0-9]+)((?:\[\d*\])*)$/.exec(t)
    if (!m) return undefined
    base = m[1]
    rest = m[2]
  }
  const dims: (number | null)[] = []
  for (const d of rest.matchAll(/\[(\d*)\]/g)) dims.push(d[1] === '' ? null : Number(d[1]))
  if (rest !== dimsSuffix(dims)) return undefined
  return { base, components, dims }
}

function dimsSuffix(dims: (number | null)[]): string {
  return dims.map((d) => `[${d ?? ''}]`).join('')
}

/** "uint" → "uint256", "int" → "int256", "tuple(...)" → "(...)", recursively (canonical names are what the selector is hashed from) */
export function canonicalType(type: string): string {
  const n = parseTypeNode(type)
  if (!n) return type
  if (n.components) return `(${n.components.map(canonicalType).join(',')})${dimsSuffix(n.dims)}`
  const base = /^u?int$/.test(n.base) ? n.base + '256' : n.base
  return base + dimsSuffix(n.dims)
}

/** split a comma-separated type list ("uint256, string, (address,uint8)[]") into canonical types; empty string → [] */
export function parseTypeList(list: string): string[] {
  const s = list.replace(/\s+/g, '')
  if (!s) return []
  const types = splitTop(s).map(canonicalType)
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

/** elementary types and tuples, with any number of array dimensions (T[] or T[k]) */
export function isSupportedType(type: string, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false
  const n = parseTypeNode(type)
  if (!n || n.dims.some((d) => d !== null && d <= 0)) return false
  if (n.components) return n.components.length > 0 && n.components.every((c) => isSupportedType(c, depth + 1))
  return ELEMENT.test(n.base)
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

/** 1-D array of an elementary type: a JSON array, or a comma-separated list (not for string[]) */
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

/** ABI parameter as in a JSON ABI: tuples have type "tuple" / "tuple[]" and components */
export interface AbiParam {
  name?: string
  type: string
  components?: AbiParam[]
  /** event parameters only (kept so logs can be decoded) */
  indexed?: boolean
}

function leaf(type: string, v: unknown, path: string): unknown {
  let raw: string
  if (typeof v === 'string') raw = v
  else if (typeof v === 'boolean') raw = String(v)
  else if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error(`${path}: use a string for numbers above 2^53 or with decimals`)
    raw = String(v)
  } else throw new Error(`${path}: expected a ${type} value, got ${v === null ? 'null' : Array.isArray(v) ? 'an array' : typeof v}`)
  try {
    return parseElement(type, raw)
  } catch (e: any) {
    throw new Error(`${path}: ${e.message}`)
  }
}

const dropDim = (type: string) => type.replace(/\[\d*\]$/, '')

/** recursive JSON value → normalized value; `spec` (optional) lets tuples be given as {name: value} objects */
function parseValue(type: string, v: unknown, path: string, spec: AbiParam | undefined, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new Error(`${path}: nested too deep`)
  const n = parseTypeNode(type)!
  if (n.dims.length) {
    const size = n.dims[n.dims.length - 1]
    if (!Array.isArray(v)) throw new Error(`${path}: expected an array for ${type}`)
    if (size !== null && v.length !== size) throw new Error(`${path}: ${type} needs exactly ${size} items, got ${v.length}`)
    if (v.length > MAX_ITEMS) throw new Error(`${path}: more than ${MAX_ITEMS} items`)
    const itemSpec = spec ? { ...spec, type: dropDim(spec.type) } : undefined
    return v.map((x, i) => parseValue(dropDim(type), x, `${path}[${i}]`, itemSpec, depth + 1))
  }
  if (n.components) {
    let arr: unknown[]
    if (Array.isArray(v)) arr = v
    else if (v && typeof v === 'object' && spec?.components?.length && spec.components.every((c) => c.name)) {
      const obj = v as Record<string, unknown>
      const missing = spec.components.filter((c) => !(c.name! in obj)).map((c) => c.name)
      if (missing.length) throw new Error(`${path}: missing field ${missing.join(', ')}`)
      arr = spec.components.map((c) => obj[c.name!])
    } else throw new Error(`${path}: expected an array with ${n.components.length} fields (${type})`)
    if (arr.length !== n.components.length) throw new Error(`${path}: ${type} needs ${n.components.length} fields, got ${arr.length}`)
    return arr.map((x, i) => {
      const c = spec?.components?.[i]
      return parseValue(n.components![i], x, c?.name ? `${path}.${c.name}` : `${path}.${i}`, c, depth + 1)
    })
  }
  return leaf(type, v, path)
}

/**
 * Validate and normalize one value typed in the UI. Throws a readable error.
 * Elementary: as typed. 1-D elementary arrays: comma-separated or JSON. Tuples and 2+ dimensions: JSON only.
 * Addresses stay as typed (T… / 41…); inside tuples `mapAddresses` converts them before encoding.
 */
export function parseParam(type: string, raw: string, spec?: AbiParam): unknown {
  if (!isSupportedType(type)) throw new Error(`Unsupported type: ${type}`)
  const n = parseTypeNode(type)!
  if (!n.dims.length && !n.components) return parseElement(type, raw)
  if (n.dims.length === 1 && !n.components) {
    const items = splitArray(type, raw)
    const size = n.dims[0]
    if (size && items.length !== size) throw new Error(`${type}: needs exactly ${size} items, got ${items.length}`)
    return items.map((x) => parseElement(n.base, x))
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    throw new Error(`${type}: enter JSON, e.g. ${exampleValue(type)}`)
  }
  return parseValue(type, json, 'value', spec, 0)
}

/** a short example of the JSON input of a type, used as a placeholder */
export function exampleValue(type: string, depth = 0): string {
  const n = parseTypeNode(type)
  if (!n || depth > 3) return '…'
  let out: string
  if (n.components) out = `[${n.components.map((c) => exampleValue(c, depth + 1)).join(',')}]`
  else if (n.base === 'address') out = '"T…"'
  else if (n.base === 'bool') out = 'true'
  else if (n.base === 'string') out = '"text"'
  else if (n.base.startsWith('bytes')) out = '"0x…"'
  else out = '"1"'
  for (const size of n.dims) out = `[${size && size <= 2 ? Array(size).fill(out).join(',') : out}]`
  return out
}

/** error message for one value, or undefined when valid */
export function paramError(type: string, raw: string, spec?: AbiParam): string | undefined {
  try {
    parseParam(type, raw, spec)
    return undefined
  } catch (e: any) {
    return e.message
  }
}

/** apply `fn` to every address inside a value of `type` (used for addresses nested in tuples) */
export function mapAddresses(type: string, value: unknown, fn: (address: string) => string): unknown {
  const n = parseTypeNode(type)
  if (!n) return value
  if (n.dims.length) return (value as unknown[]).map((x) => mapAddresses(dropDim(type), x, fn))
  if (n.components) return (value as unknown[]).map((x, i) => mapAddresses(n.components![i], x, fn))
  return n.base === 'address' ? fn(value as string) : value
}

/** every address string in a value (to validate checksums) */
export function collectAddresses(type: string, value: unknown): string[] {
  const out: string[] = []
  mapAddresses(type, value, (a) => (out.push(a), a))
  return out
}

/** type string → AbiParam ("(address,uint8)[]" → tuple[] with components) */
export function typeToParam(type: string, name?: string): AbiParam {
  const n = parseTypeNode(type)
  if (!n || !n.components) return { ...(name ? { name } : {}), type: canonicalType(type) }
  return { ...(name ? { name } : {}), type: 'tuple' + dimsSuffix(n.dims), components: n.components.map((c) => typeToParam(c)) }
}

// ---------------------------------------------------------------------------------------------------------------
// ABI entries (from getContract or pasted JSON)

export interface AbiEntry {
  type: 'function' | 'event' | 'constructor' | 'fallback' | 'receive' | 'error'
  name?: string
  inputs: AbiParam[]
  outputs: AbiParam[]
  stateMutability: 'view' | 'pure' | 'nonpayable' | 'payable'
}

/** canonical type string of an ABI parameter (tuples in parentheses, trcToken as uint256) */
export function paramType(p: AbiParam): string {
  const t = String(p.type ?? '')
  if (t.startsWith('tuple')) {
    if (!p.components?.length) throw new Error(`tuple parameter ${p.name ?? ''} has no components`)
    return `(${p.components.map(paramType).join(',')})${t.slice(5)}`
  }
  return canonicalType(t.replace(/trcToken/g, 'uint256'))
}

const normParam = (p: any): AbiParam => ({
  ...(p?.name ? { name: String(p.name) } : {}),
  type: String(p?.type ?? ''),
  ...(p?.indexed === true ? { indexed: true } : {}),
  ...(Array.isArray(p?.components) ? { components: p.components.map(normParam) } : {})
})

/**
 * Normalize an ABI: a JSON array, or an object holding it (`abi`, `entrys`, `abi.entrys`; solc / TronBox artifacts).
 * TRON entries have capitalized types and `constant` / `payable` flags instead of `stateMutability`.
 */
export function normalizeAbi(input: unknown): AbiEntry[] {
  let x: any = input
  if (typeof x === 'string') {
    try {
      x = JSON.parse(x)
    } catch {
      throw new Error('ABI is not valid JSON')
    }
  }
  if (x && !Array.isArray(x)) x = x.entrys ?? x.abi?.entrys ?? x.abi ?? x
  if (x && !Array.isArray(x) && Array.isArray(x.entrys)) x = x.entrys
  if (!Array.isArray(x)) throw new Error('ABI must be a JSON array of entries (or an object with "abi")')
  const kinds = ['function', 'event', 'constructor', 'fallback', 'receive', 'error']
  const out: AbiEntry[] = []
  for (const e of x) {
    const type = String(e?.type ?? 'function').toLowerCase()
    if (!kinds.includes(type)) continue
    let sm = String(e?.stateMutability ?? '').toLowerCase()
    if (!['view', 'pure', 'nonpayable', 'payable'].includes(sm)) sm = e?.constant ? 'view' : e?.payable ? 'payable' : 'nonpayable'
    const entry: AbiEntry = {
      type: type as AbiEntry['type'],
      ...(e?.name ? { name: String(e.name) } : {}),
      inputs: (e?.inputs ?? []).map(normParam),
      outputs: (e?.outputs ?? []).map(normParam),
      stateMutability: sm as AbiEntry['stateMutability']
    }
    if (type === 'function' && !entry.name) throw new Error('ABI function without a name')
    out.push(entry)
  }
  if (!out.length) throw new Error('ABI has no entries')
  return out
}

/** transfer(address,uint256), tuples as (…) */
export const entrySignature = (e: AbiEntry): string => `${e.name}(${e.inputs.map(paramType).join(',')})`

export const isReadEntry = (e: AbiEntry): boolean => e.stateMutability === 'view' || e.stateMutability === 'pure'

/** functions grouped for the method picker (sorted by name, then signature) */
export function groupMethods(entries: AbiEntry[]): { read: AbiEntry[]; write: AbiEntry[]; other: number } {
  const fns = entries.filter((e) => e.type === 'function')
  const cmp = (a: AbiEntry, b: AbiEntry) => a.name!.localeCompare(b.name!) || entrySignature(a).localeCompare(entrySignature(b))
  return {
    read: fns.filter(isReadEntry).sort(cmp),
    write: fns.filter((e) => !isReadEntry(e)).sort(cmp),
    other: entries.length - fns.length
  }
}

const PROXY_FUNCTIONS = new Set([
  'implementation', 'getimplementation', '_implementation', 'upgradeto', 'upgradetoandcall', 'admin', 'changeadmin',
  'proxyadmin', 'proxiableuuid', 'mastercopy'
])

/** heuristic: only proxy-surface functions (or none at all with a fallback) → probably a proxy */
export function proxyHint(entries: AbiEntry[]): { looksLikeProxy: boolean; reason?: string } {
  const fns = entries.filter((e) => e.type === 'function')
  const hasFallback = entries.some((e) => e.type === 'fallback' || e.type === 'receive')
  if (!fns.length) return hasFallback ? { looksLikeProxy: true, reason: 'the ABI has no functions, only a fallback' } : { looksLikeProxy: false }
  if (fns.every((e) => PROXY_FUNCTIONS.has(e.name!.toLowerCase()))) {
    return { looksLikeProxy: true, reason: `the ABI only has proxy functions (${fns.map((e) => e.name).join(', ')})` }
  }
  return { looksLikeProxy: false }
}

// ---------------------------------------------------------------------------------------------------------------
// decoded output

/**
 * Decoded value → display string. Integers decimal, addresses via `addr` (base58), arrays as JSON, tuples as JSON
 * objects keyed by component name (index when unnamed). Scalars are returned without quotes.
 */
export function formatDecoded(param: AbiParam, v: unknown, addr: (a: string) => string): string {
  const plain = toPlain(param, v, addr)
  return typeof plain === 'string' ? plain : JSON.stringify(plain)
}

function toPlain(param: AbiParam, v: unknown, addr: (a: string) => string): unknown {
  const type = param.type
  if (/\[\d*\]$/.test(type)) {
    const item: AbiParam = { ...param, type: dropDim(type) }
    return Array.from(v as ArrayLike<unknown>).map((x) => toPlain(item, x, addr))
  }
  if (type.startsWith('tuple')) {
    const list = Array.from(v as ArrayLike<unknown>)
    return Object.fromEntries((param.components ?? []).map((c, i) => [c.name || `_${i}`, toPlain(c, list[i], addr)]))
  }
  if (type === 'address') return addr(String(v))
  if (typeof v === 'bigint') return v.toString()
  return String(v)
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
  /** e.g. transfer(address,uint256); tuples as (address,uint256)[] */
  signature: string
  /** one value per type in the signature (tuples / nested arrays as JSON) */
  values: string[]
  /** TRX sent with the call (payable functions), decimal string */
  callValue: string
  /** max TRX burned for energy (send mode), decimal string */
  feeLimit: string
  /** ABI inputs of the picked method (names; lets tuples be typed as {name: value} objects) */
  inputs?: AbiParam[]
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
      return { type, value: parseParam(type, values[i], c.inputs?.[i]) }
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
