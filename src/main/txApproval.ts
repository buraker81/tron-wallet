/**
 * One native approval for a run of transfers on mainnet (ADR 0049). The renderer asks once for a set of transfers
 * (`approveTxSet`); main validates the set, shows one native dialog built from its own data, and keeps a short-lived
 * allowance. `confirmSigning` then consumes a matching item instead of opening its own dialog. Anything that does not
 * match exactly (owner, recipient, asset, amount ≤ max, unused) still gets the per-tx dialog.
 *
 * ADR 0050 adds resource actions of a group sweep: `activate` (createAccount), `delegate:<energy|bandwidth>` and
 * `reclaim:<energy|bandwidth>` (amount = TRX of stake). Their receivers must be signable keys of this app, and a
 * delegation with a lock never matches.
 *
 * The core is pure (context passed in) so it can be unit tested; confirm.ts owns the dialog.
 */
import { randomBytes } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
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

/** ADR 0050 resource actions; amounts in TRX (6 decimals) */
export const RESOURCE_ASSETS = ['activate', 'delegate:energy', 'delegate:bandwidth', 'reclaim:energy', 'reclaim:bandwidth'] as const
const isResource = (a: string) => (RESOURCE_ASSETS as readonly string[]).includes(a)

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
    if (isResource(it.asset) && !own.has(it.to)) throw new Error(`Resources are only lent to your own keys: ${it.to} is not one`)
    const decimals = it.asset === 'trx' || isResource(it.asset) ? 6 : tokens.get(it.asset)?.decimals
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
  const transfers = [...totals].filter(([a]) => !isResource(a))
  const count = (a: string) => entries.filter((e) => e.asset === a).length
  const stake = (kind: 'energy' | 'bandwidth') => {
    const lent = entries.filter((e) => e.asset === `delegate:${kind}`)
    if (!lent.length) return []
    const most = lent.reduce((m, e) => (e.max > m ? e.max : m), 0n)
    return [`lends staked ${kind}: ${lent.length} time${lent.length === 1 ? '' : 's'}, at most ${fromRawUnits(most, 6)} TRX of stake each, no lock, reclaimed after use`]
  }
  const external = recipients.filter((a) => !own.has(a))
  if (external.length > MAX_EXTERNAL_RECIPIENTS) {
    throw new Error(`Too many outside recipients for one approval (${external.length}, max ${MAX_EXTERNAL_RECIPIENTS}): each transaction will ask`)
  }
  const sym = (asset: string) => (asset === 'trx' ? 'TRX' : tokens.get(asset)!.symbol)
  const dec = (asset: string) => (asset === 'trx' || isResource(asset) ? 6 : tokens.get(asset)!.decimals)
  const purpose = String(req.purpose ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 80).trim()
  const lines = [
    ...(purpose ? [`purpose: ${purpose}`] : []),
    `network: ${ctx.network}`,
    ...describe(senders, 'from'),
    ...describe(recipients, 'to'),
    ...(transfers.length ? [`total at most: ${transfers.map(([a, raw]) => `${fromRawUnits(raw, dec(a))} ${sym(a)}`).join(', ')}`] : []),
    ...(count('activate') ? [`activates ${count('activate')} of your addresses (1 TRX fee each)`] : []),
    ...stake('energy'),
    ...stake('bandwidth'),
    '',
    `Valid for ${APPROVAL_TTL_MS / 60_000} minutes. Each transfer can be signed once, up to its amount.`,
    'Any other transaction still asks.'
  ]
  return { entries, title: `Approve ${entries.length} transaction${entries.length === 1 ? '' : 's'}`, lines }
}

/** Keep an accepted approval. Returns its id. */
export function storeApproval(p: PreparedApproval, ctx: Pick<ApprovalContext, 'network' | 'now'>): { id: string; expiresAt: number } {
  const id = randomBytes(9).toString('base64url')
  const expiresAt = ctx.now + APPROVAL_TTL_MS
  approvals.set(id, { network: ctx.network, expiresAt, entries: p.entries })
  return { id, expiresAt }
}

export const revokeApproval = (id: string): void => void approvals.delete(id)
export const clearApprovals = (): void => {
  approvals.clear()
  standing.clear()
}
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

/**
 * What a tx does in approval terms: a plain listed-asset transfer, or an ADR 0050 resource action (activate,
 * delegate / reclaim without lock). Undefined for anything else.
 */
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
    if (c.type === 'AccountCreateContract') {
      const to = toB58(v.account_address)
      return to ? { from, to, asset: 'activate', raw: 0n } : undefined
    }
    if (c.type === 'DelegateResourceContract' || c.type === 'UnDelegateResourceContract') {
      if (c.type === 'DelegateResourceContract' && (v.lock === true || Number(v.lock_period ?? 0) > 0)) return undefined
      const to = toB58(v.receiver_address)
      // protobuf JSON omits the default enum value: no resource = BANDWIDTH
      const kind = v.resource === 'ENERGY' || v.resource === 1 ? 'energy' : v.resource === undefined || v.resource === 'BANDWIDTH' || v.resource === 0 ? 'bandwidth' : undefined
      if (!to || !kind) return undefined
      return { from, to, asset: `${c.type === 'DelegateResourceContract' ? 'delegate' : 'reclaim'}:${kind}`, raw: BigInt(v.balance) }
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

// ---------- standing approval of an armed auto sweeper (ADR 0052) ----------

/**
 * What an armed auto-sweep profile may sign without a dialog. Only consulted for txs signed inside the engine's
 * async context (`withStanding`): a renderer-initiated tx of the same shape still asks.
 */
export interface StandingApproval {
  network: NetworkId
  /** member addresses (signable keys of the group) */
  members: Set<string>
  destination: string
  payer: string
  /** 'trx' and / or token ids swept */
  assets: Set<string>
  /** most stake per delegation, sun */
  lendMax: bigint
  /** top-ups per UTC day, sun */
  topupPerDay: bigint
  activationsPerDay: number
  usage: { day: string; topup: bigint; activations: number }
}

const standing = new Map<string, StandingApproval>()
const standingCtx = new AsyncLocalStorage<string>()

export function storeStanding(s: Omit<StandingApproval, 'usage'>): string {
  const id = randomBytes(9).toString('base64url')
  standing.set(id, { ...s, usage: { day: '', topup: 0n, activations: 0 } })
  return id
}
export const revokeStanding = (id: string): void => void standing.delete(id)
export const hasStanding = (id: string): boolean => standing.has(id)
/** Run `fn` as the engine of a standing approval: txs signed inside may use it. */
export const withStanding = <T>(id: string, fn: () => Promise<T>): Promise<T> => standingCtx.run(id, fn)

/** Does a standing approval cover this tx? Counts top-ups and activations against the daily caps when it does. */
export function standingCovers(s: StandingApproval, t: NonNullable<ReturnType<typeof transferOf>>, now: number): boolean {
  const day = new Date(now).toISOString().slice(0, 10)
  if (s.usage.day !== day) s.usage = { day, topup: 0n, activations: 0 }
  // member → destination: the swept assets only
  if (s.members.has(t.from)) return t.to === s.destination && s.assets.has(t.asset) && t.raw > 0n
  if (t.from !== s.payer || !s.members.has(t.to)) return false
  if (t.asset === 'activate') {
    if (s.usage.activations + 1 > s.activationsPerDay) return false
    s.usage.activations++
    return true
  }
  if (t.asset === 'delegate:energy' || t.asset === 'delegate:bandwidth') return t.raw > 0n && t.raw <= s.lendMax
  // reclaims only when this approval could lend at all
  if (t.asset === 'reclaim:energy' || t.asset === 'reclaim:bandwidth') return t.raw > 0n && s.lendMax > 0n
  if (t.asset === 'trx') {
    if (t.raw <= 0n || s.usage.topup + t.raw > s.topupPerDay) return false
    s.usage.topup += t.raw
    return true
  }
  return false
}

/** Use one matching approval item for this tx. True when the tx is covered (and the item is now spent). */
export function consumeApproval(tx: any, ctx: Pick<ApprovalContext, 'network' | 'tokens' | 'now'>): boolean {
  let t: ReturnType<typeof transferOf>
  const sid = standingCtx.getStore()
  const st = sid ? standing.get(sid) : undefined
  if (st && st.network === ctx.network) {
    t = transferOf(tx, ctx)
    if (t && standingCovers(st, t, ctx.now)) return true
  }
  for (const [id, a] of approvals) {
    if (a.expiresAt <= ctx.now) {
      approvals.delete(id)
      continue
    }
    if (a.network !== ctx.network) continue
    t ??= transferOf(tx, ctx)
    if (!t) return false
    // an activation carries no amount; everything else must move something, at most the approved amount
    const hit = a.entries.find((e) => !e.used && e.from === t!.from && e.to === t!.to && e.asset === t!.asset && (t!.asset === 'activate' || t!.raw > 0n) && t!.raw <= e.max)
    if (hit) {
      hit.used = true
      if (a.entries.every((e) => e.used)) approvals.delete(id)
      return true
    }
  }
  return false
}
