# 0013 Security hardening (W13)

Status: accepted. Source: read-only audit of main 9ee0b6f; decisions in 0001 ("W13 decisions").

## Changes

- **Electron**: `sandbox: true`; `will-navigate` / `will-redirect` blocked unless the target is the app origin;
  `setPermissionRequestHandler` and the check handler deny everything; `openExternal` only for `https:` URLs on
  the explorer hosts of `NETWORKS`. CSP adds `object-src 'none'; base-uri 'none'; form-action 'none'`.
- **Main-process confirmation**: on mainnet, TRX / TRC10 transfers, TRC20 calls (transfer, approve and any other
  contract call) and account permission updates open a native `dialog.showMessageBox` built from the tx as built in
  main (action, from, to, amount, token, network) before any signature. Same for the sign-tx tab. One dialog per tx
  (batch / migrate show one each). Testnets unchanged. Cancel = error "Cancelled in confirmation dialog".
- **PQ backup**: restore / test only accept a path that the main-process open dialog returned this session; restore
  needs the vault password and an explicit native confirmation when the backup signer is not this vault.
  Deleting / renewing a commitment needs the password.
- **CSV**: text cells starting with `= + - @ \t \r` get a `'` prefix (no numeric exception for text), also in the
  batch result CSV. Number-typed cells (amounts) are written as numbers and are not touched.
- **Files**: `nodes.json`, `contacts.json`, `tokens.json`, exported commitments are written 0600 via tmp + rename
  (`src/main/files.ts`).
- **Secrets in errors**: configured API keys are redacted from error text that reaches the UI (`redact.ts`).
  Non-localhost `http:` nodes get a warning in saveNode and in the nodes modal.
- **Vault v2**: the KDF header (name, N, r, p, salt) and version are AES-GCM additional authenticated data. v1 files
  (no AAD) still unlock and are rewritten as v2 on the next save. Failed password checks (unlock, reveal, verify)
  add an increasing delay (0.5 s doubling, capped at 30 s, reset on success).
- **multisig**: `raw_data.contract.length !== 1` is rejected in inspect / sign / broadcast.
- **Dependencies**: see the result section below.

## Compatibility

- vault.json v1 stays readable. After the first save the file is v2 and older builds can no longer read it.
- Backups made before this change restore as before, but need the vault password now.

## Dependency overrides

`overrides` in package.json pin `axios ^1.22.0` (tronweb pinned 1.18.0, 12 advisories) and `ws ^8.23.1` (ethers pinned 8.21.0). `npm audit --omit=dev` now reports 0. Build, unit tests and `npm run test:shasta` pass with the overrides. Revisit when tronweb / ethers release with patched pins (then drop the overrides).
