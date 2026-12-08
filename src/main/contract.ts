/** Custom smart contract calls (contract tab): constant reads with decoding; the send builder lives in tron.ts. */
import { TronWeb } from 'tronweb'
import { toBase58, tw } from './client'
import { parseTypeList, prepareCall, revertReason, type ContractCallInput } from '../shared/abi'
import type { ContractReadResult } from '../shared/types'

/** TronWeb arguments of a call (shared by the send builder, the energy estimate and reads) */
export function callArgs(c: ContractCallInput, from: string) {
  const p = prepareCall(c)
  if (!TronWeb.isAddress(p.contract)) throw new Error(`Invalid contract address: ${p.contract}`)
  for (const { type, value } of p.params) {
    const list = type.startsWith('address') ? (Array.isArray(value) ? value : [value]) : []
    for (const a of list) if (!TronWeb.isAddress(a as string)) throw new Error(`Invalid address (checksum): ${a}`)
  }
  return { prepared: p, args: [p.contract, p.signature, { callValue: p.callValueSun }, p.params, from] as const }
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

/** decoded value → display string (addresses as base58, integers as decimal strings) */
function show(type: string, v: any): string {
  if (type.endsWith(']')) {
    const el = type.replace(/\[\d*\]$/, '')
    return JSON.stringify((Array.from(v) as any[]).map((x) => show(el, x)))
  }
  if (type === 'address') return toBase58('41' + String(v).replace(/^(0x|41)/, '').padStart(40, '0').slice(-40))
  if (typeof v === 'bigint') return v.toString()
  return String(v)
}

export async function contractRead(c: ContractCallInput, caller: string, outputs?: string): Promise<ContractReadResult> {
  const t = tw()
  const { args } = callArgs(c, caller)
  let res: any
  try {
    res = await t.transactionBuilder.triggerConstantContract(...(args as any as [string, string, object, any[], string]))
  } catch (e: any) {
    const msg = String(e?.message ?? e)
    if (!/revert/i.test(msg)) throw e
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
  const types = outputs ? parseTypeList(outputs) : []
  if (types.length && raw) {
    try {
      const vals: any[] = t.utils.abi.decodeParams([], types, '0x' + raw, false) as any
      out.decoded = types.map((type, i) => ({ type, value: show(type, vals[i]) }))
    } catch (e: any) {
      out.decodeError = String(e?.message ?? e).split('\n')[0]
    }
  }
  return out
}
