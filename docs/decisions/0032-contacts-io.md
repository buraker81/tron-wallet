# 0032 Contacts import / export, consistent labels, notes and tags (W34)

Status: accepted (2026-12-09). Roadmap: ADR 0001 phase 11.

## Context

Contacts live in `contacts.json` and are edited one by one. Moving an address book between machines or from a
spreadsheet needs a file format, and an import is a poisoning vector: a file can carry a lookalike of an address the
user already trusts. Labels for an address are also resolved ad hoc in several places (history, review, tx lookup,
history CSV), with different winners when sources overlap.

## Decisions

### Formats

- CSV: header `address,name,note,tags`, UTF-8, optional BOM, CRLF or LF, RFC 4180 quoting (`"` doubled, newlines
  allowed inside quotes). Tags are separated by `;`. Export runs every text cell through `csvCell` (formula guard); on
  import a single leading `'` added by that guard is removed again so a round trip is lossless.
- JSON: `{ "version": 1, "contacts": [ { address, name, note, tags[], network } ] }`. A bare array and the app's own
  `contacts.json` shape (`label` instead of `name`) are accepted too.
- Format is detected from the content (`{` / `[` = JSON). CSV has no network column: imported contacts get network
  `any`; JSON keeps `network` when it is valid. Files over 5 MB or 5000 rows are refused.
- No private data besides what the user typed is in the file. Exports contain addresses and labels only.

### Validation (per row)

Name 1-40 characters, note up to 200, tags up to 8 per contact (trimmed, lower-cased, 1-24 characters, no `,` or `;`,
deduplicated), address must pass the TronWeb base58check check (hex `41...` is converted). A row that fails is
`invalid` with the reason; a duplicate address inside the file is `invalid` (later row). The pure module takes the
address validator as a parameter; main supplies TronWeb, and **main validates again when applying**.

### Conflict preview (nothing applies silently)

Each row is matched with an existing contact by address on an overlapping network (same rule as `saveContact`).
Status: `new` (no match), `changed` (match with a different name / note / tags; shown old vs new, network of the
existing contact kept), `identical` (no-op), `invalid`, `lookalike` (new address whose first / last characters match an existing contact or key
address, using `isLookalike` with the anomaly prefix / suffix settings; a warning that the file might be poisoning the
address book). Default selection: `new` and `changed` ticked, `lookalike` **not** ticked and marked high severity, `identical` /
`invalid` not selectable. The user can tick a lookalike only deliberately. Import never deletes contacts.

### Main process flow

Same as backup (ADR 0023, 0013): the renderer never supplies a path. `contactsImportPick()` opens the open dialog,
keeps the path in main, parses and returns the preview rows (with an index each). `contactsImportApply(indexes)` re-reads
the same file, recomputes the preview (the file may have changed, contacts too), applies only the ticked indexes that are
still `new` / `changed` (or `lookalike` when ticked), and returns the new state plus counts. `contactsExport(format)`
uses a save dialog; it writes the file with `writePrivate`.

### Notes and tags

`Contact` gains optional `tags: string[]` (`note` already exists). An old `contacts.json` loads unchanged (missing tags =
none) and is rewritten with tags on the next save. The modal gets a tags field (comma separated), tag chips that filter
the list, and the filter box also matches tags and notes. Search by tag in the command palette is not part of this change.

### Labels across the app

One resolver (`src/shared/labels.ts`), precedence, highest first:

1. own key (signable here: keys.json, vault, Ledger)
2. contact (user typed it, valid on the current network)
3. watch-only entry (a **watched address is not trusted**: it never outranks a contact, and nothing in a label makes it
   count as own; CLAUDE.md "Watch-only is not trust")
4. token / contract name (token list, ABI name)
5. Tronscan public tag (only when public labels are on; `scam` tags are shown with the tag styling, the rank is the same)

The order in which sources are added does not matter. Used by history rows, history CSV / search labels, the review
modal, and tx lookup. Live alerts only receive the contact address list for their rules, they do not print labels.

## Consequences

- Behaviour change: a watch-only entry no longer hides a contact with the same address in history and review.
- Tags are local metadata and never sent anywhere. The file format is stable (`version: 1`).
