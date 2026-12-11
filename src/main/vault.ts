/**
 * Encrypted vault: HD mnemonics + generated / imported / watch-only keys.
 *
 * File format (vault.json, next to keys.json, git-ignored):
 *   { version, kdf: { name: 'scrypt', N, r, p, salt }, cipher: 'aes-256-gcm', iv, tag, data }
 * `data` is the AES-256-GCM ciphertext of the JSON VaultData below. The key is derived
 * from the password with scrypt. While unlocked only the derived key is kept in memory.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { TronWeb, utils } from 'tronweb'
import type { BackupData, BackupKeyEntry, BackupPreview, KeySource, MnemonicInfo, VaultStatus } from '../shared/types'
import { parseHdIndex } from '../shared/hd'
import type { PolicyState } from '../shared/policies'

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>
const ethers: any = (utils as any).ethersUtils

const KDF = { N: 2 ** 17, r: 8, p: 1 }
const MAXMEM = 256 * 1024 * 1024
const DEFAULT_AUTO_LOCK_MIN = 90
/** choices offered in the UI; anything else is rejected */
export const AUTO_LOCK_CHOICES = [5, 15, 30, 60, 90, 120, 240] as const
export const TRON_PATH = (index: number) => `m/44'/195'/0'/0/${index}`

interface StoredMnemonic {
  id: string
  name: string
  phrase: string
  passphrase?: string
  nextIndex: number
  createdAt: number
}

export interface VaultKey {
  id: number
  label: string
  address: string
  privateKey?: string
  source: Exclude<KeySource, 'file'>
  hd?: { mnemonicId: string; index: number; path: string }
  /** hardware wallet key: no private key here, the device signs */
  ledger?: { path: string; index: number }
  /** user-defined group (ADR 0046), encrypted with the rest of the vault */
  group?: string
  createdAt: number
}

interface VaultData {
  mnemonics: StoredMnemonic[]
  keys: VaultKey[]
  /** left over from the removed post-quantum feature; kept opaque so a save doesn't drop it */
  pq?: unknown
  /** minutes of inactivity before the vault locks (stored encrypted: a file edit can't stretch it) */
  autoLockMinutes?: number
  /** W32 spending policies by `<network>:<address>` (ADR 0030), encrypted so a file edit can't loosen them */
  policies?: Record<string, PolicyState>
  /**
   * First time each contact address was seen by this vault (`<network>:<address>` → ms). The new-contact cool-down
   * reads this, not contacts.json: that file is plain text, so ids or dates in it could be back-dated.
   */
  contactSeen?: Record<string, number>
}

interface VaultFile {
  version: 1 | 2
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string }
  cipher: 'aes-256-gcm'
  iv: string
  tag: string
  data: string
}

// ---------- state ----------

let session: { key: Buffer; file: VaultFile; data: VaultData } | null = null
let lockTimer: NodeJS.Timeout | undefined
let onChange: () => void = () => {}

export const vaultPath = (keysFile: string): string =>
  process.env.VAULT_FILE || join(dirname(keysFile), 'vault.json')

let pathFn: () => string = () => {
  throw new Error('vault path not configured')
}

/** Wire up file location and a callback fired whenever lock state or contents change. */
export function initVault(getPath: () => string, changed: () => void): void {
  pathFn = getPath
  onChange = changed
}

function touch(): void {
  clearTimeout(lockTimer)
  lockTimer = setTimeout(lock, autoLockMinutes() * 60_000)
}

function autoLockMinutes(): number {
  const m = session?.data.autoLockMinutes
  return typeof m === 'number' && (AUTO_LOCK_CHOICES as readonly number[]).includes(m) ? m : DEFAULT_AUTO_LOCK_MIN
}

/** Change the auto-lock delay (vault must be unlocked; the timer restarts with the new value). */
export function setAutoLock(minutes: number): VaultStatus {
  if (!(AUTO_LOCK_CHOICES as readonly number[]).includes(minutes)) throw new Error(`Auto-lock must be one of ${AUTO_LOCK_CHOICES.join(', ')} minutes`)
  const s = requireUnlocked()
  s.data.autoLockMinutes = minutes
  save()
  touch()
  onChange()
  return status()
}

/** Where vault.json lives (the policy hint file sits next to it). */
export const currentVaultPath = (): string => pathFn()

/** Spending policies (W32). undefined while the vault is locked. */
export function readPolicies(): Record<string, PolicyState> | undefined {
  if (!session) return undefined
  touch()
  return session.data.policies ?? {}
}

/**
 * When the vault first saw this contact (recorded now if never seen). undefined while locked: callers treat an
 * unknown age as new.
 */
export function contactSeen(network: string, address: string, now = Date.now()): number | undefined {
  if (!session) return undefined
  const m = (session.data.contactSeen ??= {})
  const key = `${network}:${address}`
  if (m[key] === undefined) {
    m[key] = now
    save()
  }
  return m[key]
}

/** Replace the stored policies (vault must be unlocked). */
export function writePolicies(p: Record<string, PolicyState>): void {
  const s = requireUnlocked()
  s.data.policies = p
  save()
}

function requireUnlocked(): { key: Buffer; file: VaultFile; data: VaultData } {
  if (!session) throw new Error(existsSync(pathFn()) ? 'Vault is locked' : 'No vault yet. Create one first.')
  touch()
  return session
}

// ---------- crypto ----------

const deriveKey = (password: string, salt: Buffer, k = KDF) =>
  scrypt(password, salt, 32, { N: k.N, r: k.r, p: k.p, maxmem: MAXMEM })

/** v2: version, cipher and KDF header are authenticated (AES-GCM AAD) so they cannot be swapped without detection. */
function headerAad(version: number, kdf: VaultFile['kdf']): Buffer {
  return Buffer.from(
    JSON.stringify({ version, cipher: 'aes-256-gcm', kdf: { name: kdf.name, N: kdf.N, r: kdf.r, p: kdf.p, salt: kdf.salt } })
  )
}

// ---------- failed password attempts ----------

let failures = 0
let blockedUntil = 0

/** Delay after the n-th consecutive failed check: 0.5 s, doubling, capped at 30 s. */
export const failDelayMs = (n: number): number => (n <= 0 ? 0 : Math.min(500 * 2 ** (n - 1), 30_000))

export function checkNotBlocked(): void {
  const wait = blockedUntil - Date.now()
  if (wait > 0) throw new Error(`Too many failed attempts. Try again in ${Math.ceil(wait / 1000)} s`)
}
export function failed(): never {
  failures++
  blockedUntil = Date.now() + failDelayMs(failures)
  throw new Error('Wrong password')
}
export function succeeded(): void {
  failures = 0
  blockedUntil = 0
}
/** Test hook. */
export const _resetFailures = succeeded

function encrypt(key: Buffer, kdf: VaultFile['kdf'], data: VaultData): VaultFile {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(headerAad(2, kdf))
  const ct = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()])
  return {
    version: 2,
    kdf,
    cipher: 'aes-256-gcm',
    iv: iv.toString('hex'),
    tag: c.getAuthTag().toString('hex'),
    data: ct.toString('base64')
  }
}

function decrypt(key: Buffer, f: VaultFile): VaultData {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(f.iv, 'hex'))
  d.setAuthTag(Buffer.from(f.tag, 'hex'))
  if (f.version === 2) d.setAAD(headerAad(2, f.kdf)) // v1 files carry no AAD
  const pt = Buffer.concat([d.update(Buffer.from(f.data, 'base64')), d.final()])
  return JSON.parse(pt.toString('utf8'))
}

function writeAtomic(file: VaultFile): void {
  const p = pathFn()
  const tmp = `${p}.tmp`
  writeFileSync(tmp, JSON.stringify(file, null, 2), { mode: 0o600 })
  renameSync(tmp, p)
}

function save(): void {
  const s = requireUnlocked()
  s.file = encrypt(s.key, s.file.kdf, s.data)
  writeAtomic(s.file)
  onChange()
}

const readFile = (): VaultFile => {
  const f = JSON.parse(readFileSync(pathFn(), 'utf8'))
  if ((f?.version !== 1 && f?.version !== 2) || f?.kdf?.name !== 'scrypt') throw new Error('Unsupported vault file format')
  return f
}

function checkPassword(password: string): void {
  if (password.length < 8) throw new Error('Password must be at least 8 characters')
}

/** Re-derive from a typed password and compare to the session key (for reveal / change password). */
export async function verifyPassword(password: string): Promise<void> {
  checkNotBlocked()
  const s = requireUnlocked()
  const k = await deriveKey(password, Buffer.from(s.file.kdf.salt, 'hex'), s.file.kdf)
  if (!timingSafeEqual(k, s.key)) failed()
  succeeded()
}

// ---------- lifecycle ----------

export function status(): VaultStatus {
  return {
    exists: existsSync(pathFn()),
    unlocked: !!session,
    path: pathFn(),
    // the stored value is only readable while unlocked; locked shows the default
    autoLockMinutes: autoLockMinutes()
  }
}

export async function create(password: string): Promise<VaultStatus> {
  if (existsSync(pathFn())) throw new Error('A vault already exists at this path')
  checkPassword(password)
  const salt = randomBytes(16)
  const kdf = { name: 'scrypt' as const, ...KDF, salt: salt.toString('hex') }
  const key = await deriveKey(password, salt)
  const data: VaultData = { mnemonics: [], keys: [] }
  const file = encrypt(key, kdf, data)
  writeAtomic(file)
  session = { key, file, data }
  touch()
  onChange()
  return status()
}

export async function unlock(password: string): Promise<VaultStatus> {
  checkNotBlocked()
  const file = readFile()
  const key = await deriveKey(password, Buffer.from(file.kdf.salt, 'hex'), file.kdf)
  let data: VaultData
  try {
    data = decrypt(key, file)
  } catch {
    failed()
  }
  succeeded()
  session = { key, file, data }
  touch()
  onChange()
  return status()
}

export function lock(): VaultStatus {
  if (session) session.key.fill(0)
  session = null
  clearTimeout(lockTimer)
  onChange()
  return status()
}

export async function changePassword(oldPw: string, newPw: string): Promise<VaultStatus> {
  await verifyPassword(oldPw)
  checkPassword(newPw)
  const s = requireUnlocked()
  const salt = randomBytes(16)
  s.key = await deriveKey(newPw, salt)
  s.file.kdf = { name: 'scrypt', ...KDF, salt: salt.toString('hex') }
  save()
  return status()
}

// ---------- reads ----------

export const isUnlocked = (): boolean => !!session

/** Public view of vault keys (no secrets). Empty when locked. */
export function listVaultKeys(): VaultKey[] {
  return session ? session.data.keys.map(({ privateKey: _pk, ...k }) => k) : []
}

export function getVaultKey(id: number): VaultKey | undefined {
  if (!session) return undefined
  touch()
  return session.data.keys.find((k) => k.id === id)
}

export function listMnemonics(): MnemonicInfo[] {
  const s = requireUnlocked()
  return s.data.mnemonics.map((m) => ({
    id: m.id,
    name: m.name,
    words: m.phrase.split(' ').length,
    hasPassphrase: !!m.passphrase,
    nextIndex: m.nextIndex,
    derived: s.data.keys.filter((k) => k.hd?.mnemonicId === m.id).length,
    indexes: s.data.keys
      .filter((k) => k.hd?.mnemonicId === m.id)
      .map((k) => k.hd!.index)
      .sort((a, b) => a - b),
    createdAt: m.createdAt
  }))
}

// ---------- writes ----------

/** ids must stay unique across keys.json and the vault, so the caller passes the current max. */
let maxExternalId: () => number = () => 0
export function setExternalIdSource(fn: () => number): void {
  maxExternalId = fn
}
function nextId(data: VaultData): number {
  return Math.max(0, maxExternalId(), ...data.keys.map((k) => k.id)) + 1
}

function addKey(k: Omit<VaultKey, 'id' | 'createdAt'>): VaultKey {
  const s = requireUnlocked()
  const dup = s.data.keys.find((x) => x.address === k.address)
  if (dup) throw new Error(`Address already in vault as #${dup.id}`)
  const key: VaultKey = { ...k, id: nextId(s.data), createdAt: Date.now() }
  s.data.keys.push(key)
  return key
}

const strip = ({ privateKey: _pk, ...k }: VaultKey) => k

export function createMnemonic(name: string, words: 12 | 24, passphrase?: string): { id: string; phrase: string } {
  const s = requireUnlocked()
  const m = ethers.Mnemonic.fromEntropy(randomBytes(words === 24 ? 32 : 16))
  const entry: StoredMnemonic = {
    id: randomBytes(6).toString('hex'),
    name: name.trim() || `seed ${s.data.mnemonics.length + 1}`,
    phrase: m.phrase,
    passphrase: passphrase || undefined,
    nextIndex: 0,
    createdAt: Date.now()
  }
  s.data.mnemonics.push(entry)
  save()
  return { id: entry.id, phrase: entry.phrase }
}

export function importMnemonic(name: string, phrase: string, passphrase?: string): MnemonicInfo[] {
  const s = requireUnlocked()
  const clean = phrase.trim().toLowerCase().split(/\s+/).join(' ')
  if (!ethers.isValidMnemonic(clean)) throw new Error('Invalid mnemonic (BIP39 English wordlist)')
  if (s.data.mnemonics.some((m) => m.phrase === clean && (m.passphrase || '') === (passphrase || ''))) {
    throw new Error('This mnemonic is already in the vault')
  }
  s.data.mnemonics.push({
    id: randomBytes(6).toString('hex'),
    name: name.trim() || `seed ${s.data.mnemonics.length + 1}`,
    phrase: clean,
    passphrase: passphrase || undefined,
    nextIndex: 0,
    createdAt: Date.now()
  })
  save()
  return listMnemonics()
}

/** Derive the next `count` addresses of a mnemonic at m/44'/195'/0'/0/i. */
export function deriveNext(mnemonicId: string, count = 1, labelPrefix?: string) {
  const s = requireUnlocked()
  const m = s.data.mnemonics.find((x) => x.id === mnemonicId)
  if (!m) throw new Error('Mnemonic not found')
  const n = Math.min(Math.max(1, Math.floor(count)), 50)
  const created: VaultKey[] = []
  for (let i = 0; i < n; i++) {
    const index = m.nextIndex
    const path = TRON_PATH(index)
    const acc: any = TronWeb.fromMnemonic(m.phrase, path, m.passphrase ?? null)
    m.nextIndex++
    if (s.data.keys.some((k) => k.address === acc.address)) continue
    created.push(
      addKey({
        label: `${labelPrefix?.trim() || m.name}/${index}`,
        address: acc.address,
        privateKey: acc.privateKey.replace(/^0x/, ''),
        source: 'hd',
        hd: { mnemonicId: m.id, index, path }
      })
    )
  }
  save()
  return created.map(strip)
}

export const MAX_DERIVE_BATCH = 200
let deriving = false

/**
 * Derive `count` new addresses of a mnemonic for an address group (ADR 0049): labels `<prefix> NN` from
 * `startNumber`, group set on each key, one save at the end. The account node m/44'/195'/0'/0 is computed once (one
 * seed derivation instead of one per key); children are derived in slices that yield to the event loop.
 * Addresses already in the vault are skipped (their index is still consumed, like `deriveNext`).
 */
export async function deriveBatch(
  mnemonicId: string,
  count: number,
  labelPrefix: string,
  group: string,
  startNumber = 1
): Promise<Omit<VaultKey, 'privateKey'>[]> {
  if (deriving) throw new Error('Another batch of addresses is being created')
  const n = Math.floor(count)
  if (!(n >= 1 && n <= MAX_DERIVE_BATCH)) throw new Error(`Count must be between 1 and ${MAX_DERIVE_BATCH}`)
  const prefix = labelPrefix.trim()
  if (!prefix) throw new Error('Label prefix is empty')
  deriving = true
  try {
    let s = requireUnlocked()
    const m = s.data.mnemonics.find((x) => x.id === mnemonicId)
    if (!m) throw new Error('Mnemonic not found')
    const seed = ethers.Mnemonic.fromPhrase(m.phrase, m.passphrase ?? undefined).computeSeed()
    const account = ethers.ethersHDNodeWallet.fromSeed(seed).derivePath("m/44'/195'/0'/0")
    const width = Math.max(2, String(startNumber + n - 1).length)
    const fresh: Omit<VaultKey, 'id' | 'createdAt'>[] = []
    let index = m.nextIndex
    const known = new Set(s.data.keys.map((k) => k.address))
    for (let made = 0; made < n; index++) {
      const child = account.deriveChild(index)
      const pk = child.privateKey.replace(/^0x/, '')
      const address = utils.crypto.pkToAddress(pk)
      if (known.has(address)) continue
      known.add(address)
      fresh.push({
        label: `${prefix} ${String(startNumber + made).padStart(width, '0')}`,
        address,
        privateKey: pk,
        source: 'hd',
        hd: { mnemonicId: m.id, index, path: TRON_PATH(index) },
        ...(group ? { group } : {})
      })
      made++
      if (made % 20 === 0) {
        await new Promise((r) => setImmediate(r))
        s = requireUnlocked() // locked meanwhile: nothing was saved, give up
      }
    }
    s = requireUnlocked()
    const live = s.data.mnemonics.find((x) => x.id === mnemonicId)
    if (!live) throw new Error('Mnemonic not found')
    const created = fresh.map((k) => addKey(k))
    live.nextIndex = Math.max(live.nextIndex, index)
    save()
    return created.map(strip)
  } finally {
    deriving = false
  }
}

/** Rename many vault keys with one save (ADR 0049). */
export function renameKeys(changes: { id: number; label: string }[]): void {
  const s = requireUnlocked()
  const byId = new Map(s.data.keys.map((k) => [k.id, k]))
  for (const c of changes) if (!byId.has(c.id)) throw new Error(`Key #${c.id} not found in vault`)
  for (const c of changes) byId.get(c.id)!.label = c.label.trim()
  if (changes.length) save()
}

/**
 * Derive one specific index of a mnemonic (e.g. to bring back a removed HD key).
 * Rejects when that index is already in the vault. nextIndex becomes max(nextIndex, index + 1).
 */
export function deriveAt(mnemonicId: string, index: number | string, label?: string) {
  const s = requireUnlocked()
  const m = s.data.mnemonics.find((x) => x.id === mnemonicId)
  if (!m) throw new Error('Mnemonic not found')
  const p = parseHdIndex(index)
  if (p.index === undefined) throw new Error(p.error)
  const i = p.index
  const existing = s.data.keys.find((k) => k.hd?.mnemonicId === m.id && k.hd.index === i)
  if (existing) throw new Error(`Index ${i} is already in the vault as #${existing.id}`)
  const path = TRON_PATH(i)
  const acc: any = TronWeb.fromMnemonic(m.phrase, path, m.passphrase ?? null)
  const key = addKey({
    label: label?.trim() || `${m.name}/${i}`,
    address: acc.address,
    privateKey: acc.privateKey.replace(/^0x/, ''),
    source: 'hd',
    hd: { mnemonicId: m.id, index: i, path }
  })
  m.nextIndex = Math.max(m.nextIndex, i + 1)
  save()
  return strip(key)
}

export async function createRandomKey(label: string) {
  const acc: any = await TronWeb.createAccount()
  const k = addKey({ label: label.trim() || 'random', address: acc.address.base58, privateKey: acc.privateKey, source: 'random' })
  save()
  return strip(k)
}

export function importPrivateKey(label: string, privateKey: string) {
  const pk = privateKey.trim().replace(/^0x/, '')
  if (!/^[0-9a-fA-F]{64}$/.test(pk)) throw new Error('Private key must be 64 hex characters')
  const address = TronWeb.address.fromPrivateKey(pk)
  if (!address) throw new Error('Invalid private key')
  const k = addKey({ label: label.trim() || 'imported', address, privateKey: pk.toLowerCase(), source: 'imported' })
  save()
  return strip(k)
}

export function addWatchOnly(label: string, address: string) {
  const a = address.trim()
  if (!TronWeb.isAddress(a) || !a.startsWith('T')) throw new Error('Invalid TRON address')
  const k = addKey({ label: label.trim() || 'watch', address: a, source: 'watch' })
  save()
  return strip(k)
}

export function addLedger(label: string, address: string, path: string, index: number) {
  const k = addKey({ label: label.trim() || `ledger ${index}`, address, source: 'ledger', ledger: { path, index } })
  save()
  return strip(k)
}

/** Copy keys.json entries into the vault as imported keys (skips addresses already there). */
export function importFromFile(entries: { address: string; privateKey: string }[]): { added: number; skipped: number } {
  const s = requireUnlocked()
  let added = 0
  let skipped = 0
  for (const e of entries) {
    if (s.data.keys.some((k) => k.address === e.address)) {
      skipped++
      continue
    }
    const pk = e.privateKey.replace(/^0x/, '')
    if (TronWeb.address.fromPrivateKey(pk) !== e.address) {
      skipped++
      continue
    }
    addKey({ label: 'from keys.json', address: e.address, privateKey: pk, source: 'imported' })
    added++
  }
  save()
  return { added, skipped }
}

export function renameKey(id: number, label: string): void {
  const s = requireUnlocked()
  const k = s.data.keys.find((x) => x.id === id)
  if (!k) throw new Error('Key not found in vault')
  k.label = label.trim()
  save()
}

/** Set (or clear with '') the group of vault keys. Group names are validated by the caller. */
export function setKeyGroups(changes: { id: number; group: string }[]): void {
  const s = requireUnlocked()
  for (const c of changes) {
    const k = s.data.keys.find((x) => x.id === c.id)
    if (!k) throw new Error('Key not found in vault')
    if (c.group) k.group = c.group
    else delete k.group
  }
  if (changes.length) save()
}

export function deleteKey(id: number): void {
  const s = requireUnlocked()
  const before = s.data.keys.length
  s.data.keys = s.data.keys.filter((k) => k.id !== id)
  if (s.data.keys.length === before) throw new Error('Key not found in vault')
  save()
}

export async function revealPrivateKey(id: number, password: string): Promise<string> {
  await verifyPassword(password)
  const k = getVaultKey(id)
  if (!k) throw new Error('Key not found in vault')
  if (!k.privateKey) throw new Error('Watch-only address has no private key')
  return k.privateKey
}

export async function revealMnemonic(id: string, password: string): Promise<{ phrase: string; passphrase?: string }> {
  await verifyPassword(password)
  const m = requireUnlocked().data.mnemonics.find((x) => x.id === id)
  if (!m) throw new Error('Mnemonic not found')
  return { phrase: m.phrase, passphrase: m.passphrase }
}

// ---------- backup (see docs/decisions/0023-backup.md) ----------

/** Secrets of the selected seeds (with their HD keys, address + index only) and single keys. Needs an unlocked vault. */
export function exportForBackup(sel: { mnemonicIds: string[]; keyIds: number[] }): Pick<BackupData, 'mnemonics' | 'keys'> {
  const s = requireUnlocked()
  const mnemonics = s.data.mnemonics
    .filter((m) => sel.mnemonicIds.includes(m.id))
    .map((m) => ({ id: m.id, name: m.name, phrase: m.phrase, passphrase: m.passphrase, nextIndex: m.nextIndex }))
  const keys: BackupKeyEntry[] = []
  for (const k of s.data.keys) {
    if (k.hd) {
      if (sel.mnemonicIds.includes(k.hd.mnemonicId))
        keys.push({ label: k.label, address: k.address, source: 'hd', hd: { mnemonicId: k.hd.mnemonicId, index: k.hd.index } })
    } else if (sel.keyIds.includes(k.id) && k.source !== 'ledger') {
      keys.push({ label: k.label, address: k.address, source: k.source as BackupKeyEntry['source'], privateKey: k.privateKey })
    }
  }
  return { mnemonics, keys }
}

const normPhrase = (p: unknown): string => String(p ?? '').trim().toLowerCase().split(/\s+/).join(' ')

/**
 * Validate a decrypted backup against the open vault and import what is missing (apply = true), or just report
 * (apply = false). Everything is validated before anything is written: a stored key whose private key does not give
 * its address, or an HD key that does not re-derive, rejects the whole backup. Existing entries are skipped.
 */
export function importBackupData(d: BackupData, apply: boolean): Pick<BackupPreview, 'seeds' | 'keys'> {
  const s = requireUnlocked()
  const idMap = new Map<string, string>() // backup mnemonic id -> vault mnemonic id
  const fresh: StoredMnemonic[] = []
  const seeds: BackupPreview['seeds'] = []
  const seenIds = new Set<string>()
  for (const m of d.mnemonics) {
    if (typeof m.id !== 'string' || seenIds.has(m.id)) throw new Error('Backup is malformed (seed ids)')
    seenIds.add(m.id)
    const phrase = normPhrase(m.phrase)
    if (!ethers.isValidMnemonic(phrase)) throw new Error(`Backup seed "${m.name}" is not a valid BIP39 mnemonic`)
    const nextIndex = Number.isInteger(m.nextIndex) && m.nextIndex >= 0 ? m.nextIndex : 0
    const have = s.data.mnemonics.find((x) => x.phrase === phrase && (x.passphrase || '') === (m.passphrase || ''))
    if (have) idMap.set(m.id, have.id)
    else {
      const id = randomBytes(6).toString('hex')
      idMap.set(m.id, id)
      fresh.push({ id, name: String(m.name || 'seed'), phrase, passphrase: m.passphrase || undefined, nextIndex, createdAt: Date.now() })
    }
    seeds.push({ name: String(m.name || 'seed'), words: phrase.split(' ').length, hasPassphrase: !!m.passphrase, hdKeys: 0, exists: !!have })
  }

  const toAdd: Omit<VaultKey, 'id' | 'createdAt'>[] = []
  const keys: BackupPreview['keys'] = []
  const addrs = new Set(s.data.keys.map((k) => k.address))
  for (const k of d.keys) {
    let key: Omit<VaultKey, 'id' | 'createdAt'>
    if (k.source === 'hd') {
      const src = d.mnemonics.find((m) => m.id === k.hd?.mnemonicId)
      if (!src || !k.hd || !Number.isInteger(k.hd.index) || k.hd.index < 0) throw new Error(`Backup key ${k.address} has no valid seed`)
      const acc: any = TronWeb.fromMnemonic(normPhrase(src.phrase), TRON_PATH(k.hd.index), src.passphrase ?? null)
      if (acc.address !== k.address) throw new Error(`Backup key ${k.address} does not match its seed at index ${k.hd.index}`)
      key = {
        label: String(k.label ?? ''), address: k.address, privateKey: acc.privateKey.replace(/^0x/, ''), source: 'hd',
        hd: { mnemonicId: idMap.get(src.id)!, index: k.hd.index, path: TRON_PATH(k.hd.index) }
      }
      seeds[d.mnemonics.indexOf(src)].hdKeys++
    } else if (k.source === 'random' || k.source === 'imported') {
      const pk = String(k.privateKey ?? '').replace(/^0x/, '')
      if (!/^[0-9a-fA-F]{64}$/.test(pk) || TronWeb.address.fromPrivateKey(pk) !== k.address)
        throw new Error(`Backup key ${k.address}: private key does not match the address`)
      key = { label: String(k.label ?? ''), address: k.address, privateKey: pk.toLowerCase(), source: k.source }
    } else if (k.source === 'watch') {
      if (!TronWeb.isAddress(k.address) || !String(k.address).startsWith('T')) throw new Error(`Backup watch-only address is invalid: ${k.address}`)
      key = { label: String(k.label ?? ''), address: k.address, source: 'watch' }
    } else throw new Error('Backup contains an unknown key type')
    const exists = addrs.has(key.address)
    keys.push({ label: key.label, address: key.address, source: k.source, exists })
    if (!exists) {
      addrs.add(key.address)
      toAdd.push(key)
    }
  }

  if (apply) {
    s.data.mnemonics.push(...fresh)
    for (const k of toAdd) {
      addKey({ ...k, label: k.label || k.source })
      if (k.hd) {
        const m = s.data.mnemonics.find((x) => x.id === k.hd!.mnemonicId)!
        m.nextIndex = Math.max(m.nextIndex, k.hd.index + 1)
      }
    }
    for (const m of d.mnemonics) {
      const mine = s.data.mnemonics.find((x) => x.id === idMap.get(m.id))!
      if (Number.isInteger(m.nextIndex)) mine.nextIndex = Math.max(mine.nextIndex, m.nextIndex)
    }
    save()
  }
  return { seeds, keys }
}
