/**
 * Transaction lookup (docs/decisions/0028-tx-lookup.md): any tx of the selected network, decoded locally from
 * `gettransactionbyid` + `gettransactioninfobyid`. Read-only: no key is read, nothing is signed or broadcast.
 */
import { TronWeb } from 'tronweb'
import { SUN, getNetwork, toBase58, tw } from './client'
import { contactsFor } from './contacts'
import { contractAbi, contractRead } from './contract'
import { feeParams, splitFees } from './history'
import { pastRecipients } from './historyCache'
import { blacklistStatus, publicTags } from './intel'
import { signableKeys, watchOnlyKeys } from './key'
import { describe } from './multisig'
import { NETWORKS } from './networks'
import { findTrc10, findTrc20, tokensFor } from './tokens'
import { entrySignature, formatDecoded, paramType, revertReason, type AbiEntry } from '../shared/abi'
import { DEFAULT_ANOMALY_PARAMS } from '../shared/anomaly'
import { classifyTags } from '../shared/recipientIntel'
import { addLabel, keyText } from '../shared/labels'
import {
  callMovement, decodeEventSpec, decodeKnownCall, decodeKnownEvent, eventMovement, formatUnits, lookupFindings, mergeMovements,
  parseTxRef, type DecodedCall, type DecodedEvent, type DecodedParam, type EventSpec, type Movement, type PartyLabel, type TxLookup
} from '../shared/txlookup'
import { FEE_PARTS, typeKey, typeLabel } from '../shared/txtypes'
import { trc10Id } from '../shared/units'

const MAX_ABI_CONTRACTS = 6
const MAX_SYMBOL_READS = 8
const MAX_TAGS = 12
const MAX_BLACKLIST_CHECKS = 3

const hex40 = (h: string): string => toBase58('41' + String(h).replace(/^(0x|41)/, '').padStart(40, '0').slice(-40))
const b58 = (a: unknown): string => (typeof a === 'string' && a ? toBase58(a) : '')

/** plain text only: no control or bidi characters, capped */
// eslint-disable-next-line no-control-regex
const clean = (s: string, max = 300): string => s.replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, ' ').trim().slice(0, max)

const utf8 = (hex?: string): string | undefined => {
  if (!hex) return undefined
  try {
    return clean(Buffer.from(hex, 'hex').toString('utf8'))
  } catch {
    return undefined
  }
}

const post = (path: string, body: object): Promise<any> => tw().fullNode.request<any>(path, body, 'post')

const symbolCache = new Map<string, { symbol?: string; decimals?: number }>()

/** symbol / decimals of a TRC20: the token list first, then constant calls (cached per network + contract) */
async function tokenMeta(contract: string, caller: string, budget: { n: number }): Promise<{ symbol?: string; decimals?: number }> {
  const net = getNetwork()
  const listed = findTrc20(net, contract)
  if (listed) return { symbol: listed.symbol, decimals: listed.decimals }
  const key = `${net}:${contract}`
  const hit = symbolCache.get(key)
  if (hit) return hit
  if (budget.n >= MAX_SYMBOL_READS) return {}
  budget.n++
  const read = async (signature: string, outputs: string): Promise<string | undefined> => {
    try {
      const r = await contractRead({ contract, signature, values: [], callValue: '0', feeLimit: '100' }, caller, outputs)
      return r.ok ? r.decoded?.[0]?.value : undefined
    } catch {
      return undefined
    }
  }
  const [symbol, dec] = await Promise.all([read('symbol()', 'string'), read('decimals()', 'uint8')])
  const meta = { symbol: symbol ? clean(symbol, 20) : undefined, decimals: dec !== undefined && /^\d+$/.test(dec) ? Number(dec) : undefined }
  symbolCache.set(key, meta)
  return meta
}

interface AbiSet {
  functions: Map<string, AbiEntry>
  events: Map<string, EventSpec & { entry: AbiEntry }>
  name?: string
}

const selectorOf = (e: AbiEntry): string => TronWeb.sha3(entrySignature(e), false).replace(/^0x/, '').slice(0, 8)
const topicOf = (e: AbiEntry): string => TronWeb.sha3(entrySignature(e), false).replace(/^0x/, '')

/** functions and events of a contract's published ABI (plus its proxy implementation when known) */
async function loadAbi(address: string): Promise<AbiSet | undefined> {
  try {
    const res = await contractAbi(address)
    let entries = res.entries
    if (res.proxy?.implementation) {
      const impl = await contractAbi(res.proxy.implementation).catch(() => undefined)
      if (impl) entries = [...entries, ...impl.entries]
    }
    const functions = new Map<string, AbiEntry>()
    const events = new Map<string, EventSpec & { entry: AbiEntry }>()
    for (const e of entries) {
      try {
        if (e.type === 'function' && e.name) functions.set(selectorOf(e), e)
        else if (e.type === 'event' && e.name) {
          events.set(topicOf(e), { name: e.name, params: e.inputs.map((p) => ({ name: p.name, type: paramType(p), indexed: !!p.indexed })), entry: e })
        }
      } catch {
        /* an entry TronWeb cannot hash (odd tuple): skipped */
      }
    }
    return { functions, events, name: res.name }
  } catch {
    return undefined
  }
}

/** ABI-driven decode of call data; undefined when the selector is not in the ABI or the data does not decode */
function decodeWithAbi(abi: AbiSet, data: string, t: TronWeb): DecodedCall | undefined {
  const selector = data.slice(0, 8).toLowerCase()
  const fn = abi.functions.get(selector)
  if (!fn) return undefined
  try {
    const types = fn.inputs.map(paramType)
    const vals: any[] = types.length ? (t.utils.abi.decodeParams([], types, '0x' + data.slice(8), false) as any) : []
    return {
      selector,
      name: fn.name,
      signature: entrySignature(fn),
      source: 'abi',
      params: fn.inputs.map((p, i): DecodedParam => ({
        ...(p.name ? { name: p.name } : {}),
        type: types[i],
        value: formatDecoded(p, vals[i], hex40),
        ...(p.type === 'address' ? { address: true } : {})
      }))
    }
  } catch {
    return undefined
  }
}

function decodeEventWithAbi(abi: AbiSet, log: { address: string; topics: string[]; data: string }, index: number, t: TronWeb): DecodedEvent | undefined {
  const topic0 = log.topics[0]?.toLowerCase()
  const spec = topic0 ? abi.events.get(topic0) : undefined
  if (!spec) return undefined
  const restParams = spec.entry.inputs.filter((p) => !p.indexed)
  const params = decodeEventSpec(spec, log, hex40, (types, hex) => {
    try {
      const vals: any[] = t.utils.abi.decodeParams([], types, '0x' + hex, false) as any
      return restParams.map((p, i) => formatDecoded(p, vals[i], hex40))
    } catch {
      return undefined
    }
  })
  return params ? { index, address: log.address, name: spec.name, source: 'abi', params, topic0, data: log.data } : undefined
}

const stripPrefix = (h: string): string => String(h ?? '').replace(/^0x/, '')

export async function lookupTx(input: string): Promise<TxLookup> {
  const txid = parseTxRef(input)
  if (!txid) throw new Error('Not a transaction id: paste 64 hex characters or a Tronscan transaction link')
  const net = getNetwork()
  const t = tw()
  const [tx, info] = await Promise.all([post('wallet/gettransactionbyid', { value: txid }), post('wallet/gettransactioninfobyid', { value: txid })])
  if (!tx?.raw_data?.contract?.[0]) {
    throw new Error(`Transaction not found on ${net}. Check the network (shasta / nile / mainnet) in the header; a very new tx may need a few seconds.`)
  }
  const c = tx.raw_data.contract[0]
  const value = c.parameter?.value ?? {}
  const type = String(c.type ?? 'Unknown').replace(/Contract$/, '')
  const owner = b58(value.owner_address)
  const mined = !!info?.id
  const notes: string[] = []

  const contractRet = String(tx.ret?.[0]?.contractRet ?? (mined ? 'SUCCESS' : 'PENDING'))
  const result = mined && info.result === 'FAILED' && contractRet === 'SUCCESS' ? 'FAILED' : contractRet
  const success = result === 'SUCCESS' || (!mined && result === 'PENDING')
  const receipt = info?.receipt ?? {}
  const sun = (v: unknown) => Number(v ?? 0) / SUN

  // ---- keys / labels context ----
  const own = signableKeys()
  const watch = watchOnlyKeys()
  const contacts = contactsFor()
  const labels: Record<string, PartyLabel> = {}
  // the order does not matter: addLabel keeps the higher rank (own > contact > watch-only > token / contract > tag)
  const label = (a: string | undefined, l: PartyLabel) => addLabel(labels, a, l)
  for (const k of own) label(k.address, { kind: 'own', text: keyText(k) })
  for (const k of watch) label(k.address, { kind: 'watch-only', text: `watch-only ${keyText(k)}` })
  for (const x of contacts) label(x.address, { kind: 'contact', text: clean(x.label, 60) })
  for (const tk of tokensFor(net)) if (tk.type === 'trc20') label(tk.address, { kind: 'token', text: `${tk.symbol} token` })

  // ---- the call ----
  const to = type === 'TriggerSmart' ? b58(value.contract_address) : b58(value.to_address ?? value.receiver_address ?? value.account_address)
  const budget = { n: 0 }
  const abis = new Map<string, AbiSet | undefined>()
  const abiFor = async (a: string): Promise<AbiSet | undefined> => {
    if (abis.has(a)) return abis.get(a)
    if (abis.size >= MAX_ABI_CONTRACTS) return undefined
    const abi = await loadAbi(a)
    abis.set(a, abi)
    if (abi?.name) label(a, { kind: 'contract', text: clean(abi.name, 60) })
    return abi
  }

  let call: DecodedCall | undefined
  if (type === 'TriggerSmart' && typeof value.data === 'string' && value.data.length >= 8) {
    const abi = await abiFor(to)
    call = (abi && decodeWithAbi(abi, value.data, t)) || decodeKnownCall(value.data, hex40)
    if (call.source === 'unknown' && abi && !abi.functions.has(call.selector)) notes.push('the contract ABI has no method with this selector')
    if (call.source === 'unknown' && !abi) notes.push('no ABI published for the contract: method not decoded')
  }

  // ---- events ----
  const events: DecodedEvent[] = []
  for (const [i, l] of ((info?.log ?? []) as any[]).entries()) {
    const log = { address: hex40(l.address ?? ''), topics: ((l.topics ?? []) as string[]).map(stripPrefix), data: stripPrefix(l.data ?? '') }
    let e = decodeKnownEvent(log, i, hex40)
    if (e.source === 'unknown') {
      const abi = await abiFor(log.address)
      e = (abi && decodeEventWithAbi(abi, log, i, t)) || e
    }
    events.push(e)
  }

  // ---- movements ----
  const direct: Movement[] = []
  if (type === 'Transfer') direct.push({ kind: 'trx', from: owner, to, amount: formatUnits(BigInt(value.amount ?? 0), 6), raw: String(value.amount ?? 0), decimals: 6, symbol: 'trx', source: 'tx' })
  if (type === 'TransferAsset') {
    const id = trc10Id(value.asset_name)
    const tok = findTrc10(net, id)
    direct.push({ kind: 'trc10', from: owner, to, token: id, symbol: tok?.symbol ?? `trc10 #${id}`, decimals: tok?.decimals ?? 0, raw: String(value.amount ?? 0), amount: formatUnits(BigInt(value.amount ?? 0), tok?.decimals ?? 0), source: 'tx' })
  }
  if (type === 'TriggerSmart' && Number(value.call_value) > 0) {
    direct.push({ kind: 'trx', from: owner, to, amount: formatUnits(BigInt(value.call_value), 6), raw: String(value.call_value), decimals: 6, symbol: 'trx', source: 'tx' })
  }
  const internal: TxLookup['internal'] = []
  for (const it of (info?.internal_transactions ?? []) as any[]) {
    if (it.rejected) continue
    const sunValue = BigInt((it.callValueInfo ?? []).filter((v: any) => v.callValue !== undefined && !v.tokenId).reduce((s: number, v: any) => s + Number(v.callValue), 0))
    const from = b58(it.caller_address)
    const target = b58(it.transferTo_address)
    const note = it.note ? clean(Buffer.from(String(it.note), 'hex').toString('utf8'), 40) : undefined
    internal.push({ from, to: target, trx: formatUnits(sunValue, 6), note })
    if (sunValue > 0n) direct.push({ kind: 'trx', from, to: target, amount: formatUnits(sunValue, 6), raw: sunValue.toString(), decimals: 6, symbol: 'trx', source: 'internal' })
  }
  const eventMoves = events.map(eventMovement).filter((m): m is Movement => !!m)
  const callMoves = call && to ? [callMovement(owner, to, call)].filter((m): m is Movement => !!m) : []
  const movements = mergeMovements(direct, eventMoves, callMoves, success)

  // token metadata (symbol / decimals) for TRC20 movements, then display amounts
  const caller = own[0]?.address ?? owner
  const symbols: Record<string, string> = {}
  const tokens = [...new Set(movements.filter((m) => m.kind === 'trc20' || m.kind === 'nft' || m.kind === 'approval').map((m) => m.token).filter((x): x is string => !!x))]
  const metas = new Map<string, { symbol?: string; decimals?: number }>()
  for (const a of tokens) {
    const meta = await tokenMeta(a, caller, budget)
    metas.set(a, meta)
    if (meta.symbol) {
      symbols[a] = meta.symbol
      label(a, { kind: 'token', text: `${meta.symbol} token` })
    }
  }
  for (const m of movements) {
    if (!m.token || m.kind === 'trc10') continue
    const meta = metas.get(m.token)
    if (meta?.symbol) m.symbol = meta.symbol
    if (meta?.decimals !== undefined && m.kind !== 'nft') m.decimals = meta.decimals
    if (m.raw !== undefined && m.kind !== 'nft' && !(m.kind === 'approval' && m.unlimited)) m.amount = m.decimals !== undefined ? formatUnits(m.raw, m.decimals) : undefined
  }

  // ---- facts for other contract types ----
  const facts: [string, string][] = []
  if (type !== 'Transfer' && type !== 'TransferAsset') {
    const skip = new Set(['data', 'call', 'call args', 'token to', 'token amount'])
    for (const [k, v] of describe(value, net)) if (!skip.has(k)) facts.push([k, clean(v, 400)])
  }

  // ---- fees ----
  const params = await feeParams()
  const { fees: split } = splitFees(
    { ret: [{ fee: info?.fee ?? 0 }], net_fee: receipt.net_fee ?? 0, energy_fee: receipt.energy_fee ?? 0, raw_data: tx.raw_data, signature: tx.signature },
    type,
    params
  )
  const feeTotal = sun(info?.fee)
  const parts = FEE_PARTS.map((p) => ({ key: p.key as string, label: p.label, trx: split[p.key] })).filter((p) => p.trx > 0)

  // ---- tags (Tronscan, only when the user enabled public labels) ----
  const toTag = [owner, to, ...movements.flatMap((m) => [m.from, m.to])].filter((a, i, l) => a && TronWeb.isAddress(a) && l.indexOf(a) === i && !labels[a]).slice(0, MAX_TAGS)
  for (const a of toTag) {
    const c2 = classifyTags(await publicTags(a))
    if (c2.level !== 'none' && c2.label) label(a, { kind: c2.level === 'scam' ? 'scam' : 'tag', text: `tronscan: ${c2.label}` })
  }

  // ---- findings ----
  const past = await Promise.all(own.map((k) => pastRecipients(k.address).catch(() => ({ addresses: [] as string[], known: false }))))
  const paid = [...new Set(past.flatMap((p) => p.addresses))]
  const ownAddrs = own.map((k) => k.address)
  const usdt = NETWORKS[net].usdt
  const blacklisted: string[] = []
  let checks = 0
  for (const m of movements) {
    if (m.kind !== 'trc20' || m.token !== usdt || !ownAddrs.includes(m.to) || ownAddrs.includes(m.from) || blacklisted.includes(m.from)) continue
    if (checks++ >= MAX_BLACKLIST_CHECKS) break
    if ((await blacklistStatus(usdt, m.from, m.to)) === true) blacklisted.push(m.from)
  }
  if (!past.some((p) => p.known)) notes.push('no synced history for your accounts: the dust check was skipped and "paid before" is empty')
  const findings = lookupFindings(
    {
      owner,
      own: ownAddrs,
      trusted: [...contacts.map((x) => x.address), ...paid],
      paid,
      pastKnown: past.some((p) => p.known),
      movements,
      contractType: type,
      success,
      feeTrx: feeTotal,
      listed: tokensFor(net).map((x) => ({ contract: x.address, symbol: x.symbol })),
      usdt,
      symbols,
      blacklisted
    },
    DEFAULT_ANOMALY_PARAMS
  )

  const block = mined ? Number(info.blockNumber ?? 0) : undefined
  let confirmations: number | undefined
  if (block) {
    const head: any = await t.trx.getCurrentBlock().catch(() => undefined)
    const n = Number(head?.block_header?.raw_data?.number ?? 0)
    if (n) confirmations = Math.max(0, n - block)
  }
  const reason = !success && mined ? clean(revertReason(info.contractResult?.[0], info.resMessage)) : ''

  return {
    txid,
    network: net,
    type,
    typeLabel: typeLabel(typeKey(type)),
    result: mined ? result : 'PENDING',
    ...(reason ? { revertReason: reason } : {}),
    block,
    time: mined ? Number(info.blockTimeStamp ?? 0) || undefined : undefined,
    confirmations,
    pending: !mined,
    owner,
    ...(to ? { to } : {}),
    labels,
    facts,
    movements,
    ...(call ? { call } : {}),
    events,
    fees: {
      totalTrx: feeTotal,
      parts,
      bandwidthUsed: Number(receipt.net_usage ?? 0),
      bandwidthBurnedTrx: sun(receipt.net_fee),
      energyUsed: Number(receipt.energy_usage ?? 0),
      energyTotal: Number(receipt.energy_usage_total ?? 0),
      energyBurnedTrx: sun(receipt.energy_fee),
      originEnergy: Number(receipt.origin_energy_usage ?? 0)
    },
    memo: utf8(tx.raw_data?.data),
    permissionId: Number(c.Permission_id ?? 0),
    signatures: tx.signature?.length ?? 0,
    internal,
    findings,
    notes,
    raw: { tx, info }
  }
}
