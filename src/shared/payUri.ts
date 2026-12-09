/**
 * Payment request URI (this app's format, see docs/decisions/0017-payment-requests.md):
 *   tron:<address>[?amount=<decimal>][&token=<trx|TRC20 contract|TRC10 id>][&memo=<text>][&network=<id>]
 * Pure, no I/O. Amounts stay decimal strings (convert with toRawUnits against the token's decimals).
 */

export const MAX_URI_LENGTH = 1024
export const MAX_MEMO_BYTES = 128

export type PayNetwork = 'mainnet' | 'shasta' | 'nile'
const NETWORKS: PayNetwork[] = ['mainnet', 'shasta', 'nile']

export interface PayRequest {
  address: string
  /** decimal string, > 0 */
  amount?: string
  /** 'trx' (default), TRC20 contract (T...) or TRC10 id (digits) */
  token: string
  memo?: string
  network?: PayNetwork
}

export type PayParse = { ok: true; request: PayRequest } | { ok: false; error: string }

const ADDRESS = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
const AMOUNT = /^\d+(\.\d{1,18})?$/
const TRC10 = /^\d{1,20}$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/

const bytes = (s: string) => new TextEncoder().encode(s).length
const fail = (error: string): PayParse => ({ ok: false, error })

/** true when the text looks like a payment request (cheap check before parsing) */
export const isPayUri = (text: string): boolean => /^\s*tron:/i.test(text)

/** a token reference is valid when it is 'trx', a contract address or a TRC10 id */
export const validTokenRef = (t: string): boolean => t.toLowerCase() === 'trx' || ADDRESS.test(t) || TRC10.test(t)

export function parsePayUri(text: string): PayParse {
  const s = text.trim()
  if (s.length > MAX_URI_LENGTH) return fail('request is too long')
  const m = /^tron:(?:\/\/)?([^?#]*)(?:\?([^#]*))?$/i.exec(s)
  if (!m) return fail('not a tron: payment request')
  const address = m[1]
  if (!ADDRESS.test(address)) return fail('invalid address in request')

  const seen = new Set<string>()
  const params: Record<string, string> = {}
  for (const part of (m[2] ?? '').split('&')) {
    if (!part) continue
    const eq = part.indexOf('=')
    const rawKey = eq < 0 ? part : part.slice(0, eq)
    const rawVal = eq < 0 ? '' : part.slice(eq + 1)
    let key: string, val: string
    try {
      key = decodeURIComponent(rawKey).toLowerCase()
      val = decodeURIComponent(rawVal.replace(/\+/g, '%20'))
    } catch {
      return fail('malformed percent-encoding')
    }
    if (key.startsWith('req-')) return fail(`unsupported required parameter: ${key}`)
    if (seen.has(key)) return fail(`duplicate parameter: ${key}`)
    seen.add(key)
    params[key] = val
  }

  const req: PayRequest = { address, token: 'trx' }
  if ('amount' in params) {
    const a = params.amount
    if (!AMOUNT.test(a)) return fail('amount must be a plain decimal (no exponent, sign or grouping)')
    if (!/[1-9]/.test(a)) return fail('amount must be greater than zero')
    req.amount = a
  }
  if ('token' in params) {
    const t = params.token
    if (!validTokenRef(t)) return fail('token must be trx, a TRC20 contract address or a TRC10 id')
    req.token = t.toLowerCase() === 'trx' ? 'trx' : t
  }
  if ('memo' in params && params.memo !== '') {
    const memo = params.memo
    if (CONTROL.test(memo)) return fail('memo contains control characters')
    if (bytes(memo) > MAX_MEMO_BYTES) return fail(`memo is longer than ${MAX_MEMO_BYTES} bytes`)
    req.memo = memo
  }
  if ('network' in params) {
    const n = params.network.toLowerCase() as PayNetwork
    if (!NETWORKS.includes(n)) return fail('network must be mainnet, shasta or nile')
    req.network = n
  }
  return { ok: true, request: req }
}

/** Build the URI; throws on invalid fields so a bad request never reaches a QR code. */
export function buildPayUri(r: { address: string; amount?: string; token?: string; memo?: string; network?: PayNetwork }): string {
  const q: string[] = []
  const amount = r.amount?.trim()
  if (amount) q.push(`amount=${amount}`)
  if (r.token && r.token.toLowerCase() !== 'trx') q.push(`token=${encodeURIComponent(r.token)}`)
  const memo = r.memo?.trim()
  if (memo) q.push(`memo=${encodeURIComponent(memo)}`)
  if (r.network) q.push(`network=${r.network}`)
  const uri = `tron:${r.address}${q.length ? `?${q.join('&')}` : ''}`
  const p = parsePayUri(uri)
  if (!p.ok) throw new Error(p.error)
  return uri
}
