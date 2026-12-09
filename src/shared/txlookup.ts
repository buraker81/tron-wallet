/**
 * Transaction lookup (docs/decisions/0028-tx-lookup.md): pure helpers. Parsing the input, a 4-byte selector table for
 * common token methods, static ABI word decoding, event decoding (Transfer / Approval / ...), movements and findings
 * about a tx. No network, no TronWeb: addresses are converted by a function the caller passes in.
 */
import { DEFAULT_ANOMALY_PARAMS, isLookalike, SEVERITY_ORDER, type Anomaly, type AnomalyParams, type AnomalyRule, type Severity } from './anomaly'

// ---- input ----

const TXID = /^(?:0x)?([0-9a-fA-F]{64})$/

/** A txid, or a Tronscan URL with `/transaction/<txid>` (also after `#`). undefined when neither. */
export function parseTxRef(input: string): string | undefined {
  const s = String(input ?? '').trim()
  const direct = TXID.exec(s)
  if (direct) return direct[1].toLowerCase()
  if (/^https?:\/\//i.test(s)) {
    const m = /\/transaction\/(?:0x)?([0-9a-fA-F]{64})(?![0-9a-fA-F])/.exec(s)
    if (m) return m[1].toLowerCase()
  }
  return undefined
}

// ---- types ----

export type LabelKind = 'own' | 'watch-only' | 'contact' | 'token' | 'contract' | 'tag' | 'scam'

export interface PartyLabel {
  kind: LabelKind
  text: string
}

export interface DecodedParam {
  name?: string
  type: string
  value: string
  /** value is a base58 address (the UI can label it) */
  address?: boolean
}

export interface DecodedCall {
  selector: string
  /** full signature, e.g. transfer(address,uint256) */
  signature?: string
  name?: string
  /** abi = the contract's ABI, table = built-in selector table, unknown = only the 4 bytes and raw words */
  source: 'abi' | 'table' | 'unknown'
  params: DecodedParam[]
  /** raw 32-byte words when the call could not be decoded */
  words?: string[]
}

export interface EventParamSpec {
  name?: string
  type: string
  indexed: boolean
}

export interface EventSpec {
  name: string
  params: EventParamSpec[]
}

export interface DecodedEvent {
  index: number
  /** emitting contract, base58 */
  address: string
  name?: string
  source: 'table' | 'abi' | 'unknown'
  params: DecodedParam[]
  topic0?: string
  data?: string
}

export type MovementKind = 'trx' | 'trc10' | 'trc20' | 'nft' | 'approval'

/** A movement of value (or an allowance) in the tx. For approvals `from` is the owner and `to` the spender. */
export interface Movement {
  kind: MovementKind
  from: string
  to: string
  /** TRC20 / NFT contract, or TRC10 id */
  token?: string
  symbol?: string
  decimals?: number
  /** raw integer units (base 10) */
  raw?: string
  /** display amount (exact decimal string) */
  amount?: string
  tokenId?: string
  /** approval: allowance is unlimited (>= 2^128) or setApprovalForAll(true) */
  unlimited?: boolean
  source: 'tx' | 'call' | 'event' | 'internal'
  /** the tx failed: this is what the tx tried to do */
  failed?: boolean
}

// ---- number formatting ----

/** raw integer + decimals → exact decimal string without trailing zeros ("12.5") */
export function formatUnits(raw: bigint | string, decimals: number): string {
  const neg = BigInt(raw) < 0n
  const s = (neg ? -BigInt(raw) : BigInt(raw)).toString().padStart(decimals + 1, '0')
  const int = s.slice(0, s.length - decimals)
  const frac = decimals ? s.slice(-decimals).replace(/0+$/, '') : ''
  return `${neg ? '-' : ''}${int}${frac ? '.' + frac : ''}`
}

/** allowances at or above 2^128 are "unlimited" for every practical purpose (same threshold as history) */
export const isUnlimited = (raw: bigint | string): boolean => BigInt(raw) >= 2n ** 128n

// ---- static ABI words ----

const STATIC = /^(address|bool|u?int\d*|bytes\d+)$/

export const isStaticType = (type: string): boolean => STATIC.test(type)

const strip = (h: string): string => String(h ?? '').replace(/^0x/, '')

/** address from a 32-byte word (the last 20 bytes) through `addr(hex40)` */
export const wordAddress = (word: string, addr: (hex40: string) => string): string => addr(word.slice(24, 64))

/**
 * One 32-byte word as a value of a static type. undefined for dynamic types (bytes, string, arrays, tuples).
 * address → `addr(last 40 hex chars)`, uint → decimal, int → signed decimal, bool → true / false, bytesN → 0x…
 */
export function decodeStatic(type: string, word: string, addr: (hex40: string) => string): string | undefined {
  if (!isStaticType(type) || !/^[0-9a-fA-F]{64}$/.test(word)) return undefined
  if (type === 'address') return wordAddress(word, addr)
  if (type === 'bool') return BigInt('0x' + word) === 0n ? 'false' : 'true'
  if (type.startsWith('bytes')) return '0x' + word.slice(0, Number(type.slice(5)) * 2)
  const bits = Number(type.replace(/^u?int/, '')) || 256
  const v = BigInt('0x' + word)
  if (type.startsWith('uint') || type === 'uint') return v.toString()
  return (v >= 1n << BigInt(bits - 1) ? v - (1n << 256n) : v).toString()
}

const words = (hex: string): string[] => strip(hex).match(/.{1,64}/g) ?? []

// ---- selector table (4 bytes = first 4 bytes of keccak256(signature); verified by test) ----

interface KnownMethod {
  sig: string
  names?: string[]
}

export const SELECTORS: Record<string, KnownMethod> = {
  a9059cbb: { sig: 'transfer(address,uint256)', names: ['to', 'amount'] },
  '095ea7b3': { sig: 'approve(address,uint256)', names: ['spender', 'amount'] },
  '23b872dd': { sig: 'transferFrom(address,address,uint256)', names: ['from', 'to', 'amount'] },
  '39509351': { sig: 'increaseAllowance(address,uint256)', names: ['spender', 'addedValue'] },
  a457c2d7: { sig: 'decreaseAllowance(address,uint256)', names: ['spender', 'subtractedValue'] },
  d73dd623: { sig: 'increaseApproval(address,uint256)', names: ['spender', 'addedValue'] },
  '66188463': { sig: 'decreaseApproval(address,uint256)', names: ['spender', 'subtractedValue'] },
  d505accf: { sig: 'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)', names: ['owner', 'spender', 'value', 'deadline', 'v', 'r', 's'] },
  '40c10f19': { sig: 'mint(address,uint256)', names: ['to', 'amount'] },
  '42966c68': { sig: 'burn(uint256)', names: ['amount'] },
  '79cc6790': { sig: 'burnFrom(address,uint256)', names: ['from', 'amount'] },
  d0e30db0: { sig: 'deposit()' },
  '2e1a7d4d': { sig: 'withdraw(uint256)', names: ['amount'] },
  '42842e0e': { sig: 'safeTransferFrom(address,address,uint256)', names: ['from', 'to', 'tokenId'] },
  b88d4fde: { sig: 'safeTransferFrom(address,address,uint256,bytes)', names: ['from', 'to', 'tokenId', 'data'] },
  a22cb465: { sig: 'setApprovalForAll(address,bool)', names: ['operator', 'approved'] },
  '70a08231': { sig: 'balanceOf(address)', names: ['account'] },
  dd62ed3e: { sig: 'allowance(address,address)', names: ['owner', 'spender'] },
  f2fde38b: { sig: 'transferOwnership(address)', names: ['newOwner'] },
  '715018a6': { sig: 'renounceOwnership()' },
  '0ecb93c0': { sig: 'addBlackList(address)', names: ['account'] },
  e4997dc5: { sig: 'removeBlackList(address)', names: ['account'] },
  f3bdc228: { sig: 'destroyBlackFunds(address)', names: ['account'] },
  ac9650d8: { sig: 'multicall(bytes[])', names: ['data'] },
  '4e71d92d': { sig: 'claim()' },
  a694fc3a: { sig: 'stake(uint256)', names: ['amount'] },
  '2e17de78': { sig: 'unstake(uint256)', names: ['amount'] },
  '38ed1739': { sig: 'swapExactTokensForTokens(uint256,uint256,address[],address,uint256)', names: ['amountIn', 'amountOutMin', 'path', 'to', 'deadline'] },
  '7ff36ab5': { sig: 'swapExactETHForTokens(uint256,address[],address,uint256)', names: ['amountOutMin', 'path', 'to', 'deadline'] },
  '18cbafe5': { sig: 'swapExactTokensForETH(uint256,uint256,address[],address,uint256)', names: ['amountIn', 'amountOutMin', 'path', 'to', 'deadline'] },
  '3659cfe6': { sig: 'upgradeTo(address)', names: ['newImplementation'] },
  '8456cb59': { sig: 'pause()' },
  '3f4ba83a': { sig: 'unpause()' },
  '8d1fdf2f': { sig: 'freeze(address)', names: ['account'] },
  '01681a62': { sig: 'sweep(address)', names: ['token'] }
}

const splitTypes = (sig: string): string[] => {
  const inner = sig.slice(sig.indexOf('(') + 1, sig.lastIndexOf(')'))
  return inner ? inner.split(',') : []
}

/**
 * Decode call data (hex, with or without 0x) with the built-in table. Static parameters are decoded; a dynamic one
 * (bytes, arrays) is shown as "(dynamic)". A selector that is not in the table, or data too short for the types,
 * gives source 'unknown' with the raw words, never a half decode.
 */
export function decodeKnownCall(data: string, addr: (hex40: string) => string): DecodedCall {
  const hex = strip(data).toLowerCase()
  const selector = hex.slice(0, 8)
  const known = SELECTORS[selector]
  const w = words(hex.slice(8))
  if (!known) return { selector, source: 'unknown', params: [], words: w }
  const types = splitTypes(known.sig)
  if (w.length < types.length || w.some((x) => x.length !== 64)) return { selector, source: 'unknown', signature: undefined, params: [], words: w }
  const params = types.map((type, i): DecodedParam => {
    const value = decodeStatic(type, w[i], addr)
    return { ...(known.names?.[i] ? { name: known.names[i] } : {}), type, value: value ?? '(dynamic)', ...(type === 'address' ? { address: true } : {}) }
  })
  return { selector, signature: known.sig, name: known.sig.slice(0, known.sig.indexOf('(')), source: 'table', params }
}

// ---- events ----

const ev = (name: string, ...params: [string, string, boolean][]): EventSpec => ({
  name,
  params: params.map(([n, type, indexed]) => ({ name: n, type, indexed }))
})

/** topic0 (keccak256 of the event signature, no 0x) → specs; the one whose indexed count fits the topics is used */
export const EVENT_TOPICS: Record<string, EventSpec[]> = {
  ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef: [
    ev('Transfer', ['from', 'address', true], ['to', 'address', true], ['value', 'uint256', false]),
    ev('Transfer', ['from', 'address', true], ['to', 'address', true], ['tokenId', 'uint256', true])
  ],
  '8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925': [
    ev('Approval', ['owner', 'address', true], ['spender', 'address', true], ['value', 'uint256', false]),
    ev('Approval', ['owner', 'address', true], ['spender', 'address', true], ['tokenId', 'uint256', true])
  ],
  '17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31': [
    ev('ApprovalForAll', ['owner', 'address', true], ['operator', 'address', true], ['approved', 'bool', false])
  ],
  e1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c: [ev('Deposit', ['dst', 'address', true], ['wad', 'uint256', false])],
  '7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65': [ev('Withdrawal', ['src', 'address', true], ['wad', 'uint256', false])],
  '8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0': [
    ev('OwnershipTransferred', ['previousOwner', 'address', true], ['newOwner', 'address', true])
  ]
}

export interface RawLog {
  /** emitting contract, base58 (already converted) */
  address: string
  topics: string[]
  data: string
}

/**
 * Decode one log with an event spec. Indexed static parameters come from the topics; the others from the data words,
 * or through `dataDecoder` (types → values; used by the main process for dynamic types with TronWeb).
 * undefined when the topics / data do not fit the spec.
 */
export function decodeEventSpec(
  spec: EventSpec,
  log: { topics: string[]; data: string },
  addr: (hex40: string) => string,
  dataDecoder?: (types: string[], hex: string) => string[] | undefined
): DecodedParam[] | undefined {
  const topics = log.topics.map(strip)
  const indexed = spec.params.filter((p) => p.indexed)
  if (topics.length - 1 !== indexed.length) return undefined
  const data = strip(log.data)
  const rest = spec.params.filter((p) => !p.indexed)
  let dataValues: string[] | undefined
  if (rest.length) {
    if (rest.every((p) => isStaticType(p.type))) {
      const w = words(data)
      if (w.length < rest.length) return undefined
      dataValues = rest.map((p, i) => decodeStatic(p.type, w[i], addr) ?? '')
    } else {
      dataValues = dataDecoder?.(rest.map((p) => p.type), data)
      if (!dataValues) return undefined
    }
  }
  let ti = 1
  let di = 0
  const out: DecodedParam[] = []
  for (const p of spec.params) {
    let value: string | undefined
    if (p.indexed) {
      const t = topics[ti++]
      // a dynamic indexed parameter is only its hash
      value = decodeStatic(p.type, t, addr) ?? '0x' + t
    } else value = dataValues![di++]
    out.push({ ...(p.name ? { name: p.name } : {}), type: p.type, value, ...(p.type === 'address' ? { address: true } : {}) })
  }
  return out
}

/** Decode a log with the built-in topic table: the event, or undefined when topic0 is not in the table / does not fit. */
export function decodeKnownEvent(log: RawLog, index: number, addr: (hex40: string) => string): DecodedEvent {
  const topic0 = strip(log.topics[0] ?? '').toLowerCase()
  const base = { index, address: log.address, topic0: topic0 || undefined, data: strip(log.data) }
  for (const spec of EVENT_TOPICS[topic0] ?? []) {
    const params = decodeEventSpec(spec, log, addr)
    if (params) return { ...base, name: spec.name, source: 'table', params }
  }
  return { ...base, source: 'unknown', params: [] }
}

// ---- movements ----

const val = (params: DecodedParam[], name: string): string | undefined => params.find((p) => p.name === name)?.value

/** TRC20 / NFT / approval movements of a decoded known event (emitted by `event.address`). */
export function eventMovement(e: DecodedEvent): Movement | undefined {
  if (e.source !== 'table' || !e.name) return undefined
  const p = e.params
  if (e.name === 'Transfer') {
    const id = val(p, 'tokenId')
    const from = val(p, 'from')!
    const to = val(p, 'to')!
    if (id !== undefined) return { kind: 'nft', from, to, token: e.address, tokenId: id, source: 'event' }
    return { kind: 'trc20', from, to, token: e.address, raw: val(p, 'value'), source: 'event' }
  }
  if (e.name === 'Approval') {
    const raw = val(p, 'value')
    const id = val(p, 'tokenId')
    if (id !== undefined) return { kind: 'approval', from: val(p, 'owner')!, to: val(p, 'spender')!, token: e.address, tokenId: id, source: 'event' }
    return { kind: 'approval', from: val(p, 'owner')!, to: val(p, 'spender')!, token: e.address, raw, unlimited: raw ? isUnlimited(raw) : false, source: 'event' }
  }
  if (e.name === 'ApprovalForAll') {
    return { kind: 'approval', from: val(p, 'owner')!, to: val(p, 'operator')!, token: e.address, unlimited: val(p, 'approved') === 'true', source: 'event' }
  }
  return undefined
}

/** Movements implied by a decoded call (transfer / transferFrom / approve / NFT transfers / setApprovalForAll). */
export function callMovement(owner: string, contract: string, call: DecodedCall): Movement | undefined {
  if (call.source === 'unknown' || !call.name) return undefined
  const p = call.params
  const by = (i: number) => p[i]?.value
  switch (call.signature) {
    case 'transfer(address,uint256)':
      return { kind: 'trc20', from: owner, to: by(0), token: contract, raw: by(1), source: 'call' }
    case 'transferFrom(address,address,uint256)':
      return { kind: 'trc20', from: by(0), to: by(1), token: contract, raw: by(2), source: 'call' }
    case 'approve(address,uint256)':
    case 'increaseAllowance(address,uint256)':
    case 'increaseApproval(address,uint256)':
      return { kind: 'approval', from: owner, to: by(0), token: contract, raw: by(1), unlimited: isUnlimited(by(1)), source: 'call' }
    case 'safeTransferFrom(address,address,uint256)':
    case 'safeTransferFrom(address,address,uint256,bytes)':
      return { kind: 'nft', from: by(0), to: by(1), token: contract, tokenId: by(2), source: 'call' }
    case 'setApprovalForAll(address,bool)':
      return { kind: 'approval', from: owner, to: by(0), token: contract, unlimited: by(1) === 'true', source: 'call' }
    default:
      return undefined
  }
}

const moveKey = (m: Movement): string => [m.kind, m.token ?? '', m.from, m.to, m.raw ?? '', m.tokenId ?? ''].join('|')

/**
 * Combine what the tx did (events, internal / TRX moves) with what the call data says. Events are the truth of a
 * successful tx; a call movement is added only when no event shows the same thing. A failed tx has no events: the
 * call movements are what it tried to do, flagged `failed`.
 */
export function mergeMovements(direct: Movement[], events: Movement[], calls: Movement[], success: boolean): Movement[] {
  if (!success) return [...direct.map((m) => ({ ...m, failed: true })), ...calls.map((m) => ({ ...m, failed: true }))]
  const seen = new Set(events.map(moveKey))
  const extra = calls.filter((m) => !seen.has(moveKey(m)))
  return [...direct, ...events, ...extra]
}

// ---- findings ----

export interface FindingInput {
  /** tx initiator (owner_address) */
  owner: string
  /** addresses of our signable keys */
  own: string[]
  /** trusted from outside the tx: contacts + addresses we paid before */
  trusted: string[]
  /** addresses we paid before (dust rule); `pastKnown` = the cache has data for at least one of our accounts */
  paid: string[]
  pastKnown: boolean
  movements: Movement[]
  contractType: string
  success: boolean
  feeTrx: number
  /** listed tokens: contract / TRC10 id → symbol */
  listed: { contract: string; symbol: string }[]
  /** USDT contract of the network */
  usdt: string
  /** symbol per token contract / id seen in the tx (listed or read on chain) */
  symbols: Record<string, string>
  /** senders of USDT into our addresses that the contract reports blacklisted */
  blacklisted: string[]
}

export interface Finding extends Pick<Anomaly, 'rule' | 'severity' | 'message'> {
  address?: string
}

/**
 * The tx-local anomaly rules (poisoning, zero-value, dust, fake-token, blacklisted-sender, approve, permission,
 * failed-fee), worded like Insights. Pure. Sorted high first. See ADR 0028 for what is deliberately not applied.
 */
export function lookupFindings(i: FindingInput, params: AnomalyParams = DEFAULT_ANOMALY_PARAMS): Finding[] {
  const out: Finding[] = []
  const own = new Set(i.own)
  const trusted = new Set([...i.own, ...i.trusted])
  const paid = new Set(i.paid)
  const add = (rule: AnomalyRule, severity: Severity, message: string, address?: string) => out.push({ rule, severity, message, ...(address ? { address } : {}) })
  const seen = new Set<string>()
  const once = (k: string): boolean => !seen.has(k) && !!seen.add(k)
  const sym = (m: Movement) => (m.symbol ?? (m.token ? i.symbols[m.token] : undefined) ?? (m.kind === 'trx' ? 'trx' : 'token')).toLowerCase()

  const trustedList = [...trusted]
  for (const m of i.movements) {
    if (m.kind === 'approval') continue
    for (const a of [m.from, m.to]) {
      if (!a || trusted.has(a) || !once(`poison:${a}`)) continue
      const like = trustedList.find((t) => isLookalike(a, t, params.poisonPrefix, params.poisonSuffix))
      if (like) add('poisoning', 'high', `${a} is a lookalike of ${like} (same first ${params.poisonPrefix} / last ${params.poisonSuffix} characters) but a different address`, a)
    }
  }

  for (const m of i.movements) {
    if (m.kind === 'trc20' && m.raw !== undefined && BigInt(m.raw) === 0n && m.from !== i.owner && once(`zero:${m.from}:${m.to}:${m.token}`)) {
      const involved = own.has(m.from) || own.has(m.to)
      add('zero-value', involved ? 'high' : 'medium', `0-amount ${sym(m)} transfer from ${m.from} to ${m.to} started by ${i.owner}: a planted lookalike entry for the history of the receiver`, m.from)
    }
    if ((m.kind === 'trc20' || m.kind === 'trc10') && m.token && m.token !== i.usdt) {
      const s = sym(m)
      const real = i.listed.find((t) => t.symbol.toLowerCase() === s && t.contract !== m.token)
      if (real && once(`fake:${m.token}`)) add('fake-token', 'high', `"${s}" from contract ${m.token}, not the listed ${real.contract}`, m.token)
    }
    // dust: value into one of our addresses (not watch-only) from an address we never paid; needs cached history
    if (!m.failed && (m.kind === 'trx' || m.kind === 'trc20' || m.kind === 'trc10') && own.has(m.to) && !own.has(m.from) && i.pastKnown && !paid.has(m.from)) {
      const dec = m.decimals ?? (m.kind === 'trx' ? 6 : 0)
      const v = m.amount !== undefined ? Number(m.amount) : m.raw !== undefined ? Number(formatUnits(m.raw, dec)) : undefined
      const unit = sym(m)
      if (v !== undefined && v > 0 && v < (unit === 'trx' ? params.dustTrx : params.dustToken) && once(`dust:${m.from}:${m.to}:${m.token ?? ''}`)) {
        add('dust', 'low', `${v} ${unit} from ${m.from}, an address you never sent to`, m.from)
      }
    }
    if (m.kind === 'trc20' && m.token === i.usdt && own.has(m.to) && i.blacklisted.includes(m.from) && once(`bl:${m.from}`)) {
      add('blacklisted-sender', 'high', `USDT from ${m.from}, which is blacklisted by Tether: funds from it may be frozen`, m.from)
    }
    if (m.kind === 'approval' && m.token && once(`approve:${m.token}:${m.to}:${m.raw ?? ''}:${m.unlimited}`)) {
      if (m.raw !== undefined && BigInt(m.raw) === 0n && !m.unlimited) continue // revoking is good news
      const known = trusted.has(m.to)
      const what = m.tokenId !== undefined ? `token #${m.tokenId}` : m.unlimited ? 'unlimited' : 'limited'
      add('approve', m.unlimited ? 'high' : known ? 'low' : 'medium', `${what} approval for ${m.to} on ${m.token}${known ? ' (a trusted address)' : ''}`, m.to)
    }
  }

  if (i.contractType === 'AccountPermissionUpdate') {
    add('permission', own.has(i.owner) ? 'high' : 'medium', 'account permissions changed: check the owner / active keys are the right ones', i.owner)
  }
  if (!i.success && i.feeTrx > 0) add('failed-fee', 'low', `failed, ${i.feeTrx} trx burned for nothing`)
  return out.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
}

// ---- result shape (main → renderer) ----

export interface FeePart {
  key: string
  label: string
  trx: number
}

export interface TxLookup {
  txid: string
  network: string
  /** contract type without the "Contract" suffix */
  type: string
  typeLabel: string
  /** SUCCESS / REVERT / OUT_OF_ENERGY… ; PENDING while not in a block */
  result: string
  revertReason?: string
  block?: number
  time?: number
  confirmations?: number
  pending: boolean
  owner: string
  /** to / contract / receiver of the main contract call */
  to?: string
  labels: Record<string, PartyLabel>
  /** tx-level amount lines for non-transfer types (stake, vote, delegate…) */
  facts: [string, string][]
  movements: Movement[]
  call?: DecodedCall
  events: DecodedEvent[]
  fees: {
    totalTrx: number
    parts: FeePart[]
    bandwidthUsed: number
    bandwidthBurnedTrx: number
    energyUsed: number
    energyTotal: number
    energyBurnedTrx: number
    originEnergy: number
  }
  memo?: string
  permissionId: number
  signatures: number
  internal: { from: string; to: string; trx: string; note?: string }[]
  findings: Finding[]
  /** why some findings could not be checked */
  notes: string[]
  raw: { tx: unknown; info: unknown }
}
