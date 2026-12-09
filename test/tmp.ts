import { rmSync } from 'node:fs'

/** Remove a test's temp folder. On Windows a SQLite / file handle still open in the test process makes rm fail with
 * EPERM; the folder is in the OS temp dir, so a failed cleanup is not a test failure. */
export function rmTemp(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch (e) {
    if (process.platform !== 'win32') throw e
  }
}
