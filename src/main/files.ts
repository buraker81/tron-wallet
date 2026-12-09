import { renameSync, writeFileSync } from 'node:fs'

/** Write a file readable by the owner only, via tmp + rename so a crash never leaves a half-written file. */
export function writePrivate(path: string, content: string): void {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, content, { mode: 0o600 })
  renameSync(tmp, path)
}
