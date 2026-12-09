/** Message signing helpers (pure, W22, docs/decisions/0022-messages.md): TIP-191 JSON, validation, verdicts. */

export const MESSAGE_STANDARD = 'TIP-191'
export const MAX_MESSAGE_CHARS = 100_000
/** java-tron validAccountName: at most 200 bytes */
export const MAX_ACCOUNT_NAME_BYTES = 200

export interface SignedMessage {
  address: string
  message: string
  /** 65 bytes r||s||v as hex, with 0x prefix */
  signature: string
  standard: typeof MESSAGE_STANDARD
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string }

const ADDRESS = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
const SIGNATURE = /^(0x)?[0-9a-fA-F]{130}$/

export const looksLikeSignature = (s: string): boolean => SIGNATURE.test(s.trim())

/** 0x-prefixed lowercase signature, or undefined when it is not 65 bytes of hex */
export function normalizeSignature(s: string): string | undefined {
  const t = s.trim()
  return SIGNATURE.test(t) ? '0x' + t.replace(/^0x/, '').toLowerCase() : undefined
}

export function checkMessage(message: string): string | undefined {
  if (message.length === 0) return 'the message is empty'
  if (message.length > MAX_MESSAGE_CHARS) return `the message is longer than ${MAX_MESSAGE_CHARS} characters`
  return undefined
}

/** the JSON a signer copies out (stable key order, 2 spaces) */
export const formatSigned = (s: Omit<SignedMessage, 'standard'>): string =>
  JSON.stringify({ address: s.address, message: s.message, signature: s.signature, standard: MESSAGE_STANDARD }, null, 2)

/** Parse a pasted signed-message JSON. `standard` may be missing (older tools) but must be TIP-191 when present. */
export function parseSignedMessage(text: string): Parsed<SignedMessage> {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: 'not valid JSON' }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'expected a JSON object' }
  const o = raw as Record<string, unknown>
  if (typeof o.message !== 'string') return { ok: false, error: 'missing "message" (string)' }
  const bad = checkMessage(o.message)
  if (bad) return { ok: false, error: bad }
  if (typeof o.signature !== 'string') return { ok: false, error: 'missing "signature" (hex string)' }
  const signature = normalizeSignature(o.signature)
  if (!signature) return { ok: false, error: 'signature must be 65 bytes of hex (130 characters)' }
  if (typeof o.address !== 'string' || !ADDRESS.test(o.address.trim())) {
    return { ok: false, error: 'missing or malformed "address" (base58, starts with T)' }
  }
  if (o.standard !== undefined && o.standard !== MESSAGE_STANDARD) {
    return { ok: false, error: `unsupported standard "${String(o.standard)}" (only ${MESSAGE_STANDARD})` }
  }
  return { ok: true, value: { address: o.address.trim(), message: o.message, signature, standard: MESSAGE_STANDARD } }
}

export type Verdict = 'match' | 'mismatch' | 'invalid' | 'unchecked'

/** recovered address vs the claimed one; `unchecked` when nobody claimed an address */
export function verdictOf(recovered: string | undefined, expected?: string): Verdict {
  if (!recovered) return 'invalid'
  const e = expected?.trim()
  if (!e) return 'unchecked'
  return recovered === e ? 'match' : 'mismatch'
}

/** Account name: non-empty, at most 200 bytes of UTF-8, no control characters. Returns the problem or undefined. */
export function checkAccountName(name: string): string | undefined {
  if (name.length === 0) return 'enter a name'
  if (name !== name.trim()) return 'no leading or trailing spaces'
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'no control characters'
  const bytes = new TextEncoder().encode(name).length
  if (bytes > MAX_ACCOUNT_NAME_BYTES) return `${bytes} bytes, the limit is ${MAX_ACCOUNT_NAME_BYTES}`
  return undefined
}

/** account_name on chain is hex; '' when unset */
export function decodeAccountName(hex: string | undefined): string {
  if (!hex) return ''
  const bytes = Uint8Array.from(hex.match(/../g)?.map((h) => parseInt(h, 16)) ?? [])
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}
