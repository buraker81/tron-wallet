/**
 * Spending policies, main side (W32, ADR 0030): storage in the vault, evaluation on the tx main built, enforcement in
 * the signing paths, status for the policies tab. The rules themselves are pure and live in shared/policies.ts.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { signableKeys } from './key'
import * as vault from './vault'
import { contactsFor } from './contacts'
import { getNetwork, toBase58 } from './client'
import { findTrc10, findTrc20, tokensFor } from './tokens'
import { recordSpend, spentSince } from './sentTxs'
import { confirmPolicy } from './confirm'
import { writePrivate } from './files'
import { TronWeb } from 'tronweb'
import { DAY_MS, emptyPolicy, evaluate, isActive, requestChange, samePolicy, sanitizePolicy, settle, type Policy, type PolicyReason, type PolicyState, type Trust } from '../shared/policies'
import { intentFromTx, type IntentEnv } from '../shared/policyIntent'
import type { PolicyCheck, PolicyStatus, PolicyUnit } from '../shared/types'

const key = (network: string, address: string) => `${network}:${address}`

// ---------- hint file: which accounts have an active policy, readable while the vault is locked ----------

const hintPath = (): string => join(dirname(vault.currentVaultPath()), 'policies-hint.json')

/** undefined = no hint file; null = unreadable (treated as "every account is guarded") */
function readHint(): string[] | null | undefined {
  try {
    const p = hintPath()
    if (!existsSync(p)) return undefined
    const j = JSON.parse(readFileSync(p, 'utf8'))
    return Array.isArray(j.accounts) ? j.accounts.map(String) : null
  } catch {
    return null
  }
}

function writeHint(all: Record<string, PolicyState>): void {
  const accounts = Object.entries(all)
    .filter(([, s]) => isActive(s.current))
    .map(([k]) => k)
    .sort()
  try {
    writePrivate(hintPath(), JSON.stringify({ accounts }))
  } catch {
    // the vault copy is the authority; the hint only helps while locked
  }
}

const vaultFileExists = (): boolean => {
  try {
    return existsSync(vault.currentVaultPath())
  } catch {
    return false
  }
}

/** Current state of an account's policy (due pending changes applied). undefined = none. Throws when it cannot be read. */
function stateOf(network: string, address: string, now = Date.now()): PolicyState | undefined {
  const all = vault.readPolicies()
  if (!all) {
    if (vaultFileExists()) {
      const hint = readHint()
      if (hint === null || (hint && hint.includes(key(network, address)))) {
        throw new Error('Spending policy: unlock the vault first, this account has a policy that cannot be checked while it is locked')
      }
    }
    return undefined
  }
  const k = key(network, address)
  const st = all[k]
  if (!st) return undefined
  const settled = settle(st, now)
  if (settled !== st) {
    all[k] = settled
    vault.writePolicies(all)
    writeHint(all)
  }
  return settled
}

// ---------- evaluation ----------

const env = (network: Parameters<typeof findTrc20>[0]): IntentEnv => ({
  toBase58,
  trc20: (hex) => {
    const t = findTrc20(network, hex)
    return t && { symbol: t.symbol, decimals: t.decimals }
  },
  trc10: (id) => {
    const t = findTrc10(network, id)
    return t && { symbol: t.symbol, decimals: t.decimals }
  }
})

function trustFor(network: ReturnType<typeof getNetwork>, recipients: Set<string>, now: number): Trust {
  return {
    own: signableKeys().map((k) => k.address),
    contacts: contactsFor(network).map((c) => ({
      address: c.address,
      // age from the encrypted vault (first seen there), never from contacts.json, which anyone can edit
      addedAt: recipients.has(c.address) ? vault.contactSeen(network, c.address, now) : undefined
    }))
  }
}

const ownerOf = (tx: any): string => {
  const v = tx?.raw_data?.contract?.[0]?.parameter?.value?.owner_address
  return typeof v === 'string' && v ? toBase58(v) : ''
}

/** Verdict for a built tx, or undefined when the account has no active policy or the tx moves nothing. */
export function checkTx(tx: any): PolicyCheck {
  const network = getNetwork()
  const owner = ownerOf(tx)
  const intent = intentFromTx(tx, env(network))
  if (!owner || !intent.moves.length) return { active: false, block: [], confirm: [] }
  const st = stateOf(network, owner)
  if (!st || !isActive(st.current)) return { active: false, block: [], confirm: [] }
  const now = Date.now()
  const spent = spentSince(network, owner, now - DAY_MS)
  const recipients = new Set(intent.moves.map((m) => m.to).filter((a): a is string => !!a))
  const v = evaluate(st.current, intent, { now, spent, ...trustFor(network, recipients, now) })
  return { active: true, ...v }
}

const list = (rs: PolicyReason[]) => rs.map((r) => r.message).join('; ')

/** Called before any signature (and before broadcasting a tx signed elsewhere). Throws on a block. */
export async function enforceTx(tx: any): Promise<void> {
  const v = checkTx(tx)
  if (v.block.length) throw new Error(`Spending policy blocks this transaction: ${list(v.block)}`)
  if (v.confirm.length) await confirmPolicy(v.confirm.map((r) => r.message))
}

/** Remember what a broadcast tx moved (daily limit). Runs for every account, policy or not, so history exists later. */
export function recordTxSpend(tx: any): void {
  try {
    const network = getNetwork()
    const owner = ownerOf(tx)
    const at = Date.now()
    const per = new Map<string, bigint>()
    for (const m of intentFromTx(tx, env(network)).moves) {
      if (m.raw !== null && m.raw > 0n) per.set(m.unit, (per.get(m.unit) ?? 0n) + m.raw)
    }
    if (owner && tx.txID) recordSpend([...per].map(([unit, raw]) => ({ txid: tx.txID, network, owner, unit, raw: raw.toString(), at })))
  } catch {
    // never block a broadcast on bookkeeping
  }
}

// ---------- policies tab ----------

function unitsFor(network: ReturnType<typeof getNetwork>): PolicyUnit[] {
  return [
    { unit: 'TRX', symbol: 'TRX', decimals: 6 },
    ...tokensFor(network).map((t) => ({ unit: t.type === 'trc20' ? `trc20:${t.address}` : `trc10:${t.address}`, symbol: t.symbol, decimals: t.decimals }))
  ]
}

function assertOwnAccount(address: string): void {
  if (!signableKeys().some((k) => k.address === address)) throw new Error('Policies are set for accounts this wallet can sign for')
}

export function policyStatus(address: string): PolicyStatus {
  assertOwnAccount(address)
  const network = getNetwork()
  const units = unitsFor(network)
  const base = { address, network, units, vaultExists: vaultFileExists() }
  if (!vault.isUnlocked()) return { ...base, locked: true, state: { current: emptyPolicy() }, spent24h: [] }
  const state = stateOf(network, address) ?? { current: emptyPolicy() }
  const totals = new Map<string, bigint>()
  for (const r of spentSince(network, address, Date.now() - DAY_MS)) totals.set(r.unit, (totals.get(r.unit) ?? 0n) + BigInt(r.raw))
  const spent24h = [...totals].map(([unit, raw]) => {
    const u = units.find((x) => x.unit === unit)
    return { unit, symbol: u?.symbol ?? unit, decimals: u?.decimals ?? 0, raw: raw.toString() }
  })
  return { ...base, locked: false, state, spent24h }
}

/** Set the policy. Needs the vault password; tightening applies now, loosening waits (ADR 0030). */
export async function policySave(address: string, desired: Policy, password: string): Promise<PolicyStatus> {
  assertOwnAccount(address)
  const policy = sanitizePolicy(desired)
  await vault.verifyPassword(password)
  const network = getNetwork()
  const all = vault.readPolicies() ?? {}
  const k = key(network, address)
  const next = requestChange(all[k] ?? { current: emptyPolicy() }, policy, Date.now())
  all[k] = next
  vault.writePolicies(all)
  writeHint(all)
  return policyStatus(address)
}

/** Drop a scheduled loosening (makes nothing weaker, so no password). */
export function policyCancelPending(address: string): PolicyStatus {
  assertOwnAccount(address)
  const network = getNetwork()
  const all = vault.readPolicies()
  const k = key(network, address)
  if (!all) throw new Error('Unlock the vault first')
  if (all[k]?.pending) {
    all[k] = { current: all[k].current }
    vault.writePolicies(all)
  }
  return policyStatus(address)
}

// ---------- backup (ADR 0023 W41) ----------

/** Policies for a backup: each account's current policy (due changes applied). A scheduled loosening is not exported. */
export function exportPolicies(): Record<string, PolicyState> {
  const all = vault.readPolicies()
  if (!all) throw new Error('Unlock the vault first')
  const now = Date.now()
  const out: Record<string, PolicyState> = {}
  for (const [k, st] of Object.entries(all)) out[k] = { current: settle(st, now).current }
  return out
}

/**
 * Backup: import as a request, never as an overwrite. An account without a policy gets the imported one as a
 * tightening from the empty policy; an account with one gets the stricter parts at once and any loosening is
 * scheduled through its own cool-down (`requestChange`, like the policies tab). Equal policies are skipped.
 * The vault must be unlocked. An invalid entry rejects the whole section.
 */
export function importPolicies(incoming: Record<string, PolicyState>, apply: boolean): { total: number; existing: number; scheduled: number } {
  const all = vault.readPolicies()
  if (!all) throw new Error('Unlock the vault first')
  const now = Date.now()
  const entries = Object.entries(incoming ?? {})
  const next: Record<string, PolicyState> = {}
  let existing = 0
  let scheduled = 0
  for (const [k, st] of entries) {
    const m = /^(shasta|nile|mainnet):(T[1-9A-HJ-NP-Za-km-z]{33})$/.exec(k)
    if (!m || !TronWeb.isAddress(m[2])) throw new Error('Backup contains an invalid policy account')
    const desired = sanitizePolicy(st?.current)
    const have = all[k]
    const base = have ? settle(have, now) : { current: emptyPolicy() }
    if (have && samePolicy(base.current, desired)) {
      existing++
      continue
    }
    const r = requestChange(base, desired, now)
    if (r.pending) scheduled++
    next[k] = r
  }
  if (apply && Object.keys(next).length) {
    const merged = { ...all, ...next }
    vault.writePolicies(merged)
    writeHint(merged)
  }
  return { total: entries.length, existing, scheduled }
}
