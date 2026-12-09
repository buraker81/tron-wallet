/**
 * Request counter for development (ADR 0043). Active only with `TRON_WALLET_DEBUG_REQUESTS=1`; counts by
 * `host endpoint` (query strings, addresses, ids and API keys are never recorded) and is exposed on
 * `globalThis.__requestStats` so a driver (bench/requests.mjs) can read it from the main process.
 */
export const DEBUG_REQUESTS = process.env.TRON_WALLET_DEBUG_REQUESTS === '1'

export interface RequestStats {
  counts: Record<string, number>
  /** requests answered from the cache / shared with an in-flight one (see requestCache.ts) */
  saved: Record<string, number>
}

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

export function recordRequest(host: string, path: string): void {
  if (!DEBUG_REQUESTS) return
  const key = `${host} ${endpointName(path)}`
  stats.counts[key] = (stats.counts[key] ?? 0) + 1
}

export function recordSaved(path: string): void {
  if (!DEBUG_REQUESTS) return
  const key = endpointName(path)
  stats.saved[key] = (stats.saved[key] ?? 0) + 1
}
