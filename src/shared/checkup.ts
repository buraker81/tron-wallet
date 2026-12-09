/**
 * Security checkup (pure), ADR 0029: per-account and wallet-wide facts in, findings and a 0..100 score out.
 * Watch-only entries are never scored (CLAUDE.md "watch-only is not trust"); the caller lists them separately.
 */
import { OPERATIONS, decodeOperations } from './operations'
import { HEALTH_RANK, permissionHealth, type HealthSeverity } from './permissionHealth'
import type { AccountPermissions, ApprovalRow, KeySource, NetworkId, Permission, PublicKey } from './types'

export type CheckSeverity = HealthSeverity

/** where a fix button goes: a tab id, or a modal ('vault', 'nodes', 'settings') */
export interface CheckupFix {
  tab: string
  /** optional form / section inside the tab */
  form?: string
  label?: string
}

export interface CheckupFinding {
  id: string
  severity: CheckSeverity
  /** key id of the account the finding is about; absent = wallet-wide */
  account?: number
  title: string
  detail: string
  fix?: CheckupFix
}

export interface AccountFacts {
  id: number
  address: string
  label?: string
  source: KeySource
  trx: number
  usdt: number
  /** undefined / null: not read (or the account does not exist) */
  perms?: AccountPermissions | null
  approvals?: ApprovalRow[] | null
  /** USDT blacklist state of the account itself: null = unknown */
  selfBlacklisted?: boolean | null
  /** frequent counterparties that the blacklist check flagged */
  blacklistedCounterparties?: string[]
  /** what could not be read, shown as notes */
  unread?: string[]
}

export interface WalletFacts {
  network: NetworkId
  /** every key this wallet can sign with (signable only) */
  held: PublicKey[]
  vault: {
    exists: boolean
    unlocked: boolean
    /** ms, null = never exported */
    lastBackupAt: number | null
    /** seeds + keys that a backup would hold (null = unknown, vault locked) */
    secrets: number | null
    seedsWithoutPassphrase: number | null
    autoLockMinutes: number
  }
  plaintextKeys: number
  node: { hasApiKey: boolean }
  now: number
}

export interface CheckupParams {
  minTrx: number
  minUsdt: number
  backupMaxDays: number
  autoLockMaxMinutes: number
  broadOpsShare: number
}

export const DEFAULT_CHECKUP_PARAMS: CheckupParams = {
  minTrx: 1000,
  minUsdt: 100,
  backupMaxDays: 90,
  autoLockMaxMinutes: 120,
  broadOpsShare: 0.8
}

export const WEIGHTS: Record<CheckSeverity, number> = { high: 20, medium: 8, low: 3, info: 0 }
const ACCOUNT_CAP = 60
const OTHERS_SHARE = 0.25
const ACCOUNT_PART_CAP = 70
const WALLET_CAP = 40

export interface AccountScore {
  id: number
  address: string
  label?: string
  score: number
}

export interface CheckupReport {
  /** ms of the run */
  at: number
  network: NetworkId
  score: number
  band: 'good' | 'fair' | 'poor'
  accounts: AccountScore[]
  findings: CheckupFinding[]
  /** true on testnets: severities were lowered one step */
  lowered: boolean
}

/** What the checkup tab shows: the report plus the entries that are listed but not scored. */
export interface CheckupResult extends CheckupReport {
  watched: { id: number; address: string; label?: string }[]
}

export const bandOf = (score: number): CheckupReport['band'] => (score >= 90 ? 'good' : score >= 70 ? 'fair' : 'poor')

const STEP_DOWN: Record<CheckSeverity, CheckSeverity> = { high: 'medium', medium: 'low', low: 'info', info: 'info' }

const hasFunds = (a: AccountFacts, p: CheckupParams): boolean => a.trx >= p.minTrx || a.usdt >= p.minUsdt
const fundsRatio = (a: AccountFacts, p: CheckupParams): number => Math.max(a.trx / p.minTrx, a.usdt / p.minUsdt)
const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`
const totalWeight = (p: Permission) => p.keys.reduce((s, k) => s + Number(k.weight), 0)

/** one key alone reaches the threshold (a single key, or a heavy key among several) */
export function oneKeyControls(p: Permission): boolean {
  return p.keys.some((k) => Number(k.weight) >= Number(p.threshold)) && Number(p.threshold) <= totalWeight(p)
}

export function accountFindings(a: AccountFacts, w: WalletFacts, p: CheckupParams = DEFAULT_CHECKUP_PARAMS): CheckupFinding[] {
  const out: CheckupFinding[] = []
  const f = (id: string, severity: CheckSeverity, title: string, detail: string, fix?: CheckupFix) =>
    out.push({ id, severity, account: a.id, title, detail, fix })
  const perms = a.perms

  if (perms !== undefined && perms !== null) {
    const owner = perms.owner
    // a missing owner permission means the account key alone controls everything
    const single = !owner || oneKeyControls(owner)
    if (single && hasFunds(a, p)) {
      const big = fundsRatio(a, p) >= 10
      f(
        'single-key-owner',
        big ? 'high' : 'medium',
        'one key controls the owner permission',
        `no multisig: whoever gets this key can move everything${a.source === 'ledger' ? ' (the key is on a Ledger, which helps)' : ''}. balance ${a.trx.toLocaleString('en-US')} TRX / ${a.usdt.toLocaleString('en-US')} USDT is above the threshold of ${p.minTrx} TRX or ${p.minUsdt} USDT`,
        { tab: 'permissions', form: 'wizard', label: 'set up multisig' }
      )
    }
    if (owner && !owner.keys.some((k) => k.address === a.address) && !owner.keys.some((k) => w.held.some((h) => h.address === k.address))) {
      f(
        'owner-moved',
        'info',
        'owner moved to a key outside this wallet',
        `owner keys: ${owner.keys.map((k) => short(k.address)).join(', ')}. signing here is not possible; changes to permissions need that key`,
        { tab: 'permissions', label: 'view permissions' }
      )
    }
    const allIds = OPERATIONS.length
    for (const act of perms.actives) {
      const ops = decodeOperations(act.operations ?? '') ?? []
      const sameAsOwner = !!owner && act.keys.length === owner.keys.length && act.keys.every((k) => owner.keys.some((x) => x.address === k.address))
      if (!sameAsOwner && ops.length >= allIds * p.broadOpsShare && oneKeyControls(act) && hasFunds(a, p)) {
        f(
          `active-broad-${act.permission_name}`,
          'medium',
          `active "${act.permission_name}" has broad operations`,
          `${ops.length} of ${allIds} operations, and one key is enough: a delegate key with this much power is almost an owner key`,
          { tab: 'permissions', form: 'wizard', label: 'narrow it' }
        )
      }
    }
    for (const h of permissionHealth(perms, a.address, w.held)) {
      if (h.severity === 'info') continue
      f(`perm-${h.id}`, h.severity, h.title, h.detail, { tab: 'permissions', label: 'open permissions' })
    }
  }

  if (a.approvals) {
    const live = a.approvals.filter((r) => r.unlimited && r.allowance !== '0')
    const unverified = live.filter((r) => r.flags.includes('unknown-spender') || r.flags.includes('not-contract') || r.spenderIsContract === false)
    const rest = live.filter((r) => !unverified.includes(r))
    const list = (rows: ApprovalRow[]) =>
      rows.slice(0, 4).map((r) => `${r.symbol} -> ${r.label ?? short(r.spender)}`).join(', ') + (rows.length > 4 ? `, +${rows.length - 4} more` : '')
    if (unverified.length) {
      f('approvals-unverified', 'high', `${unverified.length} unlimited approval(s) to unverified spenders`, `${list(unverified)}: the spender can take the whole token balance, now and later`, { tab: 'approvals', label: 'review approvals' })
    }
    if (rest.length) {
      f('approvals-unlimited', 'medium', `${rest.length} unlimited approval(s)`, `${list(rest)}: prefer exact amounts, revoke what you no longer use`, { tab: 'approvals', label: 'review approvals' })
    }
  }

  if (a.selfBlacklisted === true) {
    f('blacklisted-self', 'high', 'this address is on the USDT blacklist', 'USDT cannot be moved from it. move other assets away; the blacklist is issuer-controlled', { tab: 'migrate', label: 'migrate' })
  }
  const bl = a.blacklistedCounterparties ?? []
  if (bl.length) {
    f(
      'blacklisted-counterparty',
      'medium',
      `${bl.length} frequent counterpart${bl.length === 1 ? 'y is' : 'ies are'} on the USDT blacklist`,
      `${bl.slice(0, 3).map(short).join(', ')}: funds that touched them may be frozen`,
      { tab: 'history', label: 'open history' }
    )
  }
  for (const u of a.unread ?? []) f(`unread-${u.split(' ')[0]}`, 'info', `could not read ${u}`, 'no finding was made from this: run the checkup again')
  return out
}

export function walletFindings(w: WalletFacts, accounts: AccountFacts[], p: CheckupParams = DEFAULT_CHECKUP_PARAMS): CheckupFinding[] {
  const out: CheckupFinding[] = []
  const f = (id: string, severity: CheckSeverity, title: string, detail: string, fix?: CheckupFix) => out.push({ id, severity, title, detail, fix })
  const v = w.vault

  if (v.exists && !v.unlocked) {
    f('vault-locked', 'info', 'vault is locked', 'its accounts were not checked: unlock and run the checkup again', { tab: 'vault', form: 'unlock', label: 'unlock vault' })
  }
  if (v.exists && (v.secrets === null || v.secrets > 0)) {
    if (v.lastBackupAt === null) {
      const funded = accounts.some((a) => a.source !== 'file' && a.source !== 'ledger' && a.source !== 'watch' && hasFunds(a, p))
      f(
        'backup-never',
        funded ? 'high' : 'medium',
        'vault was never backed up',
        'if vault.json is lost, the keys and seeds in it are gone. export an encrypted backup and keep it somewhere else',
        { tab: 'vault', form: 'backup', label: 'back up' }
      )
    } else {
      const days = Math.floor((w.now - v.lastBackupAt) / 86_400_000)
      if (days > p.backupMaxDays) {
        f('backup-stale', 'low', `last backup is ${days} days old`, `older than ${p.backupMaxDays} days: keys added since then are not in it`, { tab: 'vault', form: 'backup', label: 'back up' })
      }
    }
  }
  if (v.seedsWithoutPassphrase && v.seedsWithoutPassphrase > 0) {
    f('seed-no-passphrase', 'info', `${v.seedsWithoutPassphrase} seed(s) without a BIP39 passphrase`, 'the 12 / 24 words alone give access to every derived key. a passphrase is optional extra protection', { tab: 'vault', label: 'open vault' })
  }
  if (w.plaintextKeys > 0) {
    f('plaintext-keys', 'medium', `${w.plaintextKeys} private key(s) in plain text in keys.json`, 'any program that can read the file can read the keys. import them into the encrypted vault and delete the file', { tab: 'vault', form: 'import', label: 'move to vault' })
  }
  if (v.exists && v.autoLockMinutes > p.autoLockMaxMinutes) {
    f('autolock-long', v.autoLockMinutes > 240 ? 'medium' : 'low', `vault auto-locks after ${v.autoLockMinutes} min`, `longer than ${p.autoLockMaxMinutes} min: an unattended unlocked vault stays open that long`, { tab: 'vault', form: 'settings', label: 'change auto-lock' })
  }
  if (w.network === 'mainnet' && !w.node.hasApiKey) {
    f('mainnet-no-key', 'info', 'mainnet node without an API key', 'not a security issue: keyless TronGrid is slow and rate limited, so checks and history take longer', { tab: 'nodes', label: 'edit node' })
  }
  return out
}

export function runCheckup(accounts: AccountFacts[], w: WalletFacts, p: CheckupParams = DEFAULT_CHECKUP_PARAMS): CheckupReport {
  const lowered = w.network !== 'mainnet'
  const adjust = (fs: CheckupFinding[]) => (lowered ? fs.map((x) => ({ ...x, severity: STEP_DOWN[x.severity] })) : fs)
  const perAccount = new Map(accounts.map((a) => [a.id, adjust(accountFindings(a, w, p))]))
  const wallet = adjust(walletFindings(w, accounts, p))
  const sum = (fs: CheckupFinding[]) => fs.reduce((s, x) => s + WEIGHTS[x.severity], 0)

  const penalties = accounts.map((a) => Math.min(ACCOUNT_CAP, sum(perAccount.get(a.id) ?? [])))
  const worst = Math.max(0, ...penalties)
  const others = penalties.reduce((s, x) => s + x, 0) - worst
  const accountPart = Math.min(ACCOUNT_PART_CAP, worst + OTHERS_SHARE * others)
  const walletPart = Math.min(WALLET_CAP, sum(wallet))
  const score = Math.max(0, Math.min(100, Math.round(100 - accountPart - walletPart)))

  const findings = [...wallet, ...[...perAccount.values()].flat()].sort((x, y) => HEALTH_RANK[x.severity] - HEALTH_RANK[y.severity])
  return {
    at: w.now,
    network: w.network,
    score,
    band: bandOf(score),
    accounts: accounts.map((a, i) => ({ id: a.id, address: a.address, label: a.label, score: 100 - penalties[i] })),
    findings,
    lowered
  }
}
