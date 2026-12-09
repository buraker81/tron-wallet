/**
 * Raw TronGrid v1 rows -> history items (fee split, direction, token amounts) and the processing context hash.
 * Shared by the main process (history.ts, txlookup) and the history engine process (ADR 0047): nothing here reads
 * keys, nodes or files. What it needs from outside (network, listed tokens, chain parameters) comes from `RowsEnv`,
 * set by the process that loads it: history.ts in main, historyWorker.ts in the engine process.
 */
import { createHash } from 'node:crypto'
import { SUN, toBase58 } from './b58'
import { NETWORKS } from './networks'
import { fromRawUnits, trc10Id } from '../shared/units'
import { ZERO_FEES, typeKey, type FeeSplit } from '../shared/txtypes'
import type { HistoryItem, HistoryKind, NetworkId, TokenConfig } from '../shared/types'

export interface RowsEnv {
  network(): NetworkId
  tokens(network: NetworkId): TokenConfig[]
  /** `wallet/getchainparameters` list of the current network ([] when unavailable) */
  chainParameters(): Promise<any[]>
}

let env: RowsEnv | undefined
export const setRowsEnv = (e: RowsEnv): void => {
  env = e
}
const E = (): RowsEnv => {
  if (!env) throw new Error('history rows: no environment set')
  return env
}

function findTrc20(network: NetworkId, contract: string): TokenConfig | undefined {
  if (!contract) return undefined
  let b58: string
  try {
    b58 = toBase58(contract)
  } catch {
    return undefined
  }
  return E()
    .tokens(network)
    .find((t) => t.type === 'trc20' && t.address === b58)
}

const findTrc10 = (network: NetworkId, id: string): TokenConfig | undefined =>
  E()
    .tokens(network)
    .find((t) => t.type === 'trc10' && t.address === id)

const dir = (me: string, from?: string, to?: string): HistoryItem['direction'] =>
  from === me && to === me ? 'self' : from === me ? 'out' : to === me ? 'in' : 'other'

const utf8 = (hex?: string) => {
  if (!hex) return undefined
  try {
    return Buffer.from(hex, 'hex').toString('utf8')
  } catch {
    return undefined
  }
}

const sun = (v: unknown) => Number(v ?? 0) / SUN
const round = (n: number) => Math.round(n * SUN) / SUN

export interface FeeParams {
  createAccount: number // bandwidth fee when creating an account (0.1 TRX)
  createNewAccount: number // system fee for a new account (1 TRX)
  memo: number
  multisig: number
  permission: number
}

const paramCache = new Map<string, { at: number; p: FeeParams }>()

/** Where the last live fee parameters survive a restart (set by the history engine, which owns the database). */
export interface FeeStore {
  load(network: string): FeeParams | undefined
  save(network: string, p: FeeParams): void
}
let feeStore: FeeStore | undefined
export const setFeeStore = (s: FeeStore): void => {
  feeStore = s
}

async function fetchFeeParams(): Promise<FeeParams | undefined> {
  const list: any[] = await E()
    .chainParameters()
    .catch(() => [])
  if (!list?.length) return undefined
  const v = (k: string, d: number) => sun(list.find((x) => x.key === k)?.value ?? d)
  return {
    createAccount: v('getCreateAccountFee', 100_000),
    createNewAccount: v('getCreateNewAccountFeeInSystemContract', 1_000_000),
    memo: v('getMemoFee', 1_000_000),
    multisig: v('getMultiSignFee', 1_000_000),
    permission: v('getUpdateAccountPermissionFee', 100_000_000)
  }
}

const refreshing = new Set<string>()

/**
 * Current fee parameters of the network. Used to explain what each burned TRX was for. Stale-while-revalidate: a
 * cached (memory, or saved by an earlier run) value is returned at once and refreshed in the background when older
 * than 10 min, so a cold load never waits for the node. Only the very first call ever waits; with no node and
 * nothing cached the long-standing defaults are used (and `processContext` reports the context as unknown).
 */
export async function feeParams(): Promise<FeeParams> {
  const net = E().network()
  let hit = paramCache.get(net)
  if (!hit) {
    const saved = feeStore?.load(net)
    if (saved) paramCache.set(net, (hit = { at: 0, p: saved }))
  }
  if (hit) {
    if (Date.now() - hit.at >= 600_000 && !refreshing.has(net)) {
      refreshing.add(net)
      void fetchFeeParams()
        .then((p) => {
          if (!p || E().network() !== net) return
          paramCache.set(net, { at: Date.now(), p })
          feeStore?.save(net, p)
        })
        .catch(() => undefined)
        .finally(() => refreshing.delete(net))
    }
    return hit.p
  }
  const p = await fetchFeeParams()
  if (p) {
    paramCache.set(net, { at: Date.now(), p })
    feeStore?.save(net, p)
    return p
  }
  return { createAccount: 0.1, createNewAccount: 1, memo: 1, multisig: 1, permission: 100 }
}

/**
 * Split a tx's burned TRX by cause. TronGrid gives total fee, net_fee (bandwidth) and energy_fee; the rest is
 * attributed from the tx itself: memo (raw_data.data), multi-signature (> 1 signature), permission update,
 * account creation (TRX transfer / AccountCreate whose remaining fee covers the system fee; its 0.1 TRX
 * bandwidth fee is moved from bandwidth to account creation). Whatever is left is "other".
 */
export function splitFees(d: any, contract: string, p: FeeParams): { fees: FeeSplit; createdAccount: boolean } {
  const fee = sun(d.ret?.[0]?.fee)
  let bandwidth = sun(d.net_fee)
  const energy = sun(d.energy_fee)
  let rest = round(fee - bandwidth - energy)
  const take = (amount: number, when: boolean) => {
    if (!when || amount <= 0 || rest + 1e-9 < amount) return 0
    rest = round(rest - amount)
    return amount
  }
  const memo = take(p.memo, !!d.raw_data?.data)
  const multisig = take(p.multisig, (d.signature?.length ?? 0) > 1)
  const permission = take(p.permission, contract === 'AccountPermissionUpdate')
  let activation = take(p.createNewAccount, contract === 'Transfer' || contract === 'AccountCreate' || contract === 'TransferAsset')
  const createdAccount = activation > 0
  if (createdAccount && Math.abs(bandwidth - p.createAccount) < 1e-9) {
    // creating an account burns getCreateAccountFee as bandwidth when the sender has no staked bandwidth
    activation = round(activation + bandwidth)
    bandwidth = 0
  }
  return {
    fees: { bandwidth, energy, activation, memo, multisig, permission, other: Math.max(0, rest) },
    createdAccount
  }
}

function fromTx(me: string, d: any, p: FeeParams): HistoryItem {
  const c = d.raw_data?.contract?.[0]
  const v = c?.parameter?.value ?? {}
  const owner = v.owner_address ? toBase58(v.owner_address) : undefined
  let to = v.to_address ? toBase58(v.to_address) : v.receiver_address ? toBase58(v.receiver_address) : undefined
  if (!to && v.account_address) to = toBase58(v.account_address) // AccountCreate
  const type = String(c?.type ?? 'Unknown').replace(/Contract$/, '')
  const { fees, createdAccount } = splitFees(d, type, p)
  const kind: HistoryKind = createdAccount || type === 'AccountCreate' ? 'account-create' : typeKey(type)
  let value: number | undefined
  let unit: string | undefined
  let amount: string | undefined
  let tokenContract: string | undefined
  if (type === 'TransferAsset') {
    const id = trc10Id(v.asset_name)
    tokenContract = id
    const tok = findTrc10(E().network(), id)
    value = fromRawUnits(BigInt(v.amount ?? 0), tok?.decimals ?? 0)
    unit = tok ? tok.symbol.toLowerCase() : 'trc10'
    if (!tok) amount = `${value} trc10 #${id}`
  } else if (v.amount !== undefined) {
    value = sun(v.amount)
    unit = 'trx'
  } else if (v.frozen_balance !== undefined) {
    value = sun(v.frozen_balance)
    unit = 'trx'
  } else if (v.unfreeze_balance !== undefined) {
    value = sun(v.unfreeze_balance)
    unit = 'trx'
  } else if (v.balance !== undefined) {
    value = sun(v.balance)
    unit = 'trx'
    amount = `${value} trx ${String(v.resource ?? 'BANDWIDTH').toLowerCase()}`
  } else if (v.votes) {
    value = v.votes.reduce((s: number, x: any) => s + x.vote_count, 0)
    unit = 'votes'
  }
  if (type === 'TriggerSmart') {
    to = v.contract_address ? toBase58(v.contract_address) : undefined
    value = undefined
    unit = undefined
    // the TRC20 feed enriches this row with the decoded token amount (merged by txid in the UI)
    if (typeof v.data === 'string' && v.data.startsWith('a9059cbb')) amount = 'token transfer'
  }
  let method: string | undefined
  let approval: HistoryItem['approval']
  if (type === 'TriggerSmart' && typeof v.data === 'string' && v.data.length >= 8) {
    method = v.data.slice(0, 8).toLowerCase()
    if (method === '095ea7b3' && v.data.length >= 136) {
      // approve(address spender, uint256 amount)
      const spender = toBase58('41' + v.data.slice(32, 72))
      const raw = BigInt('0x' + v.data.slice(72, 136))
      approval = { spender, unlimited: raw >= 2n ** 128n, amount: raw.toString() }
      tokenContract = to
      amount = approval.unlimited ? 'approve unlimited' : 'approve'
    }
  }
  if (amount === undefined && value !== undefined) amount = `${value} ${unit}`

  // txs started by someone else that list this address (votes for an SR, delegations to us…) count as incoming
  const direction = owner === me ? dir(me, owner, to) : 'in'
  const moves = type === 'Transfer' || type === 'TransferAsset'
  const sign: HistoryItem['sign'] = !moves || direction === 'self' ? 0 : direction === 'out' ? -1 : 1

  return {
    txid: d.txID,
    time: d.block_timestamp,
    type,
    kind,
    direction,
    counterparty: owner === me ? to : owner,
    amount,
    value,
    unit,
    tokenContract,
    sign,
    result: d.ret?.[0]?.contractRet ?? 'SUCCESS',
    paidByMe: owner === me,
    feeTrx: sun(d.ret?.[0]?.fee),
    fees,
    createdAccount,
    energy: Number(d.energy_usage_total ?? 0),
    bandwidth: Number(d.net_usage ?? 0),
    note: utf8(d.raw_data?.data),
    method,
    approval
  }
}

function fromTrc20(me: string, d: any): HistoryItem {
  // TronGrid's token_info, or the listed token's metadata when token_info is missing
  const net = E().network()
  const listed = findTrc20(net, d.token_info?.address)
  const dec = Number(d.token_info?.decimals ?? listed?.decimals ?? 0)
  const value = fromRawUnits(BigInt(d.value ?? '0'), dec)
  const symbol = String(d.token_info?.symbol || listed?.symbol || 'TRC20')
  const direction = dir(me, d.from, d.to)
  return {
    txid: d.transaction_id,
    time: d.block_timestamp,
    type: `${symbol} ${String(d.type ?? 'Transfer').toLowerCase()}`,
    kind: 'trc20',
    direction,
    counterparty: d.from === me ? d.to : d.from,
    amount: `${value} ${symbol.toLowerCase()}`,
    value,
    unit: symbol.toLowerCase(),
    sign: direction === 'out' ? -1 : direction === 'in' ? 1 : 0,
    tokenContract: d.token_info?.address,
    isUsdt: d.token_info?.address === NETWORKS[net].usdt,
    result: 'SUCCESS',
    // fees are on the contract call itself (the 'all' feed row with the same txid)
    paidByMe: d.from === me,
    feeTrx: 0,
    fees: { ...ZERO_FEES },
    energy: 0,
    bandwidth: 0
  }
}

export type Feed = 'all' | 'trc20' | 'usdt'

/** Rows of one TronGrid v1 page body (the `all` feed skips internal txs, which have no raw_data). */
export function parsePage(feed: Feed, text: string): { rows: any[]; fingerprint?: string } {
  const body: any = JSON.parse(text)
  if (body?.success === false) throw new Error(body?.error ?? 'History request failed')
  const rows = (body.data ?? []).filter((d: any) => feed !== 'all' || d.raw_data)
  return { rows, fingerprint: rows.length ? body.meta?.fingerprint : undefined }
}

/** Stable id of a raw row within its feed (a tx can emit several TRC20 transfers). */
export function rowUid(feed: Feed, d: any): string {
  return feed === 'all'
    ? d.txID
    : `${d.transaction_id}:${d.token_info?.address ?? ''}:${d.from}:${d.to}:${d.value}`
}

export const rowTime = (feed: Feed, d: any): number => Number(d.block_timestamp ?? 0)

/** Turn cached raw rows into history items (fee causes use the network's current fee parameters). */
export async function processRows(address: string, feed: Feed, rows: any[]): Promise<HistoryItem[]> {
  if (feed !== 'all') return rows.map((d) => fromTrc20(address, d))
  const params = await feeParams()
  return rows.map((d) => fromTx(address, d, params))
}

/**
 * Hash of every external input of `processRows` for a feed (ADR 0026): network, USDT contract, the listed tokens the
 * feed looks up (TRC10 for `all`, TRC20 otherwise) and, for `all`, the chain fee parameters. Stored items are valid
 * while it is unchanged. undefined = fee parameters unknown (offline and nothing cached): nothing may be stored.
 */
export async function processContext(feed: Feed): Promise<string | undefined> {
  const net = E().network()
  let fees: FeeParams | null = null
  if (feed === 'all') {
    await feeParams()
    const hit = paramCache.get(net)
    if (!hit) return undefined
    fees = hit.p
  }
  const type = feed === 'all' ? 'trc10' : 'trc20'
  const tokens = E()
    .tokens(net)
    .filter((t) => t.type === type)
    .map((t) => [t.address, t.symbol, t.decimals])
    .sort()
  return createHash('sha1').update(JSON.stringify([net, NETWORKS[net].usdt, tokens, fees])).digest('hex')
}
