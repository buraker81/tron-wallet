# ADR 0016: Multisig inbox (W16)

Status: accepted (2026-12-09). Branch `w16-multisig-inbox`. Roadmap entry: ADR 0001, "W16 decisions".

## Context

A multisig tx collects signatures over hours or days. Today a below-threshold result lives only in the renderer's
memory (`App.pending`), so it is lost on restart, has no progress view, and imports from files or cameras are not kept.

## Decisions

### 1. What goes into the inbox, and when

- **Pending result of an action** (`multisig.execute` ends below threshold): added automatically, source `run`.
- **Sign in sign-tx** (`signTx`): if the txid is already in the inbox, signatures are merged and progress updated.
  A tx that was not in the inbox is not added silently.
- **Explicit "save to inbox"** on any inspected tx in sign-tx (file, camera, paste, built here): source `import`
  (`envelope` when it came in a W11 envelope). This also works for a tx that is already ready.
- **Removed** by the user ("remove"), or automatically when `broadcastTx` returns ok (the txid is mined or on its way).
- Only the current network's items are listed; items of other networks stay stored and show up after switching.
- Never signs or broadcasts by itself. Signing and broadcasting use the existing `signTx` / `broadcastTx`.

### 2. Table (`inbox`, in `cache.sqlite`)

`network TEXT, txid TEXT, tx TEXT (tx JSON with signatures), owner TEXT, kind TEXT (contract type), label TEXT,
permission_id INTEGER, permission_name TEXT, threshold INTEGER, weight INTEGER, signers TEXT (JSON base58 list),
keys TEXT (JSON [{address, weight}] of the permission), expiration INTEGER, created INTEGER, updated INTEGER,
source TEXT ('run' | 'import' | 'envelope'), note TEXT`; primary key `(network, txid)`. The cache can be deleted at any
time, so the inbox is a convenience queue: the tx JSON can always be exported (file / QR) and re-imported.

### 3. Dedupe and merge

Key is `(network, txid)`. The txID covers `raw_data`, so equal txIDs are the same transaction and only the signature
sets differ. Merge = union of signatures (compared case-insensitively), original order first. A tx whose txID matches
but `raw_data_hex` differs is rejected. Merging is pure (`shared/inbox.ts`) and also applies when the same tx comes back
from another signer through a file or QR.

### 4. Progress

- **Online**: `getSignWeight` (via the `summarize` used by sign-tx) gives weight so far, threshold, permission keys
  and the approved list. `inboxRefresh` re-reads each non-expired item of the current network, one at a time (rate
  limit queue applies), and stores the result. A failing lookup keeps the old row.
- **Offline** (ADR 0011): the signers are recovered from the signatures (`ecRecover`). If the permission keys were
  stored earlier, weight = sum of the weights of recovered signers that are in `keys` (`shared/inbox.ts`
  `weightOf`); without keys the weight is unknown and only the signature count is shown.
- Display: "1 / 2 weight", a ready flag when `weight >= threshold`, and the keys of this wallet that are in the
  permission, can sign and have not signed (computed in the UI from the public key list).

### 5. Expiry

`expiration <= now` is computed on every list (the stored state is never trusted). Expired items stay visible, marked
"expired", cannot be signed or broadcast, and are not refreshed. They disappear only when the user removes them.
Items expiring in under an hour get a warning.

### 6. Export / import

Export uses the W11 envelope (`wrapTx`, stage `signed` when it carries signatures) as file or animated QR. Import goes
through the sign-tx import (`unwrapTx`); the user then chooses "save to inbox". Signature merging means that sending a
tx round the table of signers and importing each copy ends with one entry holding all signatures.

### 7. Non-goals

No server, no push to other signers, no detection of a tx broadcast by someone else (it just expires), no inbox in
offline mode beyond local listing and signing.
