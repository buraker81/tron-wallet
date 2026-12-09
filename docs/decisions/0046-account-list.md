# 0046 Account list at scale (W49)

Status: accepted (2026-12-09). Roadmap: ADR 0001, phase 18.

## Problem

The sidebar renders every key as a full row, with all rows focusable and no way to find one. With 100-200 accounts
(HD derivations, watch-only entries) it is slow to scan and to render. This ADR adds search, sort, groups, a
hide-zero filter, keyboard navigation and a virtualised list.

## Decisions

**Pure logic in `src/shared/accountList.ts`** (unit tested): `matchesQuery`, `isZeroBalance`, `sortKeys`,
`arrangeRows`, `normalizeGroup`. The renderer only draws the rows it returns.

**Search.** One box above the list. Case-insensitive substring over address, label, group name and `#id`. A match on
the group name keeps the whole group. While a query is active, groups that contain a match are shown expanded
regardless of the collapsed state.

**Sort** (select, persisted in `localStorage` like other view settings): `default` (the order of `listKeys`),
`balance` (TRX, descending, unloaded last), `label` (case-insensitive, unlabelled last, then id). Sorting applies
inside each group. "Recent activity" is not offered: no cheap source exists (history lives in a per-account cache
that is only read for the selected account; reading it for 200 accounts would defeat the point). It can be added
when W45's columnar index exposes a last-seen time per address.

**Hide zero balances.** Toggle, persisted. A key is hidden only when its balance is loaded and TRX and every listed
token are 0. Unloaded or failed balances are never hidden, and neither is the selected key (so the main panel never
points at an invisible row). The header shows `shown / total`.

**Groups are labels only.** A group is a string (max 40 chars, trimmed, no control characters). It does not change
trust: watch-only stays watch-only (own `src-watch` tag, excluded from group totals and the wallet total, exactly as
today), signable and watch-only keys can share a group.

Storage, following the roadmap:
- signable keys that live in the vault (hd, random, imported, ledger): `group` field of the key in the encrypted vault
  data (`VaultKey.group`). Nothing new in plaintext about them.
- watch-only keys and `keys.json` keys: git-ignored local file `groups.json` next to `keys.json`, `{ "<address>":
  "<group>" }`, overridable with `GROUPS_FILE`. `keys.json` keys are plain text already, and watch-only entries
  carry no secret; keying by address keeps the file valid if ids change.
`listKeys` merges both into `PublicKey.group`. Group rename / delete touch both stores, and are refused while the
vault exists but is locked (it would otherwise leave half of a group behind). Vault backups do not carry groups yet
(they are a view preference, not a recovery need); open item.

Management UI: assign from the account header (`group` next to `rename`, with a datalist of existing groups); a
`groups` button in the list toolbar opens a small dialog to rename or delete groups (delete ungroups its keys, it
never removes keys). Group headers are collapsible (`aria-expanded`), show the count and the TRX total of the signable
keys in the group. The collapsed set is kept in `localStorage`.

**IPC.** `setKeyGroup(id, group)`, `renameGroup(from, to)`, `deleteGroup(name)`; schemas in `ipcSchema.ts`,
channels in the preload, mock in `mockApi.ts`. Group names are data only: never used in paths or queries.

**Keyboard.** The list is one tab stop (roving tabindex). ArrowUp / ArrowDown move, Home / End jump, PageUp /
PageDown move by a screenful, Enter / Space select an account or toggle a group header, `/` (outside inputs and
modals) focuses the search box, Escape in the search box clears it. Selection follows Enter, not the arrow keys, so
moving through 200 rows does not fire 200 account switches.

**Virtualisation.** Above 60 rows (headers count as rows) the list renders only the visible window plus an overscan of
6 rows, with spacer padding for the rest. Row heights are fixed (key row 66 px, group header 30 px), so offsets are
prefix sums and no measuring is needed. Below the threshold all rows render, with the same markup. The cursor row is
kept in view by adjusting `scrollTop`; focus is applied after render, so moving the cursor onto a row that is not
mounted still works. Hand-written, no library.

**Budget.** With `?mock=many` (200 accounts incl. watch-only): typing in the search box and scrolling produce no
renderer long task above 50 ms (Playwright `PerformanceObserver` `longtask`, e2e). Filtering is O(n) per keystroke on
a precomputed lowercase haystack.

## Non-goals

No change to trust rules, labels precedence (ADR 0032), balance loading or live mode. No drag-and-drop ordering.
