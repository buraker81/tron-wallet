/**
 * Signing pipeline shared by every action, plus multisig helpers.
 *
 *   build (unsigned) → note (raw_data.data) → extend expiration → check signers → sign → weigh
 *   → broadcast when the permission threshold is reached, otherwise return the partially signed tx.
 *
 * Partially signed transactions are plain TRON transaction JSON, so they can be passed around,
 * signed elsewhere (TronWeb, wallet-cli) and brought back.
 */
import { markSent } from './sentTxs'
import { enforceTx, recordTxSpend } from './policies'
import { confirmSigning } from './confirm'
import { TronWeb, utils } from 'tronweb'
import { getAddress, getKey, listKeys } from './key'
import { signOnDevice } from './ledger'
import { pickSigners } from '../shared/signers'
import { SUN, getNetwork, nodeMessage, toBase58, tw } from './client'
import { findTrc10, findTrc20 } from './tokens'
import { fromRawUnits, trc10Id } from '../shared/units'
import { isOffline } from './offlineGuard'
import { fresh } from './requestCache'
import { inboxRecord, inboxRemove, inboxUpdateIfPresent } from './inbox'
import type { NetworkId, TxOptions, TxResult, TxSummary } from '../shared/types'

const MAX_EXPIRE_MIN = 24 * 60 - 1
const txCheck: (tx: any) => boolean = (utils as any).transaction.txCheck

// ---------- prepare ----------

/** Adds the note and extends the expiration. Both change the txID, so they must happen before signing. */
export async function prepare(t: TronWeb, tx: any, opts?: TxOptions): Promise<any> {
  // TronWeb's local alteration leaves `signature: undefined` behind, which makes the next
  // alteration think the tx is signed. Drop the empty key after each step.
  const clean = (x: any) => {
    if (x.signature === undefined) delete x.signature
    return x
  }
  if (opts?.note?.trim()) {
    tx = clean(await t.transactionBuilder.addUpdateData(tx, opts.note.trim(), 'utf8', { txLocal: true }))
  }
  const minutes = Math.min(opts?.expireMinutes ?? 0, MAX_EXPIRE_MIN)
  if (minutes > 1) {
    const extraSeconds = Math.floor((tx.raw_data.timestamp + minutes * 60_000 - tx.raw_data.expiration) / 1000)
    if (extraSeconds > 0) tx = clean(await t.transactionBuilder.extendExpiration(tx, extraSeconds, { txLocal: true }))
  }
  return tx
}

// ---------- weight ----------

async function signWeight(t: TronWeb, tx: any): Promise<any> {
  const w: any = await t.trx.getSignWeight(tx)
  const code = w?.result?.code
  if (code && code !== 'ENOUGH_PERMISSION' && code !== 'NOT_ENOUGH_PERMISSION') {
    throw new Error(`${code}: ${w.result.message ?? 'permission check failed'}`)
  }
  return w
}

const lower = (a: string) => TronWeb.address.toHex(a).toLowerCase()

/**
 * Sign `tx` with each key id after checking it belongs to the tx's permission and has not signed yet.
 * Pass `w` (a getSignWeight result for this tx) to avoid fetching it again.
 * Returns the signed tx and the weight it has now.
 */
async function signWith(
  t: TronWeb,
  tx: any,
  signerIds: number[],
  w?: any
): Promise<{ tx: any; weight: number; threshold: number }> {
  if (signerIds.length === 0) throw new Error('Pick at least one signer')
  w ??= await signWeight(t, tx)
  const permKeys = new Map<string, number>(
    (w.permission?.keys ?? []).map((k: any) => [String(k.address).toLowerCase(), Number(k.weight)])
  )
  const approved = new Set<string>((w.approved_list ?? []).map((a: string) => String(a).toLowerCase()))
  const permName = w.permission?.permission_name ?? `id ${tx.raw_data.contract[0].Permission_id ?? 0}`
  let weight = Number(w.current_weight ?? 0)
  for (const id of signerIds) {
    const ledger = listKeys().find((k) => k.id === id && k.source === 'ledger' && k.ledger)
    const key = ledger ? { address: ledger.address, privateKey: '' } : getKey(id)
    const hex = lower(key.address)
    if (!permKeys.has(hex)) throw new Error(`#${id} ${key.address} is not a key of permission "${permName}"`)
    if (approved.has(hex)) continue // same key listed twice (keys.json + vault), or already signed
    if (ledger) {
      const sig = await signOnDevice(tx, ledger.address, ledger.ledger!.path)
      tx = { ...tx, signature: [...(tx.signature ?? []), sig] }
    } else tx = await t.trx.sign(tx, key.privateKey, false, true)
    approved.add(hex)
    weight += permKeys.get(hex)!
  }
  return { tx, weight, threshold: Number(w.permission?.threshold ?? 1) }
}

async function broadcast(t: TronWeb, tx: any): Promise<TxResult> {
  markSent(tx.txID) // live alerts: a tx this app sends is not "sent outside this app"
  const res: any = await t.trx.sendRawTransaction(tx)
  const txid = res?.txid ?? res?.transaction?.txID ?? tx.txID
  if (res?.result) recordTxSpend(tx) // daily spending limit (W32)
  return res?.result ? { txid, ok: true } : { txid, ok: false, message: nodeMessage(res, 'Broadcast failed') }
}

/** Partially signed: hand the tx back so more signatures can be added in sign-tx. */
function pendingResult(tx: any, weight: number, threshold: number): TxResult {
  return {
    txid: tx.txID,
    ok: false,
    message: `signed ${weight}/${threshold}, needs more signatures`,
    pending: { json: JSON.stringify(tx), txid: tx.txID, weight, threshold }
  }
}

// ---------- entry point used by every action ----------

/**
 * Build a tx for account `id` (may be watch-only), then sign with `opts.signers` (default: the account's own key).
 * Simple case (own key, no permission id) skips the weight lookup and broadcasts directly.
 */
export const execute = (id: number, build: (t: TronWeb, owner: string) => Promise<any>, opts?: TxOptions): Promise<TxResult> =>
  fresh(() => executeUncached(id, build, opts)) // signing never reads from the request cache (ADR 0043)

async function executeUncached(
  id: number,
  build: (t: TronWeb, owner: string) => Promise<any>,
  opts?: TxOptions
): Promise<TxResult> {
  const t = tw()
  const owner = getAddress(id)
  let tx = await build(t, owner)
  tx = await prepare(t, tx, opts)
  await enforceTx(tx) // spending policy (W32): before the native dialog and any signature
  await confirmSigning(tx, getNetwork())
  // one permission lookup serves signer choice, signer checks and the weight
  const w = await signWeight(t, tx).catch((e: Error) => {
    if (/does not exist/i.test(e.message)) {
      throw new Error(`Account ${owner} is not activated yet (no TRX received). Fund it first.`)
    }
    throw e
  })
  const signers = opts?.signers?.length ? [...new Set(opts.signers)] : autoSigners(w, id)
  const signed = await signWith(t, tx, signers, w)
  if (signed.weight >= signed.threshold) return broadcast(t, signed.tx)
  await inboxRecord(signed.tx, 'run').catch(() => {}) // a failing inbox never hides the signed tx
  return pendingResult(signed.tx, signed.weight, signed.threshold)
}

/**
 * No signers chosen: use the keys this app holds for the tx's permission (owner unless a permission id is set).
 * This covers accounts whose owner was moved to another key, and multisig accounts where we hold several keys.
 */
/** Signer ids a tx would use (explicit or automatic). Used by the fee estimate. */
export async function signersFor(t: TronWeb, tx: any, id: number, opts?: TxOptions): Promise<number[]> {
  if (opts?.signers?.length) return [...new Set(opts.signers)]
  return autoSigners(await signWeight(t, tx), id)
}

function autoSigners(w: any, id: number): number[] {
  const permKeys = (w.permission?.keys ?? []).map((k: any) => ({ address: toBase58(k.address), weight: Number(k.weight) }))
  const pick = pickSigners(permKeys, Number(w.permission?.threshold ?? 1), listKeys(), id)
  if (pick.ids.length === 0) {
    const name = w.permission?.permission_name ?? 'owner'
    throw new Error(
      `No key in this app can sign for permission "${name}" (keys: ${permKeys.map((k: any) => k.address).join(', ')}). ` +
        'Add one of these keys (keys.json or vault, unlock it if locked).'
    )
  }
  return pick.ids
}

// ---------- standalone tx tools (sign-tx tab) ----------

export function parseTx(json: string): any {
  let tx: any
  try {
    tx = JSON.parse(json)
  } catch {
    throw new Error('Not valid JSON')
  }
  if (tx?.transaction?.raw_data) tx = tx.transaction // accept { transaction: {...} } wrappers
  if (tx?.type === 'tron-wallet-tx') tx = tx.tx // W11 envelope (ADR 0011)
  if (!tx?.raw_data?.contract?.[0] || !tx.txID || !tx.raw_data_hex) {
    throw new Error('Not a TRON transaction (needs txID, raw_data and raw_data_hex)')
  }
  if (tx.raw_data.contract.length !== 1) throw new Error(`Transactions with ${tx.raw_data.contract.length} contracts are not supported (exactly 1 expected)`)
  if (!txCheck(tx)) throw new Error('raw_data does not match raw_data_hex / txID (tampered or corrupted transaction)')
  return tx
}

const AMOUNT_FIELDS = new Set(['amount', 'balance', 'frozen_balance', 'unfreeze_balance', 'call_value'])
const isHexAddr = (v: unknown) => typeof v === 'string' && /^41[0-9a-fA-F]{40}$/.test(v)

/** 4-byte selectors of common token functions (keccak256 of the signature) */
const KNOWN_SELECTORS: Record<string, string> = {
  a9059cbb: 'transfer(address,uint256)',
  '095ea7b3': 'approve(address,uint256)',
  '23b872dd': 'transferFrom(address,address,uint256)',
  '70a08231': 'balanceOf(address)',
  dd62ed3e: 'allowance(address,address)',
  '40c10f19': 'mint(address,uint256)',
  '42966c68': 'burn(uint256)',
  d0e30db0: 'deposit()',
  '2e1a7d4d': 'withdraw(uint256)',
  '42842e0e': 'safeTransferFrom(address,address,uint256)'
}

export function describe(value: any, network: NetworkId): [string, string][] {
  const out: [string, string][] = []
  const token = findTrc20(network, value?.contract_address)
  for (const [k, v] of Object.entries(value ?? {})) {
    if (k === 'owner_address') continue
    if (isHexAddr(v)) out.push([k, toBase58(v as string) + (k === 'contract_address' && token ? ` (${token.symbol})` : '')])
    else if (k === 'asset_name' && typeof v === 'string') {
      const id = trc10Id(v)
      const tok = findTrc10(network, id)
      out.push(['token', tok ? `${tok.symbol} (trc10 #${id})` : `trc10 #${id}`])
      if (tok && typeof value.amount === 'number') out.push(['token amount', `${fromRawUnits(BigInt(value.amount), tok.decimals)} ${tok.symbol}`])
    } else if (k === 'amount' && typeof v === 'number' && value.asset_name) out.push([k, `${v} (raw units)`])
    else if (AMOUNT_FIELDS.has(k) && typeof v === 'number') out.push([k, `${v / SUN} trx`])
    else if (k === 'data' && typeof v === 'string' && v.startsWith('a9059cbb') && v.length >= 136) {
      // ERC20/TRC20 transfer(address,uint256)
      out.push(['call', 'transfer(address,uint256)'])
      out.push(['token to', toBase58('41' + v.slice(32, 72))])
      const raw = BigInt('0x' + v.slice(72, 136))
      out.push([
        'token amount',
        token ? `${fromRawUnits(raw, token.decimals)} ${token.symbol}` : `${raw.toString()} (raw units, token not listed)`
      ])
    } else if (k === 'data' && typeof v === 'string' && /^[0-9a-fA-F]{8}/.test(v) && value?.contract_address) {
      // any other contract call: selector (named when well known) + raw 32-byte argument words
      const sel = v.slice(0, 8).toLowerCase()
      out.push(['call', KNOWN_SELECTORS[sel] ? `${KNOWN_SELECTORS[sel]} (0x${sel})` : `selector 0x${sel}`])
      const words = v.slice(8).match(/.{1,64}/g) ?? []
      if (words.length) out.push(['call args', words.map((w, i) => `${i}: ${w}`).join(' ').slice(0, 2000)])
    } else if (k === 'votes' && Array.isArray(v)) {
      out.push(['votes', v.map((x: any) => `${toBase58(x.vote_address)}: ${x.vote_count}`).join(', ')])
    } else if (typeof v === 'object') out.push([k, JSON.stringify(v).slice(0, 300)])
    else out.push([k, String(v)])
  }
  return out
}

/** Signer addresses recovered from the signatures (local, no node). */
export function recoverSigners(tx: any): string[] {
  const out: string[] = []
  for (const sig of tx.signature ?? []) {
    try {
      out.push(toBase58((utils as any).crypto.ecRecover(tx.txID, sig)))
    } catch {
      /* unreadable signature: not listed */
    }
  }
  return out
}

/** Offline mode: everything that can be read from the tx itself, nothing from the chain. */
export function summarizeLocal(tx: any): TxSummary {
  const c = tx.raw_data.contract[0]
  const value = c.parameter?.value ?? {}
  return {
    txid: tx.txID,
    network: getNetwork(),
    owner: value.owner_address ? toBase58(value.owner_address) : '',
    contractType: c.type,
    params: describe(value, getNetwork()),
    permissionId: c.Permission_id ?? 0,
    permissionName: '',
    note: tx.raw_data.data ? Buffer.from(tx.raw_data.data, 'hex').toString('utf8') : undefined,
    expiration: tx.raw_data.expiration,
    expired: tx.raw_data.expiration <= Date.now(),
    signatures: tx.signature?.length ?? 0,
    approved: recoverSigners(tx),
    weight: 0,
    threshold: 0,
    keys: [],
    status: 'OFFLINE',
    statusMessage: 'offline mode: permission and signature weight are checked when the transaction is imported online',
    offline: true
  }
}

export async function summarize(t: TronWeb, tx: any): Promise<TxSummary> {
  const c = tx.raw_data.contract[0]
  const w: any = await t.trx.getSignWeight(tx)
  const value = c.parameter?.value ?? {}
  const note = tx.raw_data.data ? Buffer.from(tx.raw_data.data, 'hex').toString('utf8') : undefined
  return {
    txid: tx.txID,
    network: getNetwork(),
    owner: value.owner_address ? toBase58(value.owner_address) : '',
    contractType: c.type,
    params: describe(value, getNetwork()),
    permissionId: c.Permission_id ?? 0,
    permissionName: w?.permission?.permission_name ?? '',
    note,
    expiration: tx.raw_data.expiration,
    expired: tx.raw_data.expiration <= Date.now(),
    signatures: tx.signature?.length ?? 0,
    approved: (w?.approved_list ?? []).map(toBase58),
    weight: Number(w?.current_weight ?? 0),
    threshold: Number(w?.permission?.threshold ?? 0),
    keys: (w?.permission?.keys ?? []).map((k: any) => ({ address: toBase58(k.address), weight: Number(k.weight) })),
    status: w?.result?.code ?? 'UNKNOWN',
    statusMessage: w?.result?.message
  }
}

export async function inspectTx(json: string): Promise<TxSummary> {
  const tx = parseTx(json)
  return isOffline() ? summarizeLocal(tx) : summarize(tw(), tx)
}

/**
 * Offline signing (ADR 0011): no permission lookup is possible, so the key is not checked against the tx's
 * permission here (the online side does that before broadcast). A key that already signed is skipped.
 */
async function signLocal(json: string, signerIds: number[]): Promise<{ json: string; summary: TxSummary }> {
  if (signerIds.length === 0) throw new Error('Pick at least one signer')
  const tx = parseTx(json)
  if (tx.raw_data.expiration <= Date.now()) throw new Error('Transaction has expired')
  await enforceTx(tx) // enforced offline too: the policy store, contacts and spend log are local (ADR 0030)
  const signed = new Set(recoverSigners(tx))
  for (const id of new Set(signerIds)) {
    const ledger = listKeys().find((k) => k.id === id && k.source === 'ledger' && k.ledger)
    if (ledger) {
      if (signed.has(ledger.address)) continue
      // the device is local USB: works offline; signOnDevice checks txID and the recovered signer
      tx.signature = [...(tx.signature ?? []), await signOnDevice(tx, ledger.address, ledger.ledger!.path)]
      signed.add(ledger.address)
      continue
    }
    const key = getKey(id)
    if (signed.has(key.address)) continue
    ;(utils as any).crypto.signTransaction(key.privateKey, tx)
    signed.add(key.address)
  }
  const summary = summarizeLocal(tx)
  inboxUpdateIfPresent(tx, summary).catch(() => {})
  return { json: JSON.stringify(tx), summary }
}

export const signTx = (json: string, signerIds: number[]): Promise<{ json: string; summary: TxSummary }> =>
  fresh(() => signTxUncached(json, signerIds))

async function signTxUncached(json: string, signerIds: number[]): Promise<{ json: string; summary: TxSummary }> {
  if (isOffline()) return signLocal(json, signerIds)
  const t = tw()
  let tx = parseTx(json)
  if (tx.raw_data.expiration <= Date.now()) throw new Error('Transaction has expired')
  await enforceTx(tx)
  await confirmSigning(tx, getNetwork())
  tx = (await signWith(t, tx, signerIds)).tx
  const summary = await summarize(t, tx)
  await inboxUpdateIfPresent(tx, summary).catch(() => {})
  return { json: JSON.stringify(tx), summary }
}

export const broadcastTx = (json: string): Promise<TxResult> => fresh(() => broadcastTxUncached(json))

async function broadcastTxUncached(json: string): Promise<TxResult> {
  const t = tw()
  const tx = parseTx(json)
  if (tx.raw_data.expiration <= Date.now()) throw new Error('Transaction has expired')
  await enforceTx(tx) // a tx signed elsewhere is checked before this app sends it
  const r = await broadcast(t, tx)
  if (r.ok) inboxRemove(tx.txID)
  return r
}

export async function getMemoFee(): Promise<number> {
  const params: any[] = await tw().trx.getChainParameters()
  return (params.find((p) => p.key === 'getMemoFee')?.value ?? 0) / SUN
}
