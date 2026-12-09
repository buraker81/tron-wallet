import { describe, expect, it } from 'vitest'
import { DEFAULT_CHECKUP_PARAMS, accountFindings, bandOf, runCheckup, walletFindings, type AccountFacts, type WalletFacts } from '../src/shared/checkup'
import { DEFAULT_OPS, OPERATIONS, encodeOperations } from '../src/shared/operations'
import type { ApprovalRow, Permission, PublicKey } from '../src/shared/types'

const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const B = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
const C = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf'
const DAY = 86_400_000
const NOW = 1_800_000_000_000

const key = (id: number, address: string): PublicKey => ({ id, address, source: 'file', canSign: true })
const held: PublicKey[] = [key(1, A), key(2, B), key(3, C)]
const perm = (name: string, threshold: number, addrs: string[], ops?: string): Permission => ({
  type: name === 'owner' ? 0 : 2, permission_name: name, threshold, operations: ops, keys: addrs.map((address) => ({ address, weight: 1 }))
})
const multisig = { owner: perm('owner', 2, [A, B, C]), witness: null, actives: [perm('active0', 2, [A, B, C], DEFAULT_OPS)] }
const singleKey = { owner: perm('owner', 1, [A]), witness: null, actives: [perm('active0', 1, [A], DEFAULT_OPS)] }

const account = (over: Partial<AccountFacts> = {}): AccountFacts => ({ id: 1, address: A, source: 'file', trx: 5000, usdt: 0, perms: multisig, approvals: [], ...over })
const wallet = (over: Partial<WalletFacts> = {}): WalletFacts => ({
  network: 'mainnet',
  held,
  vault: { exists: true, unlocked: true, lastBackupAt: NOW - DAY, secrets: 2, seedsWithoutPassphrase: 0, autoLockMinutes: 90 },
  plaintextKeys: 0,
  node: { hasApiKey: true },
  now: NOW,
  ...over
})
const row = (over: Partial<ApprovalRow> = {}): ApprovalRow => ({
  token: B, symbol: 'USDT', decimals: 6, spender: C, spenderIsContract: true, allowance: '1' + '0'.repeat(40),
  unlimited: true, lastTime: NOW, lastTxid: '', flags: ['unlimited'], risk: 'medium', ...over
})
const ids = (fs: { id: string }[]) => fs.map((f) => f.id)

describe('accountFindings', () => {
  it('a funded 2-of-3 account is clean', () => {
    expect(accountFindings(account(), wallet())).toEqual([])
  })

  it('single key owner above the balance threshold, medium; high at 10x', () => {
    const f = accountFindings(account({ perms: singleKey }), wallet())
    expect(f.find((x) => x.id === 'single-key-owner')).toMatchObject({ severity: 'medium', fix: { tab: 'permissions', form: 'wizard' } })
    expect(accountFindings(account({ perms: singleKey, trx: 20_000 }), wallet()).find((x) => x.id === 'single-key-owner')?.severity).toBe('high')
  })

  it('single key owner is silent below the threshold; USDT counts too', () => {
    expect(ids(accountFindings(account({ perms: singleKey, trx: 10 }), wallet()))).not.toContain('single-key-owner')
    expect(ids(accountFindings(account({ perms: singleKey, trx: 10, usdt: 150 }), wallet()))).toContain('single-key-owner')
  })

  it('default permissions (no owner on chain) count as one key', () => {
    expect(ids(accountFindings(account({ perms: { owner: null, witness: null, actives: [] } }), wallet()))).toContain('single-key-owner')
  })

  it('broad active permission for another key', () => {
    const all = encodeOperations(OPERATIONS.map((o) => o.id))
    const p = { owner: perm('owner', 2, [A, B, C]), witness: null, actives: [perm('bot', 1, [C], all)] }
    expect(ids(accountFindings(account({ perms: p }), wallet()))).toContain('active-broad-bot')
    const narrow = { ...p, actives: [perm('bot', 1, [C], encodeOperations([1]))] }
    expect(ids(accountFindings(account({ perms: narrow }), wallet())).some((i) => i.startsWith('active-broad'))).toBe(false)
  })

  it('permission health findings are mapped, info dropped', () => {
    const p = { owner: perm('owner', 5, [A, B]), witness: null, actives: [] }
    const f = accountFindings(account({ perms: p }), wallet())
    expect(f.some((x) => x.id.startsWith('perm-threshold-unreachable') && x.severity === 'high')).toBe(true)
    expect(f.some((x) => x.id === 'perm-no-active')).toBe(false)
  })

  it('owner moved to an outside key is info; held keys do not trigger it', () => {
    const moved = { owner: perm('owner', 1, [C]), witness: null, actives: [] }
    expect(accountFindings(account({ perms: moved }), wallet({ held: [key(1, A)] })).find((x) => x.id === 'owner-moved')?.severity).toBe('info')
    const ownKey = { owner: perm('owner', 1, [B]), witness: null, actives: [] }
    expect(ids(accountFindings(account({ perms: ownKey }), wallet({ held: [key(1, A), key(2, B)] })))).not.toContain('owner-moved')
  })

  it('unlimited approvals: unverified spender is high, known spender medium, revoked ignored', () => {
    const f = accountFindings(account({ approvals: [row({ flags: ['unlimited', 'unknown-spender'] }), row({ spender: A, label: 'exchange' }), row({ allowance: '0', unlimited: false })] }), wallet())
    expect(f.find((x) => x.id === 'approvals-unverified')?.severity).toBe('high')
    expect(f.find((x) => x.id === 'approvals-unlimited')?.severity).toBe('medium')
    expect(accountFindings(account({ approvals: [row({ allowance: '5', unlimited: false })] }), wallet())).toEqual([])
  })

  it('blacklist: self is high, counterparties medium', () => {
    const f = accountFindings(account({ selfBlacklisted: true, blacklistedCounterparties: [B] }), wallet())
    expect(f.find((x) => x.id === 'blacklisted-self')?.severity).toBe('high')
    expect(f.find((x) => x.id === 'blacklisted-counterparty')?.severity).toBe('medium')
    expect(accountFindings(account({ selfBlacklisted: null }), wallet())).toEqual([])
  })

  it('a failed read is an info note, never a finding about the account', () => {
    const f = accountFindings(account({ perms: undefined, unread: ['permissions'] }), wallet())
    expect(f.map((x) => x.severity)).toEqual(['info'])
  })
})

describe('walletFindings', () => {
  const p = DEFAULT_CHECKUP_PARAMS
  it('clean wallet', () => expect(walletFindings(wallet(), [], p)).toEqual([]))

  it('never backed up: medium, high when a vault account has funds', () => {
    const w = wallet({ vault: { ...wallet().vault, lastBackupAt: null } })
    expect(walletFindings(w, [], p).find((x) => x.id === 'backup-never')?.severity).toBe('medium')
    expect(walletFindings(w, [account({ source: 'hd' })], p).find((x) => x.id === 'backup-never')?.severity).toBe('high')
    expect(walletFindings(w, [account({ source: 'file' })], p).find((x) => x.id === 'backup-never')?.severity).toBe('medium')
  })

  it('stale backup after the limit; an empty vault needs none', () => {
    const old = wallet({ vault: { ...wallet().vault, lastBackupAt: NOW - 120 * DAY } })
    expect(walletFindings(old, [], p).find((x) => x.id === 'backup-stale')?.severity).toBe('low')
    expect(ids(walletFindings(wallet({ vault: { ...wallet().vault, lastBackupAt: NOW - 80 * DAY } }), [], p))).toEqual([])
    expect(walletFindings(wallet({ vault: { ...wallet().vault, lastBackupAt: null, secrets: 0 } }), [], p)).toEqual([])
  })

  it('locked vault is an info note and still asks for a backup when unknown', () => {
    const w = wallet({ vault: { exists: true, unlocked: false, lastBackupAt: null, secrets: null, seedsWithoutPassphrase: null, autoLockMinutes: 90 } })
    expect(ids(walletFindings(w, [], p))).toEqual(['vault-locked', 'backup-never'])
  })

  it('seeds without passphrase are info, plaintext keys medium, long auto-lock low / medium', () => {
    const f = walletFindings(wallet({ plaintextKeys: 2, vault: { ...wallet().vault, seedsWithoutPassphrase: 1, autoLockMinutes: 180 } }), [], p)
    expect(Object.fromEntries(f.map((x) => [x.id, x.severity]))).toEqual({ 'seed-no-passphrase': 'info', 'plaintext-keys': 'medium', 'autolock-long': 'low' })
    expect(walletFindings(wallet({ vault: { ...wallet().vault, autoLockMinutes: 600 } }), [], p)[0].severity).toBe('medium')
  })

  it('mainnet node without a key is info, and only on mainnet', () => {
    expect(walletFindings(wallet({ node: { hasApiKey: false } }), [], p).map((x) => x.id)).toEqual(['mainnet-no-key'])
    expect(walletFindings(wallet({ node: { hasApiKey: false }, network: 'shasta' }), [], p)).toEqual([])
  })
})

describe('runCheckup', () => {
  it('perfect wallet scores 100 / good', () => {
    const r = runCheckup([account()], wallet())
    expect(r).toMatchObject({ score: 100, band: 'good', findings: [], lowered: false })
    expect(r.accounts).toEqual([{ id: 1, address: A, label: undefined, score: 100 }])
  })

  it('score formula: worst account + 25 % of the others + wallet part', () => {
    const a1 = account({ id: 1, perms: singleKey, trx: 50_000, approvals: [row({ flags: ['unlimited', 'unknown-spender'] })] })
    const a2 = account({ id: 2, address: B, perms: singleKey, trx: 2000 })
    const r = runCheckup([a1, a2], wallet({ plaintextKeys: 1 }))
    // a1: single-key high 20 + approvals-unverified high 20 = 40; a2: medium 8; wallet: plaintext medium 8
    // 100 - (40 + 0.25 * 8) - 8 = 50
    expect(r.score).toBe(50)
    expect(r.band).toBe('poor')
    expect(r.accounts.map((x) => x.score)).toEqual([60, 92])
    const order = ['high', 'medium', 'low', 'info']
    const ranks = r.findings.map((f) => order.indexOf(f.severity))
    expect(ranks).toEqual([...ranks].sort((x, y) => x - y))
  })

  it('testnet lowers severities one step', () => {
    const r = runCheckup([account({ perms: singleKey })], wallet({ network: 'shasta' }))
    expect(r.lowered).toBe(true)
    expect(r.findings.find((f) => f.id === 'single-key-owner')?.severity).toBe('low')
    expect(r.score).toBe(97)
  })

  it('caps keep the score within 0..100', () => {
    const bad = (id: number) => account({ id, address: `${A.slice(0, -2)}${id}x`, perms: singleKey, trx: 1e9, selfBlacklisted: true, approvals: [row({ flags: ['unknown-spender'] })] })
    const r = runCheckup([bad(1), bad(2), bad(3), bad(4)], wallet({ plaintextKeys: 9, vault: { ...wallet().vault, lastBackupAt: null, autoLockMinutes: 900 } }))
    expect(r.score).toBeGreaterThanOrEqual(0)
    expect(r.score).toBeLessThan(10)
  })

  it('bands', () => {
    expect([bandOf(95), bandOf(75), bandOf(40)]).toEqual(['good', 'fair', 'poor'])
  })
})
