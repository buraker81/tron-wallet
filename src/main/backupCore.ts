/**
 * Encrypted wallet backup file `tron-wallet-backup` v1 (docs/decisions/0023-backup.md). No Electron here, so it is
 * unit-testable; the dialogs live in backup.ts. Same primitives as vault v2: scrypt N=2^17 + AES-256-GCM, the whole
 * header (format, version, cipher, KDF) is the GCM AAD.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb } from 'node:crypto'
import { promisify } from 'node:util'
import * as vault from './vault'
import { exportContacts, importContacts } from './contacts'
import { exportRecurring, importRecurring } from './recurring'
import { exportGroups, importGroups } from './groups'
import { exportInvoices, importInvoices } from './invoices'
import { exportCollections, importCollections } from './nft'
import { exportTokens, importTokens } from './tokens'
import { exportNodes, importNodes } from './nodes'
import { exportPolicies, importPolicies } from './policies'
import { BACKUP_SECTIONS } from '../shared/types'
import type { BackupData, BackupPreview, BackupResult, BackupSectionId, BackupSelection, RestoreSelection } from '../shared/types'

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
  // W41 sections are optional; when present they must have the right container type
  for (const id of BACKUP_SECTIONS) {
    const v = (data as any)[id]
    if (v !== undefined && !(id === 'policies' ? v && typeof v === 'object' && !Array.isArray(v) : Array.isArray(v))) throw new Error('Backup content is malformed')
  }
  if (data.contacts !== undefined && !Array.isArray(data.contacts)) throw new Error('Backup content is malformed')
  return data
}

/** Build the encrypted file text for a selection. Needs the unlocked vault and its password. */
export async function buildBackup(
  sel: BackupSelection,
  vaultPassword: string,
  backupPassword: string
): Promise<{ text: string; seeds: number; keys: number; contacts: number; sections: Partial<Record<BackupSectionId, number>> }> {
  await vault.verifyPassword(vaultPassword)
  if (backupPassword.length < MIN_BACKUP_PASSWORD) throw new Error(`Backup password must be at least ${MIN_BACKUP_PASSWORD} characters`)
  if (backupPassword === vaultPassword) throw new Error('Use a backup password that differs from the vault password')
  const { mnemonics, keys } = vault.exportForBackup(sel)
  const contacts = sel.contacts ? exportContacts() : undefined
  const data: BackupData = { createdAt: Date.now(), mnemonics, keys, contacts }
  const sections: Partial<Record<BackupSectionId, number>> = {}
  const put = <K extends BackupSectionId>(id: K, on: boolean | undefined, get: () => NonNullable<BackupData[K]>) => {
    if (!on) return
    const v = get()
    const n = Array.isArray(v) ? v.length : Object.keys(v).length
    if (n === 0) return // an empty section is not written
    data[id] = v
    sections[id] = n
  }
  put('recurring', sel.recurring, exportRecurring)
  put('invoices', sel.invoices, exportInvoices)
  put('nfts', sel.nfts, exportCollections)
  put('tokens', sel.tokens, exportTokens)
  put('nodes', sel.nodes, () => exportNodes(sel.nodeKeys === true))
  put('policies', sel.policies, exportPolicies)
  put('groups', sel.groups, exportGroups)
  if (!mnemonics.length && !keys.length && !contacts?.length && !Object.keys(sections).length) throw new Error('Nothing selected to back up')
  return {
    text: await seal(data, backupPassword),
    seeds: mnemonics.length,
    keys: keys.filter((k) => k.source !== 'hd').length,
    contacts: contacts?.length ?? 0,
    sections
  }
}

/** Dry-run or apply one optional section; `sel` decides which of them run and whether node keys are read. */
function runSections(data: BackupData, sel: RestoreSelection | undefined, apply: boolean) {
  const on = (id: BackupSectionId) => data[id] !== undefined && (sel?.[id] ?? true)
  const out: NonNullable<BackupPreview['sections']> = {}
  if (on('recurring')) out.recurring = importRecurring(data.recurring!, apply)
  if (on('invoices')) out.invoices = importInvoices(data.invoices!, apply)
  if (on('nfts')) out.nfts = importCollections(data.nfts!, apply)
  if (on('tokens')) out.tokens = importTokens(data.tokens!, apply)
  if (on('nodes')) {
    const r = importNodes(data.nodes!, apply, sel?.nodeKeys === true)
    out.nodes = { total: r.total, existing: r.existing, secrets: r.secrets }
  }
  if (on('groups')) out.groups = importGroups(data.groups!, apply)
  if (on('policies')) {
    const r = importPolicies(data.policies!, apply)
    out.policies = { total: r.total, existing: r.existing, scheduled: r.scheduled }
  }
  return out
}

/** Decrypt and compare with the open vault. Writes nothing, returns no secrets. */
export async function previewBackup(text: string, backupPassword: string): Promise<BackupPreview> {
  const data = await open(text, backupPassword)
  const r = vault.importBackupData(data, false)
  const sections = runSections(data, undefined, false)
  return {
    createdAt: data.createdAt,
    ...r,
    contacts: data.contacts ? importContacts(data.contacts, false) : undefined,
    ...(Object.keys(sections).length ? { sections } : {})
  }
}

export async function restoreBackup(text: string, backupPassword: string, vaultPassword: string, sel?: RestoreSelection): Promise<BackupResult> {
  await vault.verifyPassword(vaultPassword)
  const data = await open(text, backupPassword)
  const wallet = sel?.wallet ?? true
  const withContacts = !!data.contacts && (sel?.contacts ?? true)
  // validate every ticked part before anything is written
  const plan = wallet ? vault.importBackupData(data, false) : { seeds: [], keys: [] }
  const cplan = withContacts ? importContacts(data.contacts!, false) : undefined
  const splan = runSections(data, sel, false)
  if (!wallet && !withContacts && !Object.keys(splan).length) throw new Error('Nothing selected to restore')
  if (wallet) vault.importBackupData(data, true)
  if (withContacts) importContacts(data.contacts!, true)
  runSections(data, sel, true)
  const keysNew = plan.keys.filter((k) => !k.exists).length
  const seedsNew = plan.seeds.filter((s) => !s.exists).length
  const sections: Partial<Record<BackupSectionId, number>> = {}
  let skipped = plan.keys.length - keysNew + plan.seeds.length - seedsNew + (cplan?.existing ?? 0)
  for (const [id, r] of Object.entries(splan) as [BackupSectionId, { total: number; existing: number }][]) {
    sections[id] = r.total - r.existing
    skipped += r.existing
  }
  return {
    seeds: seedsNew,
    keys: keysNew,
    contacts: cplan ? cplan.total - cplan.existing : 0,
    skipped,
    ...(Object.keys(sections).length ? { sections } : {})
  }
}

/** Item counts per optional section for the export dialog; `nodeKeys` = nodes (custom or built-in) that hold an API key. */
export function backupCounts(): Record<BackupSectionId, number> & { nodeKeys: number } {
  let policies = 0
  try {
    policies = Object.keys(exportPolicies()).length
  } catch {
    /* vault locked */
  }
  return {
    recurring: exportRecurring().length,
    invoices: exportInvoices().length,
    nfts: exportCollections().length,
    tokens: exportTokens().length,
    nodes: exportNodes(false).length,
    nodeKeys: exportNodes(true).filter((n) => n.apiKey).length,
    policies,
    groups: (() => {
      try {
        return exportGroups().length
      } catch {
        return 0 // vault locked
      }
    })()
  }
}
