/**
 * Post-quantum crypto primitives for the backup file and commitments. No vault, no electron: pure functions
 * (unit-tested). Formats: docs/decisions/0003-pqc.md. Library: @noble/post-quantum (not independently audited);
 * X25519 / HKDF / AES-GCM come from node:crypto.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject
} from 'node:crypto'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import {
  BACKUP_CONTEXT,
  BACKUP_KDF_INFO,
  COMMITMENT_CONTEXT,
  buildStatement,
  parseStatement,
  type PqCommitment,
  type PqCommitmentCheck
} from '../shared/pqc'

const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64')
const unb64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'))
const sha256hex = (b: Uint8Array | string): string => createHash('sha256').update(b).digest('hex')
const utf8 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'utf8'))
const concat = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(Buffer.concat(parts))

/** short, human-comparable id of a public key (first 16 hex of sha256) */
export const fingerprint = (...parts: Uint8Array[]): string => sha256hex(concat(...parts)).slice(0, 16)

// ---------- X25519 helpers (raw 32-byte keys <-> node KeyObject) ----------

function x25519Public(raw: Uint8Array): KeyObject {
  return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(raw).toString('base64url') }, format: 'jwk' })
}
function x25519Private(sk: Uint8Array, pk: Uint8Array): KeyObject {
  return createPrivateKey({
    key: { kty: 'OKP', crv: 'X25519', d: Buffer.from(sk).toString('base64url'), x: Buffer.from(pk).toString('base64url') },
    format: 'jwk'
  })
}
function x25519Generate(): { sk: Uint8Array; pk: Uint8Array } {
  const { privateKey } = generateKeyPairSync('x25519')
  const jwk: any = privateKey.export({ format: 'jwk' })
  return { sk: new Uint8Array(Buffer.from(jwk.d, 'base64url')), pk: new Uint8Array(Buffer.from(jwk.x, 'base64url')) }
}

// ---------- recipient keys ----------

export interface RecipientPublic {
  x25519: string
  mlkem768: string
  fingerprint: string
}

const SK_PREFIX = 'tronpq-sk1:'

/** New recipient keypair. The secret text is returned once and never stored by the app. */
export function generateRecipient(): { publicKeys: RecipientPublic; secretText: string } {
  const x = x25519Generate()
  const k = ml_kem768.keygen()
  return {
    publicKeys: { x25519: b64(x.pk), mlkem768: b64(k.publicKey), fingerprint: fingerprint(x.pk, k.publicKey) },
    secretText: SK_PREFIX + b64(concat(x.sk, k.secretKey))
  }
}

function parseSecret(text: string): { xsk: Uint8Array; ksk: Uint8Array } {
  const t = text.trim()
  if (!t.startsWith(SK_PREFIX)) throw new Error('Not a recipient secret key (expected "tronpq-sk1:...")')
  const raw = unb64(t.slice(SK_PREFIX.length))
  if (raw.length !== 32 + (ml_kem768.lengths.secretKey ?? 2400)) throw new Error('Recipient secret key has the wrong length')
  return { xsk: raw.slice(0, 32), ksk: raw.slice(32) }
}

/** x25519 public key derived from a secret (to check a secret against a backup's recipient). */
function xPublicFromSecret(xsk: Uint8Array): Uint8Array {
  // node derives the public part from a PKCS8 private key
  const pub: any = createPublicKey(createPrivateKey({ key: pkcs8FromRaw(xsk), format: 'der', type: 'pkcs8' })).export({ format: 'jwk' })
  return new Uint8Array(Buffer.from(pub.x, 'base64url'))
}
const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const pkcs8FromRaw = (sk: Uint8Array): Buffer => Buffer.concat([PKCS8_X25519_PREFIX, Buffer.from(sk)])

// ---------- backup ----------

export interface SignerKeys {
  publicKey: Uint8Array
  secretKey: Uint8Array
}

export const generateSigner = (): SignerKeys => ml_dsa65.keygen()

export interface BackupFile {
  format: 'tron-wallet-pq-backup'
  version: 1
  createdAt: string
  recipient: RecipientPublic
  kem: { suite: 'X25519+ML-KEM-768'; ephemeralX25519: string; mlkemCiphertext: string }
  kdf: { name: 'HKDF-SHA256'; salt: string; info: string }
  cipher: { name: 'AES-256-GCM'; nonce: string; ciphertext: string; tag: string }
  signature: { alg: 'ML-DSA-65'; publicKey: string; signature: string; context: string }
}

const header = (f: BackupFile) =>
  JSON.stringify({ format: f.format, version: f.version, createdAt: f.createdAt, recipient: f.recipient, kem: f.kem, kdf: f.kdf })
const signedBytes = (f: BackupFile) => utf8(JSON.stringify({ header: header(f), cipher: f.cipher }))

function deriveKey(ssX: Uint8Array, ssK: Uint8Array, f: Pick<BackupFile, 'kem' | 'kdf'>): Buffer {
  const ikm = concat(ssX, ssK, unb64(f.kem.ephemeralX25519), unb64(f.kem.mlkemCiphertext))
  return Buffer.from(hkdfSync('sha256', ikm, unb64(f.kdf.salt), f.kdf.info, 32))
}

/** Encrypt `payload` to the recipient (hybrid X25519 + ML-KEM-768) and sign the file with the ML-DSA-65 signer. */
export function encryptBackup(payload: unknown, recipient: RecipientPublic, signer: SignerKeys, now = new Date()): BackupFile {
  const rx = unb64(recipient.x25519)
  const rk = unb64(recipient.mlkem768)
  if (rx.length !== 32 || rk.length !== (ml_kem768.lengths.publicKey ?? 1184)) throw new Error('Invalid recipient public keys')
  const eph = x25519Generate()
  const ssX = diffieHellman({ privateKey: x25519Private(eph.sk, eph.pk), publicKey: x25519Public(rx) })
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(rk)
  const salt = randomBytes(32)
  const nonce = randomBytes(12)
  const f: BackupFile = {
    format: 'tron-wallet-pq-backup',
    version: 1,
    createdAt: now.toISOString(),
    recipient,
    kem: { suite: 'X25519+ML-KEM-768', ephemeralX25519: b64(eph.pk), mlkemCiphertext: b64(cipherText) },
    kdf: { name: 'HKDF-SHA256', salt: b64(salt), info: BACKUP_KDF_INFO },
    cipher: { name: 'AES-256-GCM', nonce: b64(nonce), ciphertext: '', tag: '' },
    signature: { alg: 'ML-DSA-65', publicKey: b64(signer.publicKey), signature: '', context: BACKUP_CONTEXT }
  }
  const key = deriveKey(new Uint8Array(ssX), sharedSecret, f)
  const c = createCipheriv('aes-256-gcm', key, nonce)
  c.setAAD(Buffer.from(header(f), 'utf8'))
  const ct = Buffer.concat([c.update(JSON.stringify(payload), 'utf8'), c.final()])
  f.cipher.ciphertext = ct.toString('base64')
  f.cipher.tag = c.getAuthTag().toString('base64')
  f.signature.signature = b64(ml_dsa65.sign(signedBytes(f), signer.secretKey, { context: utf8(BACKUP_CONTEXT) }))
  key.fill(0)
  return f
}

export function parseBackup(json: string): BackupFile {
  let f: any
  try {
    f = JSON.parse(json)
  } catch {
    throw new Error('Not a JSON file')
  }
  if (f?.format !== 'tron-wallet-pq-backup') throw new Error('Not a tron-wallet PQ backup file')
  if (f.version !== 1) throw new Error(`Unsupported backup version ${f.version}`)
  if (f.kem?.suite !== 'X25519+ML-KEM-768' || f.kdf?.name !== 'HKDF-SHA256' || f.cipher?.name !== 'AES-256-GCM' || f.signature?.alg !== 'ML-DSA-65') {
    throw new Error('Unsupported algorithm suite in backup')
  }
  return f as BackupFile
}

export interface BackupCheck {
  signatureValid: boolean
  signerFingerprint: string
}

/** Verify the ML-DSA-65 signature (no secret needed). */
export function verifyBackup(f: BackupFile): BackupCheck {
  const pk = unb64(f.signature.publicKey)
  let ok = false
  try {
    ok = ml_dsa65.verify(unb64(f.signature.signature), signedBytes(f), pk, { context: utf8(f.signature.context) }) && f.signature.context === BACKUP_CONTEXT
  } catch {
    ok = false
  }
  return { signatureValid: ok, signerFingerprint: fingerprint(pk) }
}

/** Verify, then decrypt with the recipient secret text. Throws when the signature or the secret is wrong. */
export function decryptBackup<T = unknown>(f: BackupFile, secretText: string): T {
  if (!verifyBackup(f).signatureValid) throw new Error('Signature check failed: the file was modified or is not a valid backup')
  const { xsk, ksk } = parseSecret(secretText)
  const xpk = xPublicFromSecret(xsk)
  if (fingerprint(xpk, unb64(f.recipient.mlkem768)) !== f.recipient.fingerprint) {
    throw new Error('This secret key does not belong to this backup')
  }
  const ssX = diffieHellman({ privateKey: x25519Private(xsk, xpk), publicKey: x25519Public(unb64(f.kem.ephemeralX25519)) })
  const ssK = ml_kem768.decapsulate(unb64(f.kem.mlkemCiphertext), ksk)
  const key = deriveKey(new Uint8Array(ssX), ssK, f)
  try {
    const d = createDecipheriv('aes-256-gcm', key, unb64(f.cipher.nonce))
    d.setAAD(Buffer.from(header(f), 'utf8'))
    d.setAuthTag(Buffer.from(f.cipher.tag, 'base64'))
    const pt = Buffer.concat([d.update(Buffer.from(f.cipher.ciphertext, 'base64')), d.final()])
    return JSON.parse(pt.toString('utf8')) as T
  } catch {
    throw new Error('Decryption failed: wrong secret key or damaged file')
  } finally {
    key.fill(0)
  }
}

// ---------- commitment ----------

export const generateCommitmentKeys = (): SignerKeys => ml_dsa65.keygen()
export const publicKeyHash = (pk: Uint8Array): string => sha256hex(pk)

/** Build the statement and sign it with ML-DSA-65 and (via the callback) the TRON key. */
export async function makeCommitment(
  address: string,
  keys: SignerKeys,
  tronSign: (message: string) => Promise<string>,
  now = new Date()
): Promise<PqCommitment> {
  const statement = buildStatement(address, publicKeyHash(keys.publicKey), now.toISOString())
  const mldsa = ml_dsa65.sign(utf8(statement), keys.secretKey, { context: utf8(COMMITMENT_CONTEXT) })
  return {
    format: 'tron-wallet-pq-commitment',
    version: 1,
    statement,
    address,
    mldsa65PublicKey: b64(keys.publicKey),
    tronSignature: await tronSign(statement),
    mldsaSignature: b64(mldsa),
    digest: sha256hex(statement)
  }
}

/** Check both signatures and the key hash. `tronRecover` returns the address that signed the message. */
export async function verifyCommitment(c: PqCommitment, tronRecover: (message: string, signature: string) => Promise<string>): Promise<PqCommitmentCheck> {
  const fail = (error: string): PqCommitmentCheck => ({
    ok: false, tronSignatureValid: false, mldsaSignatureValid: false, keyHashMatches: false, address: c?.address ?? '', created: '', digest: '', error
  })
  try {
    if (c?.format !== 'tron-wallet-pq-commitment' || c.version !== 1) return fail('Not a v1 commitment file')
    const st = parseStatement(c.statement)
    const pk = unb64(c.mldsa65PublicKey)
    const keyHashMatches = st.publicKeySha256 === publicKeyHash(pk)
    let mldsaSignatureValid = false
    try {
      mldsaSignatureValid = ml_dsa65.verify(unb64(c.mldsaSignature), utf8(c.statement), pk, { context: utf8(COMMITMENT_CONTEXT) })
    } catch {
      mldsaSignatureValid = false
    }
    let tronSignatureValid = false
    try {
      tronSignatureValid = (await tronRecover(c.statement, c.tronSignature)) === st.address && c.address === st.address
    } catch {
      tronSignatureValid = false
    }
    const digest = sha256hex(c.statement)
    return {
      ok: keyHashMatches && mldsaSignatureValid && tronSignatureValid && digest === c.digest,
      tronSignatureValid, mldsaSignatureValid, keyHashMatches, address: st.address, created: st.created, digest
    }
  } catch (e: any) {
    return fail(e.message)
  }
}
