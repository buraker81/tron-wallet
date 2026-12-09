/** Custom smart contract calls (contract tab): constant reads with decoding; the send builder lives in tron.ts. */
import { TronWeb } from 'tronweb'
import { getNetwork, toBase58, tw } from './client'
import {
  collectAddresses, formatDecoded, mapAddresses, normalizeAbi, paramType, parseTypeList, prepareCall, proxyHint,
  revertReason, typeToParam, type AbiEntry, type AbiParam, type ContractCallInput
} from '../shared/abi'
import { fresh } from './requestCache'
import type { ContractAbiResult, ContractReadResult } from '../shared/types'

/** TronWeb arguments of a call (shared by the send builder, the energy estimate and reads) */
export function callArgs(c: ContractCallInput, from: string) {
  const p = prepareCall(c)
  if (!TronWeb.isAddress(p.contract)) throw new Error(`Invalid contract address: ${p.contract}`)
  for (const { type, value } of p.params) {
    for (const a of collectAddresses(type, value)) if (!TronWeb.isAddress(a)) throw new Error(`Invalid address (checksum): ${a}`)
  }
  // TronWeb converts addresses only at the top level and in address[...]: inside tuples do it here (0x + 20 bytes)
  const params = p.params.map(({ type, value }) =>
    type.includes('(')
      ? { type, value: mapAddresses(type, value, (a) => '0x' + (TronWeb.address.toHex(a) as string).replace(/^41/, '')) }
      : { type, value }
  )
  return { prepared: p, args: [p.contract, p.signature, { callValue: p.callValueSun }, params, from] as const }
}

/** /wallet/triggerconstantcontract with the encoded call data, returning the node's answer as is */
async function rawConstantCall(t: TronWeb, args: readonly [string, string, { callValue: number }, any[], string]) {
  const { transaction } = await t.transactionBuilder.triggerSmartContract(args[0], args[1], { ...args[2], feeLimit: 1 }, args[3], args[4])
  const v = transaction.raw_data.contract[0].parameter.value as any
  return t.fullNode.request<any>(
    'wallet/triggerconstantcontract',
    { owner_address: v.owner_address, contract_address: v.contract_address, data: v.data, call_value: v.call_value ?? 0 },
    'post'
  )
}

/** Error(string) reason of a reverting call ('' when none) */
export async function callRevertReason(t: TronWeb, args: readonly [string, string, object, any[], string]): Promise<string> {
  const res: any = await rawConstantCall(t, args as any).catch(() => null)
  return res ? revertReason(res?.constant_result?.[0], res?.result?.message) : ''
}

/** ethers / TronWeb address value (0x… checksum or 41… hex) → base58 */
const addrToBase58 = (v: string) => toBase58('41' + String(v).replace(/^(0x|41)/, '').padStart(40, '0').slice(-40))

/** `outputAbi` (from a loaded ABI: names, tuple components) takes precedence over the `outputs` type list */
/** The contract tab's explicit read always asks the node (bypasses the short request cache). */
export const contractReadFresh = (c: ContractCallInput, caller: string, outputs?: string, outputAbi?: AbiParam[]): Promise<ContractReadResult> =>
  fresh(() => contractRead(c, caller, outputs, outputAbi))

/**
 * Internal check (approvals, blacklist): identical calls within a few seconds share one request, and a revert does
 * not cost two more requests to read its reason (the caller only needs ok / not ok).
 */
export const contractCheck = (c: ContractCallInput, caller: string, outputs?: string): Promise<ContractReadResult> =>
  contractRead(c, caller, outputs, undefined, false)

export async function contractRead(
  c: ContractCallInput,
  caller: string,
  outputs?: string,
  outputAbi?: AbiParam[],
  withReason = true
): Promise<ContractReadResult> {
  const t = tw()
  const { args } = callArgs(c, caller)
  let res: any
  try {
    res = await t.transactionBuilder.triggerConstantContract(...(args as any as [string, string, object, any[], string]))
  } catch (e: any) {
    const msg = String(e?.message ?? e)
    if (!/revert/i.test(msg)) throw e
    if (!withReason) return { ok: false, energyUsed: 0, raw: '', error: msg }
    // TronWeb throws away constant_result on revert: repeat the call raw to read the Error(string) reason
    res = await rawConstantCall(t, args).catch(() => ({ result: { result: false } }))
    const reason = revertReason(res?.constant_result?.[0], res?.result?.message)
    return { ok: false, energyUsed: Number(res?.energy_used ?? 0), raw: res?.constant_result?.[0] ?? '', error: reason || msg }
  }
  const raw: string = res?.constant_result?.[0] ?? ''
  const energyUsed = Number(res?.energy_used ?? 0)
  if (res?.result?.result === false || res?.result?.message) {
    return { ok: false, energyUsed, raw, error: revertReason(raw, res?.result?.message) || 'reverted' }
  }
  const out: ContractReadResult = { ok: true, energyUsed, raw }
  const params = outputAbi?.length ? outputAbi : (outputs ? parseTypeList(outputs) : []).map((x) => typeToParam(x))
  if (params.length && raw) {
    try {
      const vals: any[] = t.utils.abi.decodeParams([], params.map(paramType), '0x' + raw, false) as any
      out.decoded = params.map((p, i) => ({ ...(p.name ? { name: p.name } : {}), type: paramType(p), value: formatDecoded(p, vals[i], addrToBase58) }))
    } catch (e: any) {
      out.decodeError = String(e?.message ?? e).split('\n')[0]
    }
  }
  return out
}

// ---- ABI from chain (docs/decisions/0010-contract-abi.md) ----

const abiCache = new Map<string, ContractAbiResult>()

/** `implementation()` / `getImplementation()` of a possible proxy, base58, or undefined */
async function proxyTarget(address: string): Promise<string | undefined> {
  const t = tw()
  for (const fn of ['implementation()', 'getImplementation()']) {
    try {
      const r: any = await t.transactionBuilder.triggerConstantContract(address, fn, {}, [], address)
      const hex = String(r?.constant_result?.[0] ?? '')
      if (hex.length === 64 && /[1-9a-f]/.test(hex.slice(24))) return addrToBase58(hex.slice(24))
    } catch {
      /* function not there: try the next one */
    }
  }
  return undefined
}

/** ABI published on chain for a contract (cached per network + address), with a proxy hint */
export async function contractAbi(address: string, fresh = false): Promise<ContractAbiResult> {
  const addr = String(address ?? '').trim()
  if (!TronWeb.isAddress(addr)) throw new Error('Contract address must be a TRON address (T…)')
  const base = toBase58(addr.startsWith('T') ? addr : TronWeb.address.fromHex(addr))
  const key = `${getNetwork()}:${base}`
  const hit = abiCache.get(key)
  if (hit && !fresh) return { ...hit, cached: true }
  const res: any = await tw().fullNode.request('wallet/getcontract', { value: TronWeb.address.toHex(base) }, 'post')
  if (!res || res.Error || !res.contract_address) throw new Error('Contract does not exist on this network')
  const raw: any[] = res.abi?.entrys ?? []
  if (!raw.length) throw new Error('No ABI published for this contract: paste the ABI JSON, or use the manual form')
  let entries: AbiEntry[]
  try {
    entries = normalizeAbi(raw)
  } catch (e: any) {
    throw new Error(`Could not read the on-chain ABI: ${e.message}`)
  }
  const out: ContractAbiResult = { address: base, ...(res.name ? { name: String(res.name) } : {}), entries, cached: false }
  const hint = proxyHint(entries)
  if (hint.looksLikeProxy) out.proxy = { reason: hint.reason!, implementation: await proxyTarget(base) }
  abiCache.set(key, out)
  return out
}
