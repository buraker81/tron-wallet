/**
 * Offline mode flag and guard (ADR 0011). Kept dependency-free so `ratelimit.ts` can import it.
 * Every request to a node, the price source or the history API goes through `throttled()` / `checkedFetch()` /
 * `tw()`, and each of them calls `assertOnline()`. Persistence lives in `offline.ts`.
 */

let offline = false

export const OFFLINE_MESSAGE = 'Offline mode is on: no network requests are made. Turn it off to use this feature.'

export const isOffline = (): boolean => offline
export function setOfflineFlag(on: boolean): void {
  offline = on
}

export function assertOnline(): void {
  if (offline) throw new Error(OFFLINE_MESSAGE)
}
