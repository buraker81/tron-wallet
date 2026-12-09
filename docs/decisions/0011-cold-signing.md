# ADR 0011: Cold / air-gapped signing (W11)

Status: accepted (2026-12-09). Branch `w11-cold-signing`. Roadmap entry: ADR 0001, "W11 decisions".

## Context

Keys can live on a machine that never talks to a node. The wallet needs a way to build a transaction on an online
instance, carry it to an offline instance, sign it there, and carry it back for broadcast, without a USB drive being
the only option (a phone camera or a second screen must work too).

## Decisions

### 1. Offline mode

- A persisted toggle (`offline.json` next to `keys.json`, mode 0600; env `OFFLINE_FILE` overrides). Header banner
  "offline mode: no node, price or history requests" while on.
- Enforced in **main**, not in the UI: `throttled()` and `checkedFetch()` in `ratelimit.ts` (the only paths to a
  provider, the price source and history) call `assertOnline()`, and `tw()` in `client.ts` does too. They throw
  `Offline mode is on: no network requests are made. Turn it off to use this feature.` A compromised renderer cannot
  bypass it. Live mode and alerts stop polling while it is on.
- Offline mode never contacts any host, including the explorer.
- Features that need the chain simply fail with the offline error (balances, estimates, history). The UI shows the
  sign-tx tab with the cold-signing tools.

### 2. What is done offline, and what never is

Offline: decode and review a transaction (locally, from `raw_data` / `raw_data_hex`), sign it with the chosen keys,
export it. **Never offline:** broadcast, permission lookup (`getSignWeight`), fee estimate, balance checks, recipient
checks that need chain data. Because the offline instance cannot read the account permission it only knows the owner
and the permission id; the review says so and flags a signer that is not the tx owner. The online side runs the
full check (`inspectTx` with `getSignWeight`) before broadcast, as today.

### 3. Export format

- **JSON envelope** (file `tron-tx-<txid8>-<stage>.json`):
  `{ "type": "tron-wallet-tx", "version": 1, "stage": "unsigned" | "signed", "network": "shasta", "createdAt": ms,
  "label": "...", "tx": { txID, raw_data, raw_data_hex, signature? } }`.
  Importers also accept a bare TRON tx JSON (TronWeb / wallet-cli), so the sign-tx tab keeps working with them.
  `network` is a hint only (a tx does not encode its network); import warns when it differs from the selected one.
- **Animated QR**: the same envelope, minified, is cut into chunks `tw1:<i>/<n>:<crc32>:<base64url data>`
  (1-based `i`, `n` total, `crc32` = CRC-32 of the whole payload as 8 lowercase hex chars, identical in every chunk,
  so it doubles as the transfer id). About 350 data chars per frame, error correction L, 3 frames per second,
  looping, with a frame counter. A payload that fits one frame is still `tw1:1/1:...`.
- Reassembly (`src/shared/qrChunks.ts`, pure): accepts frames in any order and repeated, ignores frames of another
  transfer id, reports progress (`have/n`), and verifies the CRC over the joined payload before returning it. The
  CRC catches missed or garbled frames, it is **not** an authentication code: security rests on the offline review
  and on `txCheck` (raw_data vs raw_data_hex vs txID), never on the checksum.

### 4. Why not BC-UR

UR (fountain-coded `ur:` with CBOR + bytewords) is the standard for hardware wallets and survives dropped frames, but
needs three libraries (cbor, bytewords, fountain), is Bitcoin-centric (TRON has no registered UR type, we would
invent one) and no partner device is involved. A TRON send is about 1 KB, so 3 to 6 plain frames loop in a couple of
seconds and a missed frame is seen on the next loop. The `tw1` format is small, tested and self-describing. The
version prefix leaves room to move to UR later.

### 5. QR decoder: jsQR

| | size (unpacked) | license | runtime needs | last release |
|---|---|---|---|---|
| **jsQR 1.4.0** | 280 KB | Apache-2.0 | pure JS, no deps | Nov 2025 |
| zxing-wasm 3.1.8 | 3.5 MB | MIT | wasm file, CSP `wasm-unsafe-eval`, wasm loading path | Nov 2026 |
| qr-scanner 1.4.2 | 520 KB | MIT | worker + own core | Nov 2022 |
| BarcodeDetector API | 0 | n/a | not available on Windows / Linux Chromium | n/a |

jsQR is enough for clean on-screen QR codes at the sizes we draw, needs no CSP relaxation, and is a renderer-only
dependency (devDependencies, bundled by Vite). zxing-wasm is more robust on blurry camera images but would force a
wasm asset and a looser CSP into a wallet; revisit if scanning proves unreliable. Encoding keeps using `uqr`.

### 6. Camera permission scope

- The camera is opened only after the user presses "scan with camera" (`getUserMedia({ video })` in the renderer),
  the stream is stopped when the scan finishes, is cancelled or the panel unmounts, and frames are decoded locally in
  the renderer; nothing is stored or sent.
- Main (W13 deny-all permission handlers) grants exactly one thing: permission `media` with `mediaTypes` containing
  only `video` (never audio), for the app's own renderer origin. Everything else stays denied. macOS also asks the
  OS for camera access (`NSCameraUsageDescription` in `electron-builder.yml`).

### 7. Expiration

- The unsigned tx is built with an expiration the user picks (1 h, 6 h, 12 h, 24 h minus 1 min: the chain maximum
  is 24 h). Default 6 h: long enough to carry it to the other machine, short enough to limit a stolen file.
- Warnings: on export (under 1 h), on offline import (time left; expired: signing is refused), on online import of
  the signed tx (under 2 min; expired: broadcast disabled). The offline machine's clock may drift; the review shows
  the absolute expiration and says the local clock is the one used.

### 8. Offline review

Computed locally from the tx (no `getSignWeight`): type, owner, decoded parameters (amount in TRX or token units from
the local token list, TRC20 `transfer` decoded, other contract calls as selector + words, vote list), memo, permission
id, expiration, txid, number of existing signatures, source network hint, and a list of this wallet's keys with
an "owner" tag. There is no auto-sign: the user picks keys and presses sign.

### 9. Scope of this workstream

Build unsigned: send TRX and send token from the sign-tx tab, through the same `BUILDERS` registry used by normal
sends (no new per-action logic). Other actions can export later through the same `buildUnsigned`. Offline signing
(also several offline signers in turn) and online broadcast reuse the existing sign and broadcast code.

## Consequences

- One new main module (`offline.ts`), one renderer dependency (jsQR), pure shared modules with tests.
- `execute()` (normal send) is untouched; nothing signs without the user pressing sign.
- `mockApi.ts` simulates offline mode and the unsigned build so the UI can be checked in a browser.
