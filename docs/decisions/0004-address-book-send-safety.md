# 0004 — Address book, send-safety guards, receive QR, command palette (W4)

Status: accepted (2026-12-09). Parent: `0001-wallet-flows-roadmap.md`, section W4.

## Contacts file

`contacts.json` next to `keys.json` (override `CONTACTS_FILE`), git-ignored, same pattern as `tokens.json`:

```json
{ "contacts": [ { "id": "c_<time36><rand>", "label": "exchange", "address": "T...", "network": "any", "note": "" } ] }
```

- `network` is `shasta | nile | mainnet | any`. A contact is shown / matched on the current network when its network
  is `any` or equal to it. Same address twice on one network is rejected.
- Addresses are validated (`TronWeb.isAddress`, normalised to base58). Labels are required, max 40 chars.
- IPC: `listContacts`, `saveContact` (add or update by id), `deleteContact`, `checkRecipient`.
- UI: a contacts modal (header button), "add to contacts" from the send form (when the typed address is valid and not
  yet saved) and from a history counterparty. The address picker in send forms lists own keys and contacts.

## Send guards

Two layers so the pure part stays testable and offline:

1. `src/shared/sendSafety.ts` (pure): `assessRecipient(input) -> Finding[]`. Input: the typed address, the sender
   address, own addresses, contacts (current network), past recipients (addresses the sender paid before) and the
   on-chain facts. No I/O.
2. `src/main/safety.ts` `checkRecipient(from, to)`: gathers the data and returns `{ findings, facts }`.
   - own keys: `listKeys()` (incl. watch-only); contacts: `contacts.ts`;
   - past recipients: outgoing counterparties from the SQLite history cache of the sender (`pastRecipients` in
     `historyCache.ts`). Cache only, no network: empty when the history was never synced, in which case "first time"
     is reported as "not in the synced history" (low severity, wording says so);
   - on-chain: `getAccount` (activated or not) and `getContract` (is a contract). Both failures degrade to "unknown"
     and add no finding; the check never blocks sending by itself.

Checks and severities (lookalike = `isLookalike(a, b, 3, 4)` from `anomaly.ts`, default poisoning parameters):

| Finding | Severity | UI |
|---|---|---|
| invalid address | high | send disabled (it already is today) |
| lookalike of a contact / own key / past recipient (different address) | high | red warning + confirm checkbox |
| recipient is a contract, TRX send | high | red warning + confirm checkbox |
| recipient is a contract, token send | medium | warning only (sending tokens to a contract can be intentional, but often is not) |
| sending to self | medium | warning only |
| not activated (activation fee 1.1 TRX: 1 TRX + 0.1 TRX bandwidth) | medium | warning with the fee |
| first time recipient (not own, not contact, not in past) | low | note |
| known recipient (contact label / own key) | info | positive line with the label |

Behaviour: findings render inline under the "to" field. `high` findings that need a confirm render a checkbox
("i checked the full address"); the send button stays disabled until it is ticked. The checkbox resets whenever the
address changes. Nothing else is blocked (warnings, not blocks), consistent with the roadmap. The check is debounced
(400 ms) and re-run when the address or the sender changes; a stale response is dropped.

Forms covered: send TRX, send token, contract tab (the `address` parameters of a call are not checked individually;
the contract address itself is the recipient of a call, and a lookalike check of it against contacts / past targets
is run with the same pipeline, but "is a contract" is expected there and is not reported). Delegate receiver uses
the same component (lookalike + activation) since it is also an address typed by hand.

## Receive QR

Library: `uqr` 0.1.x (unjs): MIT, zero dependencies, ~80 kB unpacked, pure TypeScript, runs offline. Compared with
`qrcode` (node + canvas deps, much bigger) and `qrcode-generator` (older API, no types). We only call `encode()` to
get the boolean matrix and draw it ourselves as an SVG `<path>` in React (no `dangerouslySetInnerHTML`). It is only
imported by the renderer, so it goes to `devDependencies` (Vite bundles it). ECC level `M`, plain address as
payload (what wallets and exchanges scan), black on white with a quiet zone so it scans in dark mode too.

UI: a "receive" button on the address panel opens a small modal with the QR, the full address in groups, the network,
a copy button, and a note that only the network of the address matters (same address on all TRON networks, so a
mainnet deposit needs mainnet selected).

## Command palette

Cmd/Ctrl+K toggles a modal with a text filter and a list; arrow keys move, Enter runs, Esc closes. Commands (built
from app state, pure matching in `src/shared/palette.ts`, tested): go to each tab; switch network; select address
(`#id label short`); copy selected address; show receive QR; open contacts / tokens / nodes; toggle theme;
refresh; toggle live. Contacts are listed as "copy <label>" entries. Matching: every whitespace-separated term must be
a case-insensitive substring of the title or keywords; earlier matches in the title rank higher. The shortcut is
handled in the renderer (`keydown` on window), so it also works in the browser preview.

## Rules kept

Hot files (`types.ts`, `index.ts`, `preload/index.ts`, `App.tsx`, `mockApi.ts`, `styles.css`) get append-only
additions; new code lives in new files (`contacts.ts`, `safety.ts`, `sendSafety.ts`, `palette.ts`, `Contacts.tsx`,
`Receive.tsx`, `Palette.tsx`, `RecipientGuard.tsx`).
