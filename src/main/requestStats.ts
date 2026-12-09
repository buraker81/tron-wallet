/**
 * Request counter (ADR 0043, always on since ADR 0045): counts by `host endpoint` (query strings, addresses, ids and
 * API keys are never recorded), in memory, at most MAX_NAMES distinct names per map. With
 * `TRON_WALLET_DEBUG_REQUESTS=1` it is also exposed on `globalThis.__requestStats` so a driver (bench/requests.mjs)
 * can read it from the main process; the diagnostics panel reads it through `requestSnapshot()`.
 */
export const DEBUG_REQUESTS = process.env.TRON_WALLET_DEBUG_REQUESTS === '1'

export interface RequestStats {
  counts: Record<string, number>
  /** requests answered from the cache / shared with an in-flight one (see requestCache.ts) */
  saved: Record<string, number>
}

/** distinct names kept per map; further names count under OTHER so memory stays bounded */
export const MAX_NAMES = 200
export const OTHER = '(other)'

const stats: RequestStats = { counts: {}, saved: {} }
if (DEBUG_REQUESTS) (globalThis as any).__requestStats = stats

/** Replace anything that looks like an address, hash, id or key by `:x`. */
export function endpointName(path: string): string {
  return path
    .split('?')[0]
    .split('/')
    .map((s) => (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(s) || /^[0-9a-fA-F-]{32,}$/.test(s) || /^\d{5,}$/.test(s) || (s.length >= 20 && (s.match(/\d/g)?.length ?? 0) >= 3) ? ':x' : s))
    .join('/')
    .replace(/^\/+/, '')
}

function bump(map: Record<string, number>, key: string): void {
  if (key in map) map[key]++
  else if (Object.keys(map).length < MAX_NAMES) map[key] = 1
  else map[OTHER] = (map[OTHER] ?? 0) + 1
}

/** Well-known public hosts keep their name; any other host (custom node: may carry an API key or the user's own
 * server name in a subdomain) is reported as `custom-host`. */
const PUBLIC_HOST = /^(?:[a-z0-9-]+\.)*(?:trongrid\.io|tronscan\.org|tronscanapi\.com|tronstack\.io|binance\.com|binance\.vision|coingecko\.com|justlend\.org)$/i
export function hostName(host: string): string {
  const h = host.toLowerCase().replace(/:\d+$/, '')
  if (!PUBLIC_HOST.test(h)) return 'custom-host'
  // a subdomain that looks like a key / id is still masked
  return h.split('.').map((p) => (/^[0-9a-f-]{16,}$/.test(p) || (p.length >= 20 && (p.match(/\d/g)?.length ?? 0) >= 3) ? ':x' : p)).join('.')
}

export function recordRequest(host: string, path: string): void {
  bump(stats.counts, `${hostName(host)} ${endpointName(path)}`)
}

export function recordSaved(path: string): void {
  bump(stats.saved, endpointName(path))
}

/** Copy of the counters (diagnostics panel). */
export function requestSnapshot(): RequestStats {
  return { counts: { ...stats.counts }, saved: { ...stats.saved } }
}

export function resetRequestStats(): void {
  stats.counts = {}
  stats.saved = {}
}
