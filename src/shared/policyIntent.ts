/** Reads what a built tx moves (W32, ADR 0030). Pure: token metadata and address conversion are passed in. */
import { trc10Id } from './units'
import type { Intent, Move } from './policies'

export interface IntentEnv {
  /** hex (41…) → base58 */
  toBase58: (hex: string) => string
  trc20: (contractHex: string) => { symbol: string; decimals: number } | undefined
  trc10: (id: string) => { symbol: string; decimals: number } | undefined
}

const isHex = (v: unknown): v is string => typeof v === 'string' && /^41[0-9a-fA-F]{40}$/.test(v)
const SEL_TRANSFER = 'a9059cbb'
const SEL_APPROVE = '095ea7b3'
const SEL_SAFE_TRANSFER_FROM = '42842e0e'

/** Moves of a tx. Contract types that move no value give an empty list. */
export function intentFromTx(tx: any, env: IntentEnv): Intent {
  const c = tx?.raw_data?.contract?.[0]
  const v = c?.parameter?.value ?? {}
  const moves: Move[] = []
  const to = isHex(v.to_address) ? env.toBase58(v.to_address) : undefined
  if (c?.type === 'TransferContract') {
    moves.push({ kind: 'trx', unit: 'TRX', symbol: 'TRX', decimals: 6, raw: BigInt(v.amount ?? 0), to })
  } else if (c?.type === 'TransferAssetContract') {
    const id = trc10Id(v.asset_name)
    const tok = env.trc10(id)
    moves.push({ kind: 'trc10', unit: `trc10:${id}`, symbol: tok?.symbol ?? `trc10 #${id}`, decimals: tok?.decimals ?? 0, raw: BigInt(v.amount ?? 0), to })
  } else if (c?.type === 'TriggerSmartContract' && isHex(v.contract_address)) {
    const contract = env.toBase58(v.contract_address)
    const data = String(v.data ?? '').toLowerCase()
    const sel = data.slice(0, 8)
    const word = (i: number) => data.slice(8 + i * 64, 8 + (i + 1) * 64)
    const argAddr = (i: number) => (word(i).length === 64 ? env.toBase58('41' + word(i).slice(24)) : undefined)
    const tok = env.trc20(v.contract_address)
    const callValue = Number(v.call_value) > 0 ? BigInt(v.call_value) : 0n
    if (callValue > 0n) moves.push({ kind: 'call', unit: 'TRX', symbol: 'TRX', decimals: 6, raw: callValue, to: contract })
    if (sel === SEL_TRANSFER && data.length >= 136) {
      moves.push({ kind: 'trc20', unit: `trc20:${contract}`, symbol: tok?.symbol ?? `${contract.slice(0, 6)}…`, decimals: tok?.decimals ?? 0, raw: BigInt('0x' + word(1)), to: argAddr(0) })
    } else if (sel === SEL_APPROVE && data.length >= 136) {
      moves.push({ kind: 'approve', unit: `trc20:${contract}`, symbol: tok?.symbol ?? 'token', decimals: tok?.decimals ?? 0, raw: null, to: argAddr(0) })
    } else if (sel === SEL_SAFE_TRANSFER_FROM && data.length >= 200) {
      moves.push({ kind: 'nft', unit: `nft:${contract}`, symbol: 'nft', decimals: 0, raw: null, to: argAddr(1) })
    } else if (callValue === 0n) {
      moves.push({ kind: 'call', unit: `call:${contract}`, symbol: 'call', decimals: 0, raw: null, to: contract })
    }
  }
  return { moves }
}
