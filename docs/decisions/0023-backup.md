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
