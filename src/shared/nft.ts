/**
 * TRC721 helpers that need no I/O (docs/decisions/0027-nft.md): URI resolution, which hosts may be fetched,
 * metadata JSON parsing with caps, a size-limited body reader and the Tronscan inventory page parser.
 */

export const DEFAULT_IPFS_GATEWAY = 'https://ipfs.io/ipfs/'
export const METADATA_MAX_BYTES = 256 * 1024
export const IMAGE_MAX_BYTES = 2 * 1024 * 1024
export const FETCH_TIMEOUT_MS = 10_000
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']

export interface NftAttribute {
  trait: string
  value: string
}

export interface NftMetadata {
  name?: string
  description?: string
  /** image reference as the metadata gives it (ipfs://, https://, data:), not fetched */
  image?: string
  externalUrl?: string
  attributes: NftAttribute[]
}

/** A gateway is an https URL; it is normalised to end with `/`. Throws on anything else. */
export function normalizeGateway(input: string | undefined): string {
  const g = (input ?? '').trim() || DEFAULT_IPFS_GATEWAY
  let u: URL
  try {
    u = new URL(g)
  } catch {
    throw new Error('IPFS gateway must be an https URL like https://ipfs.io/ipfs/')
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) {
    throw new Error('IPFS gateway must be a plain https URL like https://ipfs.io/ipfs/')
  }
  if (!isPublicHost(u.hostname)) throw new Error('IPFS gateway host must be a public host')
  return u.origin + (u.pathname.endsWith('/') ? u.pathname : u.pathname + '/')
}

/** localhost, .local / .internal names, private / loopback / link-local IPs are not fetched */
export function isPublicHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan')) return false
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (v4) {
    const n = v4.slice(1).map(Number)
    if (n.some((x) => x > 255)) return false
    const [a, b] = n
    return !(a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224)
  }
  if (h.includes(':')) {
    // IPv6 literal: loopback, unspecified, unique local, link local, IPv4-mapped
    return !(h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:'))
  }
  // decimal / hex single-number IPv4 forms
  if (/^(0x[0-9a-f]+|\d+)$/.test(h)) return false
  return true
}

export type ResolvedUri =
  | { kind: 'http'; url: string }
  | { kind: 'data'; mime: string; text?: string; base64?: string }
  | { kind: 'invalid'; reason: string }

/** ipfs:// → gateway, data: kept as is, http(s) accepted when the host is public, anything else invalid */
export function resolveNftUri(uri: string, gateway?: string): ResolvedUri {
  const s = String(uri ?? '').trim()
  if (!s || s === 'empty') return { kind: 'invalid', reason: 'no uri' }
  if (s.length > 4096 && !/^data:/i.test(s)) return { kind: 'invalid', reason: 'uri too long' }
  if (/^data:/i.test(s)) {
    const m = /^data:([^;,]*)((?:;[^;,]*)*),(.*)$/is.exec(s)
    if (!m) return { kind: 'invalid', reason: 'malformed data uri' }
    const mime = (m[1] || 'text/plain').toLowerCase()
    if (/;base64/i.test(m[2])) return { kind: 'data', mime, base64: m[3] }
    try {
      return { kind: 'data', mime, text: decodeURIComponent(m[3]) }
    } catch {
      return { kind: 'invalid', reason: 'malformed data uri' }
    }
  }
  if (/^ipfs:\/\//i.test(s)) {
    let path = s.slice('ipfs://'.length).replace(/^\/+/, '')
    if (/^ipfs\//i.test(path)) path = path.slice('ipfs/'.length)
    if (!/^[A-Za-z0-9]/.test(path)) return { kind: 'invalid', reason: 'malformed ipfs uri' }
    if (/(^|\/)\.\.(\/|$)/.test(path) || /[\s?#\\]/.test(path.split('/')[0])) return { kind: 'invalid', reason: 'malformed ipfs uri' }
    return { kind: 'http', url: normalizeGateway(gateway) + path }
  }
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return { kind: 'invalid', reason: 'not a url' }
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { kind: 'invalid', reason: `unsupported scheme ${u.protocol.replace(':', '')}` }
  if (u.username || u.password) return { kind: 'invalid', reason: 'uri has credentials' }
  if (!isPublicHost(u.hostname)) return { kind: 'invalid', reason: 'host is not public (local / private address)' }
  return { kind: 'http', url: u.toString() }
}

/** `{id}` placeholder of ERC1155-style URIs, harmless to support */
export const fillTokenId = (uri: string, tokenId: string): string => uri.replace(/\{id\}/g, tokenId)

const cap = (v: unknown, n: number): string | undefined => {
  if (typeof v === 'number' || typeof v === 'boolean') v = String(v)
  if (typeof v !== 'string') return undefined
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, '').trim()
  if (!s) return undefined
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

/** Reads the usual fields of an NFT metadata JSON; unknown fields are dropped, strings are length capped. */
export function parseNftMetadata(text: string): NftMetadata {
  let j: any
  try {
    j = JSON.parse(text)
  } catch {
    throw new Error('metadata is not valid JSON')
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('metadata JSON is not an object')
  const attrs: NftAttribute[] = []
  const raw = j.attributes ?? j.traits
  if (Array.isArray(raw)) {
    for (const a of raw.slice(0, 64)) {
      if (a && typeof a === 'object') {
        const value = cap(a.value, 120)
        if (value === undefined) continue
        attrs.push({ trait: cap(a.trait_type ?? a.trait ?? a.key, 60) ?? '', value })
      } else {
        const value = cap(a, 120)
        if (value !== undefined) attrs.push({ trait: '', value })
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw).slice(0, 64)) {
      const value = cap(v, 120)
      if (value !== undefined) attrs.push({ trait: cap(k, 60) ?? '', value })
    }
  }
  const out: NftMetadata = { attributes: attrs }
  const name = cap(j.name ?? j.title, 120)
  const description = cap(j.description, 2000)
  const image = cap(j.image ?? j.image_url ?? j.imageUrl, 4096)
  const ext = cap(j.external_url ?? j.externalUrl, 1000)
  if (name) out.name = name
  if (description) out.description = description
  if (image) out.image = image
  if (ext) out.externalUrl = ext
  return out
}

/** Read a response body up to `max` bytes; throws as soon as it is exceeded (the stream is cancelled). */
export async function readLimited(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0)
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => undefined)
      throw new Error(`response is larger than ${Math.round(max / 1024)} KiB`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}

/** Tronscan `trc721/token` page → token ids (+ the number the indexer says exist) */
export function parseIndexerPage(json: unknown): { total: number; ids: string[] } {
  const j = json as any
  const data: any[] = Array.isArray(j?.data) ? j.data : []
  const ids = data.map((d) => String(d?.token_id ?? '')).filter((x) => /^\d{1,78}$/.test(x))
  return { total: Number(j?.total ?? ids.length) || 0, ids }
}

export const isTokenId = (s: string): boolean => /^\d{1,78}$/.test(s.trim())

export const ERC721_ID = '80ac58cd'
export const ERC721_ENUMERABLE_ID = '780e9d63'
