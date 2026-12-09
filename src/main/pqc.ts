/**
 * Post-quantum readiness (W3): exposure audit, PQ backup, PQ commitments. Crypto lives in pqcrypto.ts, state in the
 * vault (vault.pqState), formats in docs/decisions/0003-pqc.md. Secrets only leave this process inside the
 * encrypted backup file, or (recipient secret key) once to the user after password re-entry.
 */
import { dialog } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { writePrivate } from './files'
import * as vault from './vault'
import { getKey, listKeys } from './key'
import { balances } from './tron'
import { firstSent, signersOf } from './history'
import { tw } from './client'
import * as pq from './pqcrypto'
import {
  classifyExposure,
  sortByRisk,
  type ExposureRow,
  type PqBackupInfo,
  type PqBackupItems,
  type PqCommitment,
  type PqCommitmentCheck,
  type PqRestoreResult,
  type PqStatus
} from '../shared/pqc'

const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'))
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64')
const stamp = () => new Date().toISOString().slice(0, 10)

// ---------- status ----------

export function pqStatus(): PqStatus {
  if (!vault.isUnlocked()) return { unlocked: false, commitments: [] }
  const s = vault.pqState()
  return {
    unlocked: true,
    recipient: s.recipient && { fingerprint: s.recipient.fingerprint, createdAt: s.recipient.createdAt },
    signer: s.signer && { fingerprint: pq.fingerprint(unb64(s.signer.publicKey)), createdAt: s.signer.createdAt },
    commitments: Object.entries(s.commitments).map(([address, c]) => ({
      address,
      createdAt: c.createdAt,
      publicKeySha256: pq.publicKeyHash(unb64(c.publicKey)),
      hasStatement: !!c.commitment
    }))
  }
}

// ---------- exposure audit ----------

/** One row per key (keys.json + vault, watch-only included) on the current network. Read-only. */
export async function pqAudit(): Promise<ExposureRow[]> {
  const keys = listKeys()
  const base = await Promise.all(
    keys.map(async (k) => {
      const [sent, bal] = await Promise.allSettled([firstSent(k.address), balances(k.address)])
      return { k, sent, bal }
    })
  )
  // signer scan over every wallet account that sent something: which keys signed, when, for whom
  const seen = new Map<string, { at: number; accounts: Set<string> }>()
  const complete = new Map<string, boolean>()
  for (const { k, sent } of base) {
    if (sent.status !== 'fulfilled' || sent.value === null) continue
    try {
      const r = await signersOf(k.address)
      complete.set(k.address, r.complete)
      for (const [signer, at] of r.signers) {
        const e = seen.get(signer) ?? { at, accounts: new Set<string>() }
        e.at = Math.min(e.at, at)
        e.accounts.add(k.address)
        seen.set(signer, e)
      }
    } catch {
      // scan failed: this account falls back to "sent txs = exposed"
    }
  }
  const scanned = (a: string, firstSentAt: number | null) => firstSentAt === null || complete.has(a)
  const rows = base.map(({ k, sent, bal }) => {
    const firstSentAt = sent.status === 'fulfilled' ? sent.value : undefined
    const s = seen.get(k.address)
    return classifyExposure({
      address: k.address,
      canSign: k.canSign,
      firstSentAt,
      trx: bal.status === 'fulfilled' ? bal.value.trx : undefined,
      tokens:
        bal.status === 'fulfilled'
          ? bal.value.tokens.filter((t) => t.balance !== null).map((t) => ({ symbol: t.symbol, balance: t.balance as number }))
          : [],
      signature:
        firstSentAt !== undefined && (s || scanned(k.address, firstSentAt))
          ? { seenAt: s?.at, forAccounts: s ? [...s.accounts] : [], complete: complete.get(k.address) ?? firstSentAt === null }
          : undefined
    })
  })
  return sortByRisk(rows)
}

// ---------- backup ----------

/** Create (or replace) the recipient keypair. The secret key text is returned once and not stored. */
export async function pqGenerateRecipient(password: string): Promise<{ fingerprint: string; secretText: string }> {
  await vault.confirmPassword(password)
  const g = pq.generateRecipient()
  const s = vault.pqState()
  s.recipient = { ...g.publicKeys, createdAt: Date.now() }
  vault.pqSave()
  return { fingerprint: g.publicKeys.fingerprint, secretText: g.secretText }
}

/** Save text (the recipient secret key) through a save dialog. Returns the path, or undefined when cancelled. */
export async function pqSaveText(text: string, defaultName: string): Promise<string | undefined> {
  const r = await dialog.showSaveDialog({ defaultPath: defaultName, filters: [{ name: 'Text', extensions: ['txt', 'key'] }] })
  if (r.canceled || !r.filePath) return undefined
  writeFileSync(r.filePath, text.trim() + '\n', { mode: 0o600 })
  return r.filePath
}

/** Encrypt the chosen secrets to the recipient, sign, and write via a save dialog. */
export async function pqExportBackup(items: PqBackupItems, password: string): Promise<{ path?: string; mnemonics: number; keys: number }> {
  await vault.confirmPassword(password)
  const st = vault.pqState()
  if (!st.recipient) throw new Error('Generate a recipient key first')
  if (!st.signer) {
    const k = pq.generateSigner()
    st.signer = { publicKey: b64(k.publicKey), secretKey: b64(k.secretKey), createdAt: Date.now() }
    vault.pqSave()
  }
  const payload = vault.collectBackupSecrets(items.mnemonicIds, items.keyIds)
  const file = pq.encryptBackup(payload, st.recipient, { publicKey: unb64(st.signer.publicKey), secretKey: unb64(st.signer.secretKey) })
  const r = await dialog.showSaveDialog({ defaultPath: `tron-wallet-${stamp()}.tronpq.json`, filters: [{ name: 'PQ backup', extensions: ['json'] }] })
  if (r.canceled || !r.filePath) return { mnemonics: payload.mnemonics.length, keys: payload.keys.length }
  writeFileSync(r.filePath, JSON.stringify(file, null, 2), { mode: 0o600 })
  return { path: r.filePath, mnemonics: payload.mnemonics.length, keys: payload.keys.length }
}

function info(f: pq.BackupFile): PqBackupInfo {
  const c = pq.verifyBackup(f)
  const mine = vault.isUnlocked() ? vault.pqState().signer : undefined
  return {
    version: f.version,
    createdAt: f.createdAt,
    recipientFingerprint: f.recipient.fingerprint,
    signerFingerprint: c.signerFingerprint,
    signatureValid: c.signatureValid,
    signerIsThisVault: !!mine && pq.fingerprint(unb64(mine.publicKey)) === c.signerFingerprint
  }
}

/** Paths returned by the open dialog this session: restore / test only read these, never a renderer-supplied path. */
const pickedBackups = new Set<string>()
const pickedPath = (path: string): string => {
  if (!pickedBackups.has(path)) throw new Error('Choose the backup file again (restore only reads a file picked in this session)')
  return path
}

/** Pick a backup file and verify its signature (no secret needed). Undefined when cancelled. */
export async function pqPickBackup(): Promise<{ path: string; info: PqBackupInfo } | undefined> {
  const r = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'PQ backup', extensions: ['json'] }] })
  if (r.canceled || !r.filePaths[0]) return undefined
  const path = r.filePaths[0]
  pickedBackups.add(path)
  return { path, info: info(pq.parseBackup(readFileSync(path, 'utf8'))) }
}

/** Decrypt a picked backup with the recipient secret key text and import it into the unlocked vault. */
export async function pqRestoreBackup(path: string, secretText: string, password: string): Promise<PqRestoreResult> {
  await vault.confirmPassword(password)
  const f = pq.parseBackup(readFileSync(pickedPath(path), 'utf8'))
  const meta = info(f)
  if (!meta.signatureValid) throw new Error('The backup signature is invalid')
  if (!meta.signerIsThisVault) {
    const r = await dialog.showMessageBox({
      type: 'warning',
      title: 'Restore backup',
      message: 'This backup was not signed by this vault',
      detail: `Signer fingerprint: ${meta.signerFingerprint}\nRestoring imports the seeds and keys inside it. Continue only if you made this file.`,
      buttons: ['Cancel', 'Restore'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    if (r.response !== 1) throw new Error('Cancelled in the confirmation dialog')
  }
  const payload = pq.decryptBackup<any>(f, secretText)
  const res = vault.restoreBackupSecrets(payload)
  return { info: meta, ...res }
}

/** Decrypt only to check that the secret key opens the file; returns counts, imports nothing. */
export function pqTestBackup(path: string, secretText: string): { mnemonics: number; keys: number } {
  const payload = pq.decryptBackup<any>(pq.parseBackup(readFileSync(pickedPath(path), 'utf8')), secretText)
  return { mnemonics: payload.mnemonics?.length ?? 0, keys: payload.keys?.length ?? 0 }
}

// ---------- commitments ----------

const tronSigner = (privateKey: string) => async (message: string) => tw().trx.signMessageV2(message, privateKey)
const tronRecover = async (message: string, signature: string) => tw().trx.verifyMessageV2(message, signature)

/** New ML-DSA-65 keypair + statement for a key id, signed by the TRON key and the ML-DSA key. Kept in the vault. */
export async function pqCreateCommitment(id: number, renew = false, password?: string): Promise<PqCommitment> {
  if (renew) await vault.confirmPassword(password ?? '')
  const key = getKey(id) // throws for watch-only
  const st = vault.pqState()
  if (st.commitments[key.address] && !renew) throw new Error('A commitment for this address already exists')
  const keys = pq.generateCommitmentKeys()
  const c = await pq.makeCommitment(key.address, keys, tronSigner(key.privateKey))
  st.commitments[key.address] = { publicKey: b64(keys.publicKey), secretKey: b64(keys.secretKey), createdAt: Date.now(), commitment: c }
  vault.pqSave()
  return c
}

export function pqGetCommitment(address: string): PqCommitment | undefined {
  return vault.pqState().commitments[address]?.commitment as PqCommitment | undefined
}

export async function pqDeleteCommitment(address: string, password: string): Promise<void> {
  await vault.confirmPassword(password)
  delete vault.pqState().commitments[address]
  vault.pqSave()
}

export async function pqExportCommitment(address: string): Promise<string | undefined> {
  const c = pqGetCommitment(address)
  if (!c) throw new Error('No commitment for this address')
  const r = await dialog.showSaveDialog({ defaultPath: `commitment-${address}.json`, filters: [{ name: 'Commitment', extensions: ['json'] }] })
  if (r.canceled || !r.filePath) return undefined
  writePrivate(r.filePath, JSON.stringify(c, null, 2))
  return r.filePath
}

/** Verify a commitment JSON text (both signatures and the key hash). Needs no vault. */
export async function pqVerifyCommitment(json: string): Promise<PqCommitmentCheck> {
  let c: PqCommitment
  try {
    c = JSON.parse(json)
  } catch {
    return { ok: false, tronSignatureValid: false, mldsaSignatureValid: false, keyHashMatches: false, address: '', created: '', digest: '', error: 'Not valid JSON' }
  }
  return pq.verifyCommitment(c, tronRecover)
}

/** Open a commitment file and verify it. Undefined when cancelled. */
export async function pqVerifyCommitmentFile(): Promise<PqCommitmentCheck | undefined> {
  const r = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Commitment', extensions: ['json'] }] })
  if (r.canceled || !r.filePaths[0]) return undefined
  return pqVerifyCommitment(readFileSync(r.filePaths[0], 'utf8'))
}
