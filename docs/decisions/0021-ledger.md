# ADR 0021: Ledger hardware wallet, TRON app (W21)

Status: accepted (2026-12-09)

## Context
All keys live in this app (keys.json, encrypted vault). A hardware wallet keeps the private key on the device: the app
only ever sees the address and a signature. The roadmap (ADR 0001, W21) asks for the Ledger TRON app as a key source.

## Decision

### Libraries and transport
- `@ledgerhq/hw-app-trx` 6.38 (`Trx`: `getAddress`, `signTransaction`, `signTransactionHash`, `getAppConfiguration`,
  `signPersonalMessage`) and `@ledgerhq/hw-transport-node-hid-noevents` 6.36 (HID transport on `node-hid`). Both are
  main-process only and go to `dependencies`.
- `noevents` instead of `@ledgerhq/hw-transport-node-hid`: the full package adds the `usb` native module only for
  plug / unplug events; we poll on user action (a "connect" button), so one native module less to rebuild.
- `node-hid` 2.1.2 is N-API (`prebuild-install --runtime napi`): one prebuilt binary works for Node and every Electron
  version, so no per-Electron rebuild. electron-builder unpacks `*.node` from the asar automatically; if a platform has
  no prebuilt binary, `node-gyp rebuild` runs (needs a compiler). Linux users need the usual udev rules for Ledger.
- Transport sits behind a small `LedgerDevice` interface (`getAddress`, `getConfig`, `signTransaction`,
  `signTransactionHash`, `close`). The default factory opens the first HID device and wraps `Trx`; tests inject a fake.

### Derivation and storage
- Path `44'/195'/0'/0/i` (same as the software HD wallet and the TRON app default). Index range 0..99 in the UI.
- A ledger key is stored in the **vault** as `source: 'ledger'`, `address`, `ledger: {path, index}`, no `privateKey`.
  Nothing secret exists to store, but the vault already allocates ids, labels and rename / delete, and keeps entries
  out of sight while locked. No new file. Because the vault must be unlocked, ledger keys follow the same
  lock behaviour as watch-only entries.
- `canSign: true`. They count as held keys for `pickSigners` / `walletCanSign`, so a ledger key in a permission is picked
  automatically. The address is read from the device with on-screen confirmation when adding ("verify on device").
- The device account is re-checked at signing time: the returned signature is recovered (`ecRecover`) and must match the
  stored address, otherwise the user connected a different seed / the wrong passphrase and we refuse.

### Signing
- `multisig.signWith`: for a ledger key, `raw_data_hex` goes to the device and the 65-byte signature (r, s, v) is pushed to
  `tx.signature`. Permission_id lives inside `raw_data_hex`, so multisig works: the hash the device signs includes it.
  The weight check, "already signed" check and threshold logic are unchanged.
- Which APDU: `getAppConfiguration()` returns `allowData` (memo in `raw_data.data`), `allowContract` (TriggerSmartContract,
  i.e. TRC20 / contract calls), `signByHash`, `truncateAddress`. Rules (pure, `src/shared/ledger.ts`):
  1. Plain contracts the app can parse and display (TransferContract, TransferAssetContract, Freeze / Unfreeze V2,
     Delegate / Undelegate, Withdraw, Vote, AccountPermissionUpdate...) with no memo: `signTransaction`, the device shows
     the details.
  2. Memo present and `allowData` off, or TriggerSmartContract and `allowContract` off: tell the user which setting to
     enable on the device (or use hash signing when `signByHash` is on).
  3. A protobuf field larger than 250 bytes (`signTransaction` throws "Too many bytes to encode", e.g. long call data)
     or a device `0x6a80` (data invalid, contract type unknown to the app): fall back to `signTransactionHash` when
     `signByHash` is on, else a clear error naming the setting.
  4. Hash signing is **blind**: the device shows only the hash. Before sending, the host recomputes `sha256(raw_data_hex)`
     and requires it to equal `txID`; the review modal in the app (always on for mainnet) is the place the user checks
     the content. The UI says "blind signing: compare the hash on the device".
- Device errors are mapped to plain messages: no device, locked (`0x5515`), TRON app not open (`0x6e00`, `0x6d00`,
  `0x6e01`, `0x6511`), rejected on device (`0x6985`), invalid data (`0x6a80`), device disconnected, anything else with
  the status word.
- Access to the device is serialised (one APDU conversation at a time). Signing emits a `ledger-prompt` event
  (`{active, text}`) so the UI can show "confirm on your ledger" without blocking anything else.
- Out of scope now: message signing (W22 can use `signPersonalMessage` later), offline signing path (`signLocal` throws a
  clear "ledger keys sign online only" error), TIP-712, token metadata signatures (`tokenSignatures` stays empty).

### UI
Vault panel, new "ledger" section: connect (reads app config, shows version and the three settings), list addresses at
index range, per row "add" (with label), already-added rows marked. Without a device the section shows a connect state with
hints (unlock, open the TRON app). A key row of source `ledger` shows "ledger" and its path. Signing shows the
"confirm on device" bar from the `ledger-prompt` event. `mockApi.ts` has a fake device with two addresses and a signing
delay.

## Test strategy
- `test/ledger.test.ts`: path helpers, signature normalisation (v 0/1 or 27/28 to 27/28), signing-mode decision, error mapping,
  and the signing path with a fake `LedgerDevice` using a real secp256k1 key (signature recovers to the address,
  wrong-device case rejected, hash mismatch rejected).
- No device is available to the agent: real APDU traffic, the on-device display and node-hid in an Electron runtime
  are verified by the Electron smoke start (module loads, `list()` returns `[]`) and later by the user with a device.
- Nothing is ever broadcast in tests.

## Consequences
- Two new runtime dependencies (plus `node-hid`, `@ledgerhq/*` transitive, about 2 MB). Packaging needs a check on
  Windows / Linux (prebuilt binaries for node-hid napi exist for x64 and arm64 mac).
- Vault format gains an optional `ledger` field on keys (backwards compatible).

## Sources
- `@ledgerhq/hw-app-trx` 6.38.0 (npm; `lib/Trx.js` / `Trx.d.ts` read from the installed package: APDUs `0xe0 02/04/05/06/08`,
  config flags, 250-byte chunk limit); repo LedgerHQ/ledger-live `libs/ledgerjs/packages/hw-app-trx`.
- `@ledgerhq/hw-transport-node-hid-noevents` 6.36.0 (npm; depends on `node-hid` 2.1.2); `node-hid` README (N-API
  prebuilds via `prebuild-install --runtime napi`).
- LedgerHQ/app-tron (the device app: settings "allow data", "allow contract", "sign by hash", "truncate address";
  status words). Not re-fetched this session: the flags and status words above come from the library source.
- electron-builder: native modules are auto-unpacked from asar (`asarUnpack` not needed for `.node` files).

## W24: offline signing and message signing with a ledger key (decided 2026-12-09)

Supersedes the "Out of scope" line above for these two items (TIP-712 and token metadata stay out).

- **Offline (cold) signing**: `signLocal` (offline mode, ADR 0011) signs a ledger key on the device through the same
  `signOnDevice` as the online path. The device is local USB, so no node call is needed. `signOnDevice` already checks
  `sha256(raw_data_hex) == txID` and that the signature recovers to the stored address; `signLocal` becomes async and
  appends the signature (a key that already signed, found by `recoverSigners`, is skipped). It does not check the key
  against the tx's permission (same rule as software keys offline; the online side checks before broadcast). The
  summary's `approved` list is recovered from the signatures, so a ledger signature appears like any other. Watch-only
  keys still fail in `getKey`.
- **Message signing**: `LedgerDevice.signPersonalMessage(path, messageHex)` wraps `Trx.signPersonalMessage` (hw-app-trx
  6.38: the host sends a 4-byte big-endian length plus the UTF-8 bytes in 250-byte chunks, INS `0x08`, and returns the
  first 65 bytes of the response as `r || s || v`). The TIP-191 prefix (`"\x19TRON Signed Message:\n" + decimal length`)
  is applied **on the device**, not by the library, so it cannot be read from the installed package; TronWeb's
  `signMessageV2` / `verifyMessageV2` use that same prefix (`TronWeb.utils.message.TRON_MESSAGE_PREFIX`, keccak256).
  Therefore the main process **always verifies** the device signature with `Trx.verifyMessageV2(message, sig)` and
  requires the recovered address to equal the key's address; a mismatch (wrong seed, or an app version that hashes
  differently) is refused with a plain error and nothing is returned. The signature goes through `normalizeSignature`
  (v 0 / 1 to 27 / 28). The result JSON is identical to key signing: `{address, message, signature, standard: "TIP-191"}`.
  The device shows the message, so the prompt bar says "confirm the message on your ledger"; messages the device
  cannot display (very long) are rejected by the device and surface as a mapped error.
- `signMessage` in `messages.ts` becomes async (ledger path first, software key as before); the IPC channel and the
  renderer call are unchanged. The Messages tab lists ledger keys as signers (they are `canSign`) and shows the existing
  `ledger-prompt` bar while the device waits.
- Tests: fake-device unit tests for both paths (valid, wrong key, rejected, v = 0 / 1, offline signing with an existing
  signature skipped). No physical device was available: real APDU traffic and the on-screen display are for the user.
