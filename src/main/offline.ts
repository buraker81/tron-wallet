/** Persisted offline-mode toggle (`offline.json` next to keys.json, override OFFLINE_FILE). See ADR 0011. */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { keysPath } from './key'
import { isOffline, setOfflineFlag } from './offlineGuard'
import { setLive } from './live'

export const offlinePath = (): string => process.env.OFFLINE_FILE || join(dirname(keysPath()), 'offline.json')

/** Read the saved flag at startup. A file that exists but cannot be read keeps the app offline (fail closed). */
export function initOffline(): void {
  const path = offlinePath()
  if (!existsSync(path)) return
  try {
    setOfflineFlag(JSON.parse(readFileSync(path, 'utf8')).offline === true)
  } catch {
    setOfflineFlag(true)
  }
}

export const offlineStatus = (): { offline: boolean; path: string } => ({ offline: isOffline(), path: offlinePath() })

export function setOffline(on: boolean): { offline: boolean; path: string } {
  const path = offlinePath()
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify({ offline: !!on }), { mode: 0o600 })
  renameSync(tmp, path)
  setOfflineFlag(!!on)
  if (on) setLive(false, []) // stop block polling right away
  return offlineStatus()
}
