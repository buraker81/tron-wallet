# 0034 Test reliability (W36)

Status: done. No app behaviour changes; only tests, test config and scripts.

## Symptoms

- `npm test` sometimes reports one failed file with no useful error output.
- "Electron failed to install correctly" once.
- scrypt-heavy vault / backup tests time out on a loaded machine.
- Suspicion: tests sharing scratch files through env vars set at module level.

## Plan

1. Reproduce with repeated `vitest run`, with file-order shuffling, with `--pool=forks|threads`.
2. Fix root causes (below), no production-code changes.
3. `npm run check` = build + unit + e2e.

## Findings

Baseline (`npx vitest run`, 3 runs, forks pool): 1 of 3 failed, with "1 failed | 48 passed" and the error buried in
stdout noise.

1. **Unmocked `electron` import (the unnamed failing file, and "Electron failed to install").** `backup.test.ts`
   imports `src/main/backup.ts`, which imports `electron`. The real package resolves to a path string and, if its
   binary is missing or half extracted, runs `install.js` (a download) at import time. Several test files import
   `electron` in parallel workers, so the downloads raced on the same `dist/` folder: `failed to create directory
   ... File exists (os error 17)` then "Electron failed to install correctly". The test run also downloads ~100 MB
   into `node_modules` as a side effect.
2. **Order dependence inside files.** `--sequence.shuffle` (tests within a file) fails `backupMeta`, `policiesMain`
   and others. These files are narratives that share state by design (create vault, then save policy, ...), so
   within-file shuffling is not a meaningful check. File-level shuffle (`--sequence.shuffle.files`) is.
3. **Shared scratch name by pid.** `hardening.test.ts` used `tmpdir()/hardening-test-<pid>`, which collides when
   the pool is `threads` (same pid) or when a previous run crashed. Now `mkdtempSync`.
4. **Timeouts.** Vault tests do scrypt N=2^17 (about 0.5 to 2 s each, much more under load). Only some describes had
   a 60 s timeout; the rest used the 5 s default.

## Fixes

- `test/stubs/electron.ts` + `resolve.alias` in `vitest.config.ts`: unit tests never load the real package, so no
  binary and no download are needed. `vi.mock('electron', ...)` in individual tests still wins.
- `hardening.test.ts` scratch dir via `mkdtempSync`.
- `testTimeout` / `hookTimeout` 60 s globally (KDF cost stays at its production value; no security code touched).
- `npm run test:shuffle` (random file order) and `npm run check` (build + unit + e2e).

## Results

All runs with `node_modules/electron/path.txt` removed (the worst case for symptom 1):

| run set | before | after |
|---|---|---|
| `vitest run` (forks, default order, binary present) | 2/3 | 3/3 (after: binary absent) |
| shuffled file order, forks | not run | 10/10 |
| shuffled file order, threads | not run | 3/3 |
| default order, forks, binary absent | not run | 3/3 |

Within-file `--sequence.shuffle` is intentionally not supported (see finding 2).
