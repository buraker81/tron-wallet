/**
 * Pure post-quantum readiness logic shared by main and renderer (no crypto, no network).
 * Formats are specified in docs/decisions/0003-pqc.md.
 */

// ---------- exposure audit ----------

export type ExposureStatus = 'exposed' | 'hash-only' | 'unknown'
export type RiskLevel = 'high' | 'medium' | 'low' | 'none' | 'unknown'

/** TRX at or above which an exposed address counts as high risk. */
export const HIGH_RISK_TRX = 1000

export interface ExposureInput {
  address: string
  canSign: boolean
  /** ms timestamp of the first tx this address sent; null = never sent anything; undefined = lookup failed */
  firstSentAt: number | null | undefined
  /** TRX balance; undefined when it could not be read */
  trx: number | undefined
  /** listed tokens with a non-null balance */
  tokens: { symbol: string; balance: number }[]
  /**
   * Signer scan (signatures recovered from the txs of the wallet's accounts). When given it decides exposure by the
   * key itself: `seenAt` = first time this key signed anything (own or co-signed tx); `complete` = every tx of this
   * address was scanned, so "sent txs but never signed by this key" is certain (owner moved to another key).
   */
  signature?: { seenAt?: number; forAccounts: string[]; complete: boolean }
}

export interface ExposureRow {
  address: string
  status: ExposureStatus
  risk: RiskLevel
  firstSentAt?: number
  trx?: number
  /** symbols of tokens with a positive balance */
  tokenSymbols: string[]
  advice: string
  /** other accounts this key co-signed for (its public key is on chain through them) */
  exposedVia?: string[]
  /** how exposure was decided */
  basis?: 'signatures' | 'sent-txs'
}

export function classifyExposure(input: ExposureInput): ExposureRow {
  const sig = input.signature
  if (!sig || input.firstSentAt === undefined) return { ...classifyBySent(input), basis: 'sent-txs' }
  const via = sig.forAccounts.filter((a) => a !== input.address)
  let firstSentAt: number | null | undefined = input.firstSentAt
  if (sig.seenAt !== undefined) firstSentAt = sig.seenAt
  else if (sig.complete || input.firstSentAt === null) firstSentAt = null
  const row = classifyBySent({ ...input, firstSentAt })
  if (row.status === 'hash-only' && input.firstSentAt !== null) {
    row.advice = 'This account sent txs, but they were signed by other keys (owner / active moved): this key itself never signed. ' + row.advice
  }
  if (via.length) row.advice = `Co-signed for ${via.length} other account${via.length > 1 ? 's' : ''}: its public key is on chain. ` + row.advice
  return { ...row, exposedVia: via.length ? via : undefined, basis: 'signatures' }
}

function classifyBySent(i: ExposureInput): ExposureRow {
  const tokenSymbols = i.tokens.filter((t) => t.balance > 0).map((t) => t.symbol)
  const hasTokens = tokenSymbols.length > 0
  const trx = i.trx
  const base = { address: i.address, trx, tokenSymbols }
  if (i.firstSentAt === undefined) {
    return { ...base, status: 'unknown', risk: 'unknown', advice: 'Could not read the history of this address; retry.' }
  }
  if (trx === undefined && !hasTokens) {
    return {
      ...base,
      status: i.firstSentAt === null ? 'hash-only' : 'exposed',
      risk: 'unknown',
      firstSentAt: i.firstSentAt ?? undefined,
      advice: 'Balance could not be read; retry to see the value at risk.'
    }
  }
  if (i.firstSentAt === null) {
    const funded = (trx ?? 0) > 0 || hasTokens
    return {
      ...base,
      status: 'hash-only',
      risk: funded ? 'low' : 'none',
      advice: funded
        ? 'Never signed: only a hash of the public key is on chain. Keep it that way: after the first spend this address is exposed, so do not reuse it.'
        : 'Never signed and empty. Fine as a fresh destination.'
    }
  }
  const base2 = { ...base, status: 'exposed' as const, firstSentAt: i.firstSentAt }
  const funded = (trx ?? 0) > 0 || hasTokens
  if (!funded) return { ...base2, risk: 'low', advice: 'Public key revealed, but the address is empty. Do not fund it again.' }
  const high = (trx ?? 0) >= HIGH_RISK_TRX || hasTokens
  return {
    ...base2,
    risk: high ? 'high' : 'medium',
    advice: i.canSign
      ? 'Public key revealed and funds on it. Plan a sweep to a never-used address (migration tab) before quantum attackers are practical, and avoid reusing addresses.'
      : 'Public key revealed and funds on it (watch-only: the owner of the key should move them to a never-used address).'
  }
}

const RISK_ORDER: Record<RiskLevel, number> = { high: 0, medium: 1, unknown: 2, low: 3, none: 4 }
export const sortByRisk = (rows: ExposureRow[]): ExposureRow[] =>
  [...rows].sort((a, b) => RISK_ORDER[a.risk] - RISK_ORDER[b.risk] || (b.trx ?? 0) - (a.trx ?? 0))

export function auditSummary(rows: ExposureRow[]): { exposed: number; hashOnly: number; unknown: number; trxAtRisk: number } {
  return {
    exposed: rows.filter((r) => r.status === 'exposed').length,
    hashOnly: rows.filter((r) => r.status === 'hash-only').length,
    unknown: rows.filter((r) => r.status === 'unknown').length,
    trxAtRisk: rows.filter((r) => r.status === 'exposed').reduce((s, r) => s + (r.trx ?? 0), 0)
  }
}

// ---------- commitment statement ----------

export const COMMITMENT_HEADER = 'tron-wallet-pq-commitment v1'
export const COMMITMENT_CONTEXT = 'tron-wallet-pq-commitment-v1'
export const BACKUP_CONTEXT = 'tron-wallet-pq-backup-v1'
export const BACKUP_KDF_INFO = 'tron-wallet-pq-backup v1'
export const ANCHOR_PREFIX = 'pqc1:'

export function buildStatement(address: string, publicKeySha256Hex: string, createdIso: string): string {
  return [COMMITMENT_HEADER, `address: ${address}`, `mldsa65-publickey-sha256: ${publicKeySha256Hex}`, `created: ${createdIso}`].join('\n')
}

export interface ParsedStatement {
  address: string
  publicKeySha256: string
  created: string
}

/** Strict parse: exactly the four lines of buildStatement, so a statement cannot smuggle extra claims. */
export function parseStatement(text: string): ParsedStatement {
  const lines = text.split('\n')
  if (lines.length !== 4 || lines[0] !== COMMITMENT_HEADER) throw new Error('Not a v1 commitment statement')
  const field = (line: string, name: string): string => {
    const prefix = `${name}: `
    if (!line.startsWith(prefix)) throw new Error(`Statement line "${name}" missing`)
    return line.slice(prefix.length)
  }
  const address = field(lines[1], 'address')
  const publicKeySha256 = field(lines[2], 'mldsa65-publickey-sha256')
  const created = field(lines[3], 'created')
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) throw new Error('Statement address is not a TRON address')
  if (!/^[0-9a-f]{64}$/.test(publicKeySha256)) throw new Error('Statement key hash must be 64 lowercase hex characters')
  if (Number.isNaN(Date.parse(created)) || new Date(created).toISOString() !== created) throw new Error('Statement timestamp must be ISO 8601 UTC')
  return { address, publicKeySha256, created }
}

/** Memo of the optional on-chain anchor: "pqc1:" + sha256(statement) hex. */
export const anchorMemo = (digestHex: string): string => `${ANCHOR_PREFIX}${digestHex}`

// ---------- shared shapes (IPC) ----------

export interface PqBackupItems {
  mnemonicIds: string[]
  keyIds: number[]
}

export interface PqStatus {
  /** vault unlocked (all PQ features need it) */
  unlocked: boolean
  recipient?: { fingerprint: string; createdAt: number }
  signer?: { fingerprint: string; createdAt: number }
  commitments: { address: string; createdAt: number; publicKeySha256: string; hasStatement: boolean }[]
}

export interface PqBackupInfo {
  version: number
  createdAt: string
  recipientFingerprint: string
  signerFingerprint: string
  signatureValid: boolean
  /** whether the signer key is the one of this vault (pin check) */
  signerIsThisVault: boolean
}

export interface PqRestoreResult {
  info: PqBackupInfo
  mnemonicsAdded: number
  mnemonicsSkipped: number
  keysAdded: number
  keysSkipped: number
}

export interface PqCommitment {
  format: 'tron-wallet-pq-commitment'
  version: 1
  statement: string
  address: string
  mldsa65PublicKey: string
  tronSignature: string
  mldsaSignature: string
  digest: string
}

export interface PqCommitmentCheck {
  ok: boolean
  tronSignatureValid: boolean
  mldsaSignatureValid: boolean
  keyHashMatches: boolean
  address: string
  created: string
  digest: string
  error?: string
}
