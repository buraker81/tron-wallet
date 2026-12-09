/**
 * Text of the native confirmation dialog, built from the unsigned tx as main built it (never from renderer input).
 * Pure apart from token metadata lookups; the dialog itself is in confirm.ts.
 */
import { SUN, toBase58 } from './client'
import { findTrc10, findTrc20 } from './tokens'
import { fromRawUnits, trc10Id } from '../shared/units'
import type { NetworkId } from '../shared/types'

/** Contract types that move value or change who controls an account. Everything else signs without a dialog. */
const GATED = new Set(['TransferContract', 'TransferAssetContract', 'TriggerSmartContract', 'AccountPermissionUpdateContract'])

export interface ConfirmInfo {
  title: string
  lines: string[]
}

const isHex = (v: unknown): v is string => typeof v === 'string' && /^41[0-9a-fA-F]{40}$/.test(v)
const addr = (v: unknown): string => (isHex(v) ? toBase58(v) : String(v ?? '?'))
const UNLIMITED = 2n ** 255n

/** Decoded call data of a TRC20-style call, or undefined when the selector is not transfer / approve. */
function tokenCall(data: string | undefined): { fn: 'transfer' | 'approve'; to: string; raw: bigint } | undefined {
  if (!data || data.length < 136) return undefined
  const sel = data.slice(0, 8).toLowerCase()
  const fn = sel === 'a9059cbb' ? 'transfer' : sel === '095ea7b3' ? 'approve' : undefined
  if (!fn) return undefined
  return { fn, to: toBase58('41' + data.slice(32, 72)), raw: BigInt('0x' + data.slice(72, 136)) }
}

/** Returns undefined when this network / contract type needs no dialog (testnets, stake, vote, ...). */
export function confirmInfo(tx: any, network: NetworkId): ConfirmInfo | undefined {
  if (network !== 'mainnet') return undefined
  const c = tx?.raw_data?.contract?.[0]
  if (!c || !GATED.has(c.type)) return undefined
  const v = c.parameter?.value ?? {}
  const lines = [`network: ${network}`, `from: ${addr(v.owner_address)}`]
  let title = c.type
  if (c.type === 'TransferContract') {
    title = 'Send TRX'
    lines.push(`to: ${addr(v.to_address)}`, `amount: ${Number(v.amount) / SUN} TRX`)
  } else if (c.type === 'TransferAssetContract') {
    title = 'Send TRC10 token'
    const id = trc10Id(v.asset_name)
    const tok = findTrc10(network, id)
    lines.push(`to: ${addr(v.to_address)}`)
    lines.push(
      tok
        ? `amount: ${fromRawUnits(BigInt(v.amount), tok.decimals)} ${tok.symbol} (trc10 #${id})`
        : `amount: ${v.amount} raw units of trc10 #${id} (token not in the list)`
    )
  } else if (c.type === 'TriggerSmartContract') {
    const token = findTrc20(network, v.contract_address)
    const call = tokenCall(v.data)
    lines.push(`contract: ${addr(v.contract_address)}${token ? ` (${token.symbol})` : ''}`)
    if (call) {
      const amount = token
        ? `${fromRawUnits(call.raw, token.decimals)} ${token.symbol}`
        : `${call.raw} raw units (token not in the list)`
      if (call.fn === 'transfer') {
        title = 'Send TRC20 token'
        lines.push(`to: ${call.to}`, `amount: ${amount}`)
      } else {
        title = 'Approve token spending'
        lines.push(`spender: ${call.to}`, `allowance: ${call.raw >= UNLIMITED ? 'UNLIMITED' : amount}`)
      }
    } else {
      title = 'Contract call'
      const data = String(v.data ?? '')
      lines.push(`selector: ${data ? '0x' + data.slice(0, 8) : '(none)'}`, `data: ${data.length / 2} bytes`)
    }
    if (Number(v.call_value) > 0) lines.push(`TRX sent with call: ${Number(v.call_value) / SUN}`)
  } else {
    title = 'Update account permissions'
    const fmt = (p: any) =>
      `${p?.permission_name ?? '?'}: threshold ${p?.threshold ?? '?'}, keys ${(p?.keys ?? [])
        .map((k: any) => `${addr(k.address)} (w${k.weight})`)
        .join(', ')}`
    if (v.owner) lines.push(`owner: ${fmt(v.owner)}`)
    if (v.witness) lines.push(`witness: ${fmt(v.witness)}`)
    for (const a of v.actives ?? []) lines.push(`active: ${fmt(a)}`)
    lines.push('A wrong owner permission can lock you out of the account for good.')
  }
  return { title, lines }
}
