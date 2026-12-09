/**
 * Security checkup backend (ADR 0029): gathers the facts with existing reads, strictly one request chain at a time
 * (everything goes through the node queue), then hands them to the pure rules in src/shared/checkup.ts.
 * Watch-only entries are listed but never read or scored. The result is cached 10 min per network + key set.
 */
import { existsSync } from 'node:fs'
import { getNetwork } from './client'
import { listKeys, loadFileKeys } from './key'
import { balances, getPermissions } from './tron'
import { approvals } from './approvals'
import { blacklistStatus } from './intel'
import { topCounterparties } from './historyCache'
import { tokensFor } from './tokens'
import { activeNode, hasApiKey } from './nodes'
import { lastBackupExport } from './backupMeta'
import * as vault from './vault'
import { runCheckup, type AccountFacts, type CheckupResult, type WalletFacts } from '../shared/checkup'

const TTL_MS = 10 * 60_000
const COUNTERPARTIES = 10

let cache: { key: string; at: number; value: CheckupResult } | undefined
let inflight: { key: string; promise: Promise<CheckupResult> } | undefined

async function readAccount(k: { id: number; address: string; label?: string; source: AccountFacts['source'] }, usdt: string | undefined, own: Set<string>): Promise<AccountFacts> {
  const facts: AccountFacts = { id: k.id, address: k.address, label: k.label, source: k.source, trx: 0, usdt: 0, unread: [] }
  const miss = (what: string) => facts.unread!.push(what)
  try {
    const b = await balances(k.address)
    facts.trx = b.trx
    facts.usdt = b.usdt ?? 0
  } catch {
    miss('balances')
  }
  try {
    facts.perms = await getPermissions(k.address)
  } catch {
    miss('permissions')
  }
  try {
    facts.approvals = (await approvals(k.address)).rows
  } catch {
    miss('approvals')
  }
  if (usdt) {
    const self = await blacklistStatus(usdt, k.address, k.address)
    facts.selfBlacklisted = self === true ? true : self === false ? false : null
    try {
      const { addresses } = await topCounterparties(k.address, COUNTERPARTIES)
      const bad: string[] = []
      for (const a of addresses) {
        if (own.has(a)) continue
        if ((await blacklistStatus(usdt, a, k.address)) === true) bad.push(a)
      }
      facts.blacklistedCounterparties = bad
    } catch {
      miss('counterparties')
    }
  }
  return facts
}

function walletFacts(held: ReturnType<typeof listKeys>): WalletFacts {
  const st = vault.status()
  let secrets: number | null = null
  let seedsWithoutPassphrase: number | null = null
  if (st.unlocked) {
    const seeds = vault.listMnemonics()
    secrets = seeds.length + vault.listVaultKeys().filter((k) => k.source !== 'hd' && k.source !== 'watch' && k.source !== 'ledger').length
    seedsWithoutPassphrase = seeds.filter((s) => !s.hasPassphrase).length
  }
  let plaintextKeys = 0
  try {
    plaintextKeys = loadFileKeys().filter((k) => k.privateKey).length
  } catch {
    /* unreadable keys.json: nothing to report */
  }
  return {
    network: getNetwork(),
    held,
    vault: {
      exists: st.exists,
      unlocked: st.unlocked,
      lastBackupAt: st.exists ? lastBackupExport(st.path) : null,
      secrets,
      seedsWithoutPassphrase,
      autoLockMinutes: st.autoLockMinutes
    },
    plaintextKeys,
    node: { hasApiKey: hasApiKey(activeNode(getNetwork())) },
    now: Date.now()
  }
}

async function run(): Promise<CheckupResult> {
  const keys = listKeys()
  const signable = keys.filter((k) => k.canSign)
  const watched = keys.filter((k) => !k.canSign).map((k) => ({ id: k.id, address: k.address, label: k.label }))
  const usdt = tokensFor().find((t) => t.type === 'trc20')?.address
  const own = new Set(signable.map((k) => k.address))
  const seen = new Set<string>()
  const facts: AccountFacts[] = []
  for (const k of signable) {
    if (seen.has(k.address)) continue // same key in keys.json and the vault: once
    seen.add(k.address)
    facts.push(await readAccount(k, usdt, own))
  }
  const report = runCheckup(facts, walletFacts(signable))
  return { ...report, watched }
}

const keyOf = (): string =>
  `${getNetwork()}:${listKeys().map((k) => `${k.id}${k.address}${k.canSign ? 's' : 'w'}`).join(',')}:${vault.status().unlocked}:${existsSync(vault.status().path)}`

export async function checkup(fresh = false): Promise<CheckupResult> {
  const key = keyOf()
  if (!fresh && cache && cache.key === key && Date.now() - cache.at < TTL_MS) return cache.value
  if (inflight && inflight.key === key) return inflight.promise
  const promise = run()
    .then((value) => {
      cache = { key, at: Date.now(), value }
      return value
    })
    .finally(() => {
      if (inflight?.promise === promise) inflight = undefined
    })
  inflight = { key, promise }
  return promise
}
