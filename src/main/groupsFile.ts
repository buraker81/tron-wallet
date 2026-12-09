import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * groups.json (ADR 0046): `{ "<address>": "<group>" }` for the keys whose group does not live in the vault:
 * watch-only addresses and keys.json keys. Plain text, git-ignored, no secrets. Env override GROUPS_FILE.
 */
export const groupsPath = (keysFile: string): string => process.env.GROUPS_FILE || join(dirname(keysFile), 'groups.json')

let cache: { path: string; mtime: number; size: number; data: Record<string, string> } | undefined

export function readGroupFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {}
  try {
    const st = statSync(path)
    if (cache && cache.path === path && cache.mtime === st.mtimeMs && cache.size === st.size) return cache.data
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    const data: Record<string, string> = Object.create(null)
    if (raw && typeof raw === 'object' && !Array.isArray(raw))
      for (const [a, g] of Object.entries(raw)) if (typeof g === 'string' && g) data[a] = g
    cache = { path, mtime: st.mtimeMs, size: st.size, data }
    return data
  } catch {
    return {} // a damaged view-preference file must not break the key list
  }
}

export function writeGroupFile(path: string, data: Record<string, string>): void {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2))
  renameSync(tmp, path)
  cache = undefined
}
