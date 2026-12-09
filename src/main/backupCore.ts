/**
 * Encrypted wallet backup file `tron-wallet-backup` v1 (docs/decisions/0023-backup.md). No Electron here, so it is
 * unit-testable; the dialogs live in backup.ts. Same primitives as vault v2: scrypt N=2^17 + AES-256-GCM, the whole
 * header (format, version, cipher, KDF) is the GCM AAD.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb } from 'node:crypto'
import { promisify } from 'node:util'
import * as vault from './vault'
import { exportContacts, importContacts } from './contacts'
import type { BackupData, BackupPreview, BackupResult, BackupSelection } from '../shared/types'

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>
const FORMAT = 'tron-wallet-backup' as const
const KDF = { N: 2 ** 17, r: 8, p: 1 }
export const MIN_BACKUP_PASSWORD = 12

interface BackupFile {
  format: typeof FORMAT
  version: 1
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string }
  cipher: 'aes-256-gcm'
  iv: string
  tag: string
  data: string
}

const deriveKey = (pw: string, salt: Buffer) => scrypt(pw, salt, 32, { ...KDF, maxmem: 256 * 1024 * 1024 })

const aad = (f: Pick<BackupFile, 'format' | 'version' | 'cipher' | 'kdf'>): Buffer =>
  Buffer.from(
    JSON.stringify({ format: f.format, version: f.version, cipher: f.cipher, kdf: { name: f.kdf.name, N: f.kdf.N, r: f.kdf.r, p: f.kdf.p, salt: f.kdf.salt } })
  )

export async function seal(data: BackupData, password: string): Promise<string> {
  const salt = randomBytes(16)
  const header = { format: FORMAT, version: 1 as const, cipher: 'aes-256-gcm' as const, kdf: { name: 'scrypt' as const, ...KDF, salt: salt.toString('hex') } }
  const key = await deriveKey(password, salt)
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(aad(header))
  const ct = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()])
  key.fill(0)
  const file: BackupFile = { ...header, iv: iv.toString('hex'), tag: c.getAuthTag().toString('hex'), data: ct.toString('base64') }
  return JSON.stringify(file, null, 2)
}

/** Header problems are plain errors; a failed authentication counts as a failed password attempt. */
export async function open(text: string, password: string): Promise<BackupData> {
  let f: any
  try {
    f = JSON.parse(text)
  } catch {
    throw new Error('Not a wallet backup file')
  }
  if (f?.format !== FORMAT) throw new Error('Not a wallet backup file')
  if (f.version !== 1) throw new Error(`Unsupported backup version: ${f.version}`)
  const k = f.kdf
  if (
    f.cipher !== 'aes-256-gcm' || k?.name !== 'scrypt' || k.N !== KDF.N || k.r !== KDF.r || k.p !== KDF.p ||
    !/^[0-9a-f]{32}$/.test(k.salt ?? '') || !/^[0-9a-f]{24}$/.test(f.iv ?? '') || !/^[0-9a-f]{32}$/.test(f.tag ?? '') || typeof f.data !== 'string'
  )
    throw new Error('Unsupported or damaged backup header')
  vault.checkNotBlocked()
  const key = await deriveKey(password, Buffer.from(k.salt, 'hex'))
  let plain: Buffer
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(f.iv, 'hex'))
    d.setAuthTag(Buffer.from(f.tag, 'hex'))
    d.setAAD(aad(f))
    plain = Buffer.concat([d.update(Buffer.from(f.data, 'base64')), d.final()])
  } catch {
    vault.failed()
  } finally {
    key.fill(0)
  }
  vault.succeeded()
  const data = JSON.parse(plain.toString('utf8')) as BackupData
  if (!data || !Array.isArray(data.mnemonics) || !Array.isArray(data.keys)) throw new Error('Backup content is malformed')
  return data
}

/** Build the encrypted file text for a selection. Needs the unlocked vault and its password. */
export async function buildBackup(
  sel: BackupSelection,
  vaultPassword: string,
  backupPassword: string
): Promise<{ text: string; seeds: number; keys: number; contacts: number }> {
  await vault.verifyPassword(vaultPassword)
  if (backupPassword.length < MIN_BACKUP_PASSWORD) throw new Error(`Backup password must be at least ${MIN_BACKUP_PASSWORD} characters`)
  if (backupPassword === vaultPassword) throw new Error('Use a backup password that differs from the vault password')
  const { mnemonics, keys } = vault.exportForBackup(sel)
  const contacts = sel.contacts ? exportContacts() : undefined
  if (!mnemonics.length && !keys.length && !contacts?.length) throw new Error('Nothing selected to back up')
  const data: BackupData = { createdAt: Date.now(), mnemonics, keys, contacts }
  return {
    text: await seal(data, backupPassword),
    seeds: mnemonics.length,
    keys: keys.filter((k) => k.source !== 'hd').length,
    contacts: contacts?.length ?? 0
  }
}

/** Decrypt and compare with the open vault. Writes nothing, returns no secrets. */
export async function previewBackup(text: string, backupPassword: string): Promise<BackupPreview> {
  const data = await open(text, backupPassword)
  const r = vault.importBackupData(data, false)
  return { createdAt: data.createdAt, ...r, contacts: data.contacts ? importContacts(data.contacts, false) : undefined }
}

export async function restoreBackup(text: string, backupPassword: string, vaultPassword: string): Promise<BackupResult> {
  await vault.verifyPassword(vaultPassword)
  const data = await open(text, backupPassword)
  // validate both parts before anything is written
  const plan = vault.importBackupData(data, false)
  const cplan = data.contacts ? importContacts(data.contacts, false) : undefined
  vault.importBackupData(data, true)
  if (data.contacts) importContacts(data.contacts, true)
  const keysNew = plan.keys.filter((k) => !k.exists).length
  const seedsNew = plan.seeds.filter((s) => !s.exists).length
  return {
    seeds: seedsNew,
    keys: keysNew,
    contacts: cplan ? cplan.total - cplan.existing : 0,
    skipped: plan.keys.length - keysNew + plan.seeds.length - seedsNew + (cplan?.existing ?? 0)
  }
}
