/**
 * Animated QR transfer: cut a text payload into frames and put it back together (ADR 0011).
 *
 *   tw1:<i>/<n>:<crc32>:<base64url data>      i = 1..n, crc32 = CRC-32 of the whole payload (8 hex chars)
 *
 * The CRC is the transfer id and the integrity check against missed or garbled frames. It is not authentication:
 * the receiver always reviews the decoded transaction.
 */

export const CHUNK_PREFIX = 'tw1'
export const DEFAULT_CHUNK_CHARS = 350

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true })

let table: Uint32Array | undefined
export function crc32(bytes: Uint8Array): string {
  if (!table) {
    table = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (const b of bytes) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8)
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromBase64Url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url')
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** Cut `payload` into frames of at most `maxChars` data characters each (always at least one frame). */
export function encodeChunks(payload: string, maxChars = DEFAULT_CHUNK_CHARS): string[] {
  if (maxChars < 16) throw new Error('chunk size too small')
  const bytes = enc.encode(payload)
  const crc = crc32(bytes)
  const data = toBase64Url(bytes)
  const n = Math.max(1, Math.ceil(data.length / maxChars))
  const out: string[] = []
  for (let i = 0; i < n; i++) out.push(`${CHUNK_PREFIX}:${i + 1}/${n}:${crc}:${data.slice(i * maxChars, (i + 1) * maxChars)}`)
  return out
}

export interface Chunk {
  i: number
  n: number
  crc: string
  data: string
}

/** Parse one scanned frame; undefined when it is not a tw1 frame at all. */
export function parseChunk(text: string): Chunk | undefined {
  const m = /^tw1:(\d{1,4})\/(\d{1,4}):([0-9a-f]{8}):([A-Za-z0-9_-]*)$/.exec(text.trim())
  if (!m) return undefined
  const i = Number(m[1])
  const n = Number(m[2])
  if (i < 1 || n < 1 || i > n) return undefined
  return { i, n, crc: m[3], data: m[4] }
}

export interface Assembly {
  crc?: string
  n?: number
  parts: Record<number, string>
}

export type AddResult =
  | { state: Assembly; status: 'progress'; have: number; n: number; fresh: boolean }
  | { state: Assembly; status: 'done'; payload: string }
  | { state: Assembly; status: 'ignored'; reason: 'not a tw1 frame' | 'other transfer' }
  | { state: Assembly; status: 'error'; message: string }

export const emptyAssembly = (): Assembly => ({ parts: {} })

/**
 * Add a scanned frame. Frames of another transfer (different crc or count) are ignored, so a stray QR does not
 * wreck a running scan; call with `emptyAssembly()` to start over. Immutable: returns the next state.
 */
export function addChunk(state: Assembly, text: string): AddResult {
  const c = parseChunk(text)
  if (!c) return { state, status: 'ignored', reason: 'not a tw1 frame' }
  if (state.crc !== undefined && (state.crc !== c.crc || state.n !== c.n)) {
    return { state, status: 'ignored', reason: 'other transfer' }
  }
  const fresh = !(c.i in state.parts)
  if (!fresh && state.parts[c.i] !== c.data) {
    return { state, status: 'error', message: `frame ${c.i} scanned twice with different content` }
  }
  const next: Assembly = { crc: c.crc, n: c.n, parts: { ...state.parts, [c.i]: c.data } }
  const have = Object.keys(next.parts).length
  if (have < c.n) return { state: next, status: 'progress', have, n: c.n, fresh }
  let joined = ''
  for (let i = 1; i <= c.n; i++) joined += next.parts[i]
  try {
    const bytes = fromBase64Url(joined)
    if (crc32(bytes) !== c.crc) return { state: emptyAssembly(), status: 'error', message: 'checksum mismatch: a frame was misread, scan again' }
    return { state: next, status: 'done', payload: dec.decode(bytes) }
  } catch {
    return { state: emptyAssembly(), status: 'error', message: 'frames could not be decoded, scan again' }
  }
}
