/**
 * One native approval for a run of transfers on mainnet (ADR 0049). The renderer asks once for a set of transfers
 * (`approveTxSet`); main validates the set, shows one native dialog built from its own data, and keeps a short-lived
 * allowance. `confirmSigning` then consumes a matching item instead of opening its own dialog. Anything that does not
 * match exactly (owner, recipient, asset, amount ≤ max, unused) still gets the per-tx dialog.
 *
 * The core is pure (context passed in) so it can be unit tested; confirm.ts owns the dialog.
 */
import { randomBytes } from 'node:crypto'
import { TronWeb } from 'tronweb'
import { toRawUnits, fromRawUnits, trc10Id } from '../shared/units'
import type { NetworkId, PublicKey, TokenConfig, TxApprovalItem, TxApprovalRequest } from '../shared/types'

export const APPROVAL_TTL_MS = 30 * 60_000
export const MAX_APPROVAL_ITEMS = 1000
/** recipients that are not signable keys here are listed in full in the dialog; above this the set is refused */
export const MAX_EXTERNAL_RECIPIENTS = 20

export interface ApprovalContext {
  network: NetworkId
  /** signable keys held by this app */
  own: PublicKey[]
  tokens: TokenConfig[]
  now: number
}

interface Entry {
  from: string
  to: string
  asset: string
  max: bigint
  used: boolean
}

interface Approval {
  network: NetworkId
  expiresAt: number
  entries: Entry[]
}

const approvals = new Map<string, Approval>()

const B58 = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
const validAddress = (a: unknown): a is string => typeof a === 'string' && B58.test(a) && TronWeb.isAddress(a)

export interface PreparedApproval {
  entries: Entry[]
  title: string
  lines: string[]
}

/** Validate a request and build the dialog text. Throws with a clear message when the set is not acceptable. */
export function prepareApproval(req: TxApprovalRequest, ctx: ApprovalContext): PreparedApproval {
  const items = Array.isArray(req?.items) ? req.items : []
  if (!items.length) throw new Error('Nothing to approve')
  if (items.length > MAX_APPROVAL_ITEMS) throw new Error(`At most ${MAX_APPROVAL_ITEMS} transfers per approval`)
  const own = new Map(ctx.own.filter((k) => k.canSign).map((k) => [k.address, k]))
  const tokens = new Map(ctx.tokens.filter((t) => t.network === ctx.network).map((t) => [t.id, t]))
  const entries: Entry[] = []
  const totals = new Map<string, bigint>()
  for (const it of items as TxApprovalItem[]) {
    if (!own.has(it?.from)) throw new Error(`Sender ${String(it?.from)} is not a key this app can sign with`)
    if (!validAddress(it.to)) throw new Error(`Recipient ${String(it.to)} is not a valid address`)
    if (it.to === it.from) throw new Error('A transfer to its own sender is not allowed')
    const decimals = it.asset === 'trx' ? 6 : tokens.get(it.asset)?.decimals
    if (decimals === undefined) throw new Error(`Unknown asset ${String(it.asset)}: add the token first`)
    let max: bigint
    try {
      max = toRawUnits(String(it.amount), decimals)
    } catch {
      throw new Error(`Invalid amount ${String(it.amount)}`)
    }
    if (max <= 0n) throw new Error('Amounts must be above 0')
    entries.push({ from: it.from, to: it.to, asset: it.asset, max, used: false })
    totals.set(it.asset, (totals.get(it.asset) ?? 0n) + max)
  }

  const describe = (addrs: string[], verb: string): string[] => {
    const mine = addrs.filter((a) => own.has(a))
    const ext = addrs.filter((a) => !own.has(a))
    const out: string[] = []
    if (mine.length) {
      if (mine.length <= 5) for (const a of mine) out.push(`${verb}: ${a} (yours: #${own.get(a)!.id}${own.get(a)!.label ? ` ${own.get(a)!.label}` : ''})`)
      else {
        const groups = [...new Set(mine.map((a) => own.get(a)!.group || 'no group'))]
        out.push(`${verb}: ${mine.length} of your own addresses (group${groups.length > 1 ? 's' : ''}: ${groups.slice(0, 6).join(', ')}${groups.length > 6 ? ', …' : ''})`)
      }
    }
    for (const a of ext) out.push(`${verb}: ${a}`)
    return out
  }
  const senders = [...new Set(entries.map((e) => e.from))]
  const recipients = [...new Set(entries.map((e) => e.to))]
  const external = recipients.filter((a) => !own.has(a))
  if (external.length > MAX_EXTERNAL_RECIPIENTS) {
    throw new Error(`Too many outside recipients for one approval (${external.length}, max ${MAX_EXTERNAL_RECIPIENTS}): each transaction will ask`)
  }
  const sym = (asset: string) => (asset === 'trx' ? 'TRX' : tokens.get(asset)!.symbol)
  const dec = (asset: string) => (asset === 'trx' ? 6 : tokens.get(asset)!.decimals)
  const purpose = String(req.purpose ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 80).trim()
  const lines = [
    ...(purpose ? [`purpose: ${purpose}`] : []),
    `network: ${ctx.network}`,
    ...describe(senders, 'from'),
    ...describe(recipients, 'to'),
    `total at most: ${[...totals].map(([a, raw]) => `${fromRawUnits(raw, dec(a))} ${sym(a)}`).join(', ')}`,
    '',
    `Valid for ${APPROVAL_TTL_MS / 60_000} minutes. Each transfer can be signed once, up to its amount.`,
    'Any other transaction still asks.'
  ]
  return { entries, title: `Approve ${entries.length} transfer${entries.length === 1 ? '' : 's'}`, lines }
}

/** Keep an accepted approval. Returns its id. */
export function storeApproval(p: PreparedApproval, ctx: Pick<ApprovalContext, 'network' | 'now'>): { id: string; expiresAt: number } {
  const id = randomBytes(9).toString('base64url')
  const expiresAt = ctx.now + APPROVAL_TTL_MS
  approvals.set(id, { network: ctx.network, expiresAt, entries: p.entries })
  return { id, expiresAt }
}

export const revokeApproval = (id: string): void => void approvals.delete(id)
export const clearApprovals = (): void => approvals.clear()
export const activeApprovals = (now = Date.now()): number => [...approvals.values()].filter((a) => a.expiresAt > now).length

const toB58 = (hex: unknown): string | undefined => {
  if (typeof hex !== 'string') return undefined
  if (B58.test(hex)) return hex
  if (!/^41[0-9a-fA-F]{40}$/.test(hex)) return undefined
  try {
    return TronWeb.address.fromHex(hex)
  } catch {
    return undefined
  }
}

/** The transfer a tx makes, in approval terms, or undefined for anything that is not a plain listed-asset transfer. */
export function transferOf(tx: any, ctx: Pick<ApprovalContext, 'network' | 'tokens'>): { from: string; to: string; asset: string; raw: bigint } | undefined {
  const cs = tx?.raw_data?.contract
  if (!Array.isArray(cs) || cs.length !== 1) return undefined
  const c = cs[0]
  const v = c?.parameter?.value ?? {}
  const from = toB58(v.owner_address)
  if (!from) return undefined
  const tokens = ctx.tokens.filter((t) => t.network === ctx.network)
  try {
    if (c.type === 'TransferContract') {
      const to = toB58(v.to_address)
      return to ? { from, to, asset: 'trx', raw: BigInt(v.amount) } : undefined
    }
    if (c.type === 'TransferAssetContract') {
      const id = trc10Id(v.asset_name)
      const tok = tokens.find((t) => t.type === 'trc10' && t.address === id)
      const to = toB58(v.to_address)
      return tok && to ? { from, to, asset: tok.id, raw: BigInt(v.amount) } : undefined
    }
    if (c.type === 'TriggerSmartContract') {
      if (Number(v.call_value ?? 0) !== 0 || Number(v.call_token_value ?? 0) !== 0) return undefined
      const contract = toB58(v.contract_address)
      const tok = tokens.find((t) => t.type === 'trc20' && t.address === contract)
      const data = String(v.data ?? '')
      // transfer(address,uint256) with exactly two words of arguments
      if (!tok || data.length !== 8 + 128 || data.slice(0, 8).toLowerCase() !== 'a9059cbb') return undefined
      if (!/^0{24}$/.test(data.slice(8, 32))) return undefined
      const to = toB58('41' + data.slice(32, 72))
      return to ? { from, to, asset: tok.id, raw: BigInt('0x' + data.slice(72, 136)) } : undefined
    }
  } catch {
    return undefined
  }
  return undefined
}

/** Use one matching approval item for this tx. True when the tx is covered (and the item is now spent). */
export function consumeApproval(tx: any, ctx: Pick<ApprovalContext, 'network' | 'tokens' | 'now'>): boolean {
  let t: ReturnType<typeof transferOf>
  for (const [id, a] of approvals) {
    if (a.expiresAt <= ctx.now) {
      approvals.delete(id)
      continue
    }
    if (a.network !== ctx.network) continue
    t ??= transferOf(tx, ctx)
    if (!t) return false
    const hit = a.entries.find((e) => !e.used && e.from === t!.from && e.to === t!.to && e.asset === t!.asset && t!.raw > 0n && t!.raw <= e.max)
    if (hit) {
      hit.used = true
      if (a.entries.every((e) => e.used)) approvals.delete(id)
      return true
    }
  }
  return false
}
