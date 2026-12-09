# ADR 0023: encrypted wallet backup / restore file (W23)

Status: accepted (2026-12-09). Context: 0001 "W23 decisions", 0013 hardening (main-only dialogs, vault v2 primitives).

## Decision

### File format `tron-wallet-backup` v1
Single JSON file, written 0600 via `files.ts` (tmp + rename):

```
{ format: "tron-wallet-backup", version: 1,
  kdf: { name: "scrypt", N: 131072, r: 8, p: 1, salt: <hex 16 B> },
  cipher: "aes-256-gcm", iv: <hex 12 B>, tag: <hex 16 B>, data: <base64 ciphertext> }
```

- Key = scrypt(backup password, salt) with the vault v2 parameters. The reader only accepts exactly these KDF
  parameters (N, r, p), so a file cannot make us burn memory or accept a weak KDF.
- The AES-GCM AAD is the canonical JSON of `{ format, version, cipher, kdf }`. Any change to the header (version
  downgrade, weaker KDF, swapped salt) fails authentication, as does any change to iv, tag or data.
- Plaintext JSON: `{ createdAt, mnemonics[], keys[], contacts? }`.
  - mnemonic: `{ id, name, phrase, passphrase?, nextIndex }`
  - key: `{ label, address, source: hd | random | imported | watch, privateKey? (random / imported), hd? { mnemonicId, index } }`.
    HD keys carry **no** private key: restore re-derives them from the mnemonic. Watch-only entries carry none either.
  - contacts: the address book entries (id, label, address, network, note).
- No wallet state other than that is exported (no PQ state, no nodes, tokens, history, API keys).

### Passwords
- A separate **backup password**: min 12 characters, typed twice in the UI, and it must differ from the vault
  password (checked in main). The vault password is still required to export (re-entry, like "show private key"),
  because the file contains secrets in a form that outlives the vault.
- Restore needs the backup password and the vault password (the vault must be unlocked, the password is re-entered
  before anything is written). Wrong passwords of either kind go through the vault's failed-attempt backoff.

### Selection (export)
The user picks seeds (mnemonic + its HD keys), single keys (random / imported / watch-only) and whether to include
contacts. At least one item must be selected.

### Restore semantics
1. `backupPick` (main open dialog) remembers the chosen path **for this session only**; preview and restore read
   only that remembered path. A renderer-supplied path is never read or written (same rule as the removed PQ restore).
2. `backupPreview(backupPassword)` decrypts and returns counts, labels, addresses and `new` / `exists` per item. No
   secret leaves main; nothing is written.
3. `backupRestore(backupPassword, vaultPassword)` first validates **everything**, then writes with one vault save:
   every mnemonic is valid BIP39, every stored private key derives to its stated address, every HD key re-derives to
   its stated address (path `m/44'/195'/0'/0/i`). One mismatch rejects the whole restore (nothing imported).
4. Existing entries are skipped, never overwritten: a mnemonic with the same phrase + passphrase, a key whose
   address is already in the vault (HD keys of a skipped mnemonic attach to the vault's existing copy), a contact
   with the same address on an overlapping network. `nextIndex` becomes the max of both.
5. The result is `{ seeds, keys, contacts, skipped }`.

## Threats
- Stolen backup file: scrypt N=2^17 + a 12+ char password slows guessing; keep it off the machine holding the vault.
  The file is 0600 but is meant to be copied, so its protection is the password only.
- Tampered or downgraded file: header-as-AAD, fixed accepted KDF parameters, restore validates all addresses.
- Malicious renderer: cannot choose paths, cannot read secrets back (preview returns none), export needs the vault
  password.
- Password guessing through the UI: shared backoff with the vault (0.5 s doubling, cap 30 s).
- Not covered: malware on the host while the vault is unlocked; weak backup passwords beyond the length rule.

## W41: optional sections (2026-12-09)

Context: 0001 phase 15. The v1 file only carried seeds, keys and contacts; losing the machine also lost recurring
templates, invoices, NFT collections, the token list, custom nodes and spending policies.

### Format
Still `tron-wallet-backup` v1 and the same encryption. The plaintext gains **optional** keys; old readers ignore
unknown keys, and a backup without them restores exactly as before.

- `recurring`: recurring templates (as in `recurring.json`, with their `settled` marks)
- `invoices`: invoices (as in `invoices.json`, with attached txids)
- `nfts`: NFT collections (network, address, name, symbol, manual ids)
- `tokens`: user-added TRC20 / TRC10 tokens (the built-in USDT is never exported)
- `nodes`: **custom** nodes (name, network, host, key placement). The built-in TronGrid entries are exported only for
  their API key (see below). The selected node per network is not restored.
- `policies`: `{ "<network>:<address>": PolicyState }` (current policy; a scheduled loosening is dropped)

### Export
Every section has its own tick with its item count next to it. Nothing is ticked by default except what the
v1 UI already ticked (seeds, keys, contacts). The result lists counts per section.

**Node API keys** are a separate tick ("include API keys", labelled "contains secrets"). Unticked, `apiKey` is
absent from the file, not empty-but-present. Ticked, custom nodes carry their key and built-in nodes that have a key
are written as `{ id, builtin: true, apiKey, ... }`. A key typed straight into a host URL by the user travels with
that URL and cannot be separated from it; the tick text says so.

### Restore
The preview decrypts and shows per section `total / existing`. Each section has a tick (default on for every section
present, except node API keys: off). **Only ticked sections are applied.** Everything is validated before anything
is written: one invalid item in any ticked section (bad address, unknown network or token type, bad policy limit)
rejects the whole restore. The authenticated encryption protects the file as a whole; the per-item validation protects
against a file made by someone who knows the backup password, or by a buggy export.

Merge rules, never overwrite:
- recurring, invoices: an item whose `id` exists is skipped
- nfts: same network + address exists, skipped
- tokens: same id (`network:type:address`) exists or is the built-in USDT, skipped
- contacts: as in v1
- nodes: a custom node with the same network + host exists, skipped; new ones get a fresh id and are **not** genesis
  checked (restore is offline). A built-in node receives the backed-up API key only if its own key is empty, and only
  when the API-key tick is on at restore. Without that tick custom nodes come back without a key.
- policies: needs the unlocked vault (always true for a restore). For an account with no policy the imported policy is
  applied as a *tightening* from the empty policy (`requestChange`): limits and flags apply at once, a looser
  loosening-delay than the default 24 h waits through the delay. For an account that already has a policy the
  stricter-or-equal parts apply at once and anything looser is scheduled through that account's own cool-down, exactly
  like saving the policy in the policies tab. A policy equal to the current one is skipped. A restore therefore can
  never loosen a policy faster than the user could by hand.

Result: `{ seeds, keys, contacts, skipped, sections }` where `sections` holds the imported count per new section.

### Threats
- The API-key tick is the only way new secrets enter the file; the default is off at both ends.
- Importing policies cannot be used to drop protection: loosening goes through the cool-down.
