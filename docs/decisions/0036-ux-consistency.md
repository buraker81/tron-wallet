# ADR 0036: UX consistency pass 2 (W38)

Status: accepted (2026-12-09)

## Context
Phase 13 asks for one layout grammar across the 30+ tabs and modals. The tabs were written by different workstreams
over time, and ADR 0024 (W26) only fixed accessibility, first run and empty states. No new features: visual, copy
and consistency changes only. Method: every tab (5 groups, 24 tabs) and modal (settings, nodes, tokens, contacts)
captured against the mock at 1400x900 and 1024x700, light and dark, plus a tall capture (1400x1500) to see whole
tabs; reviewed with the design-critique and ux-copy checklists (hierarchy, consistency, states, copy tone), plus a
grep audit of the renderer for the patterns below.

## Findings
1. **Section headers**: five styles for the same thing. `.panel-title`, `.section-title` (sidebar only), a bare
   `<b>` in cards, `<h3>` / `<h4>` in modals and settings, and a plain muted line ("delegated out", "received",
   "keys"). The same hierarchy level looks different between tabs (compare delegate, insights, history).
2. **Form widths**: `.form` is 780px but inputs inside are sized by 25 different inline `style={{ width / minWidth }}`
   values (48, 70, 90, 120, 140, 160, 260, 300, 320, 340, 360, 380). Short numeric fields are 60-380px wide depending
   on the tab.
3. **Label / input alignment**: labels sit above the control in `Field`, except in the vote optimizer
   ("max SRs [10] max share per SR % [25]" inline), keep-on-source rows, the delegate `max` button (baseline
   mismatch next to a labelled input) and `.row` groups that mix `align-items: flex-end` and `center` (17 inline
   `alignItems` overrides).
4. **Button order and placement**: primary action is left-aligned under the fields in tabs (consistent), but in
   dialogs `.actions` is right-aligned with the order varying: cancel then primary (vault, review, batch), single
   "close" (receive), primary first and secondary last in policies / settings, and `justifyContent: flex-start`
   hacks inline. Dismiss wording varies: `cancel` / `close` / `done` / `dismiss` / `keep` for the same intent.
5. **Units**: label units are usually `(trx)` but also `%` bare after the label, `trx staked`, `min 1, max 1,500` inside
   labels; values mix `4,821.553`, `4821.55 trx` (sidebar), `1500` (vote allocated) and `TRX` in uppercase in log lines.
6. **Number formatting**: one `fmt` helper exists (`ui.tsx`) but 15 sites call `toLocaleString('en-US')`,
   `toLocaleString()` or `toFixed(n)` directly, and date-times use `toLocaleString('en-GB')` with 3 option sets
   (`dd/mm/yyyy, hh:mm:ss`, a short variant, and a local `fmtTime` in sign-tx).
7. **Address display**: `short()` (6...6) is used for most lists, but `address.slice(0, 8)` (insights), `txid.slice(0, 8)`
   (history, lookup, insights) and `contract.slice(0, 6)` appear ad hoc; shortened addresses often have no `title`
   with the full value; the same address is sometimes full (account header, receive) and sometimes short
   with no rule.
8. **Loading / empty / error states**: `Status` exists but loading text is `loading…`, `reading nft holdings…`,
   `loading templates…`, `estimating…`, `checking signatures…`, `working…`; empty states are lowercase fragments with
   or without a period, and the delegate "received" empty row is centered while all others are left-aligned.
9. **Spacing scale**: gaps are 2, 3, 4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 22 px with no variables; vertical rhythm between
   sections is 10 / 14 / 16 / 20 / 22.
10. **Tables**: `table.nodes` (hairlines, ink header rule), `table.hist` (same + smaller), `.policy-table` (full cell
    borders: the only boxed grid), `.sr-row` / `.fee-row` / `.suggestion` (CSS grids). Header style and row padding
    differ (6px/8px, 5px/7px, 4px/8px).
11. **Copy tone**: chrome is lowercase, but a few labels slip through: "Tron Power: ... Allocated: ...", the placeholder
    "Filter SRs…", the select option "Pick from keys / contacts…", the address placeholder "T…" vs "T..." (e2e relies
    on the three dots), "Close" as an aria-label. Same action, different words: "claim" / "claim rewards", "remove" /
    "delete" / "forget", busy labels `working…` / `creating…` / `Sending…`.
12. **Loading buttons**: busy state is a label swap in some tabs, a disabled button only in others.

## Decisions (the rules)

### Structure
- **`Section`** (ui.tsx): `<section class="sec">` with `<h3 class="sec-title">` (ink-2, weight 500, lowercase) and an
  optional right-aligned `actions` slot. The class `.sec-title` is the one header style: bare `<b>` titles and muted
  pseudo-headers became `<h3 class="sec-title">`; `.panel-title` (panel heads that carry inline controls) has the
  same CSS. Settings / modal sections keep their heading level but share the style.
  Tab-level hierarchy: tab body -> `Section` -> content. No section nests another titled section.
- **Spacing scale** (CSS variables `--s1..--s6` = 4 / 8 / 12 / 16 / 24 / 32 px). Between sections: `--s5`; between
  fields in a form: `--s4`; between a label and its control: `--s1`; inside tight groups (chips, rows of buttons):
  `--s2`. All `gap` values in CSS use these; inline margins are replaced by utility classes or the scale.

### Forms
- **`Field`** always puts the label above the control (lowercase, muted). Inline label-beside-control is only for
  toolbars and filters (`label.inline`). The vote optimizer inputs and keep-on-source rows become `Field`s in a `FormRow`.
- **Rows** (`.row`): wrapping flex, `align-items: flex-end` so labelled controls share a baseline; `.row.center` only
  for rows without labels, `.row.tight` for a small gap. Replaces the 17 inline `alignItems` / `gap` overrides (no
  `FormRow` component: a class does the job).
- **Widths**: control width classes instead of inline pixels: `w-xs` 72px (counts, ids), `w-s` 120px (amounts),
  `w-m` 200px, `w-l` 320px; address / text inputs fill the form (max 780). Inline `style` widths are removed.
- **Units**: in a label, lowercase in parentheses at the end: `amount (trx)`; extra constraints go to a hint
  under the control, not into the label. In values, lowercase after the number with one space: `1,500 trx`.
  Log lines are records (sentence case, symbols as written: "Send 1 TRX") and keep their form.
- Placeholder for addresses is `T...` everywhere (three dots, e2e relies on it).

### Buttons
- **Primary in a form (tab)**: one primary per form, directly under the fields, left-aligned, labelled with the verb
  ("stake", "send trx"). **Dialogs**: `Actions` (right-aligned, secondary first, **primary / danger last**).
  `Actions align="start"` replaces the inline `justifyContent` hack.
- **Dismiss words**: `close` = dialog with nothing to discard; `cancel` = leave a dialog / form with input to
  discard; `dismiss` = banners and notices; `done` is not used (use `close`).
- **Busy**: the primary button shows the present participle in lowercase with an ellipsis ("sending…",
  "creating vault…") and is disabled; never `working…`.
- Destructive confirms use `danger`; the wording is the verb that happens ("remove", not "yes").

### Numbers, dates, addresses
- **One formatter family** in ui.tsx: `fmt(n, maxDecimals)` (en-US grouping, default 6 for trx, 0 for counts, 2 for
  percentages and usd), `fmtTime(ms)` (en-GB, `dd/mm/yyyy, hh:mm:ss`), `fmtTimeShort(ms)` (`dd/mm/yy, hh:mm`, only
  for the dense history table), `fmtDate(ms)`. No direct `toLocaleString` / `toFixed` for display (`Send.tsx` keeps
  its ungrouped `plain()` because it fills an input value, not display text). Sidebar balances are compact
  (2 decimals), the account panel shows up to 6.
- **Addresses**: full address when the user must verify it (account header, receive, review / confirm, lookup details,
  inputs, contact and node forms); `short()` = 6...6 everywhere else (lists, tables, summaries, selects, signer names).
  The `Addr` component renders short with `title` = full (and `full` for the full form, wrapped with `mono-wrap`).
  Tx ids use the same `short()` (6...6) with the full id in a `title`; the ad hoc `slice(0, 8)` is gone.

### States
- **`Loading`** (`Status kind="loading"`): `loading <thing>…`; **empty**: lowercase fragment saying what is missing and,
  if there is one, the next step, left-aligned, no trailing period for a single fragment; **error**:
  `Status kind="error"` (`role="alert"`), `couldn't <do thing>: <reason>`, with a `retry` link when retrying makes sense.
  Whole-panel empties keep `EmptyState` (ADR 0024). Centered text is only for `EmptyState`.

### Tables
- One look: `table.nodes` is the base (muted header with ink rule, soft row lines, 6px/8px cells); `table.hist` and
  `table.batch-table` are density variants (5px/7px); `.policy-table` drops its boxed grid and follows the base.
  CSS grids (`sr-row`, `fee-row`, `suggestion`) stay where columns carry bars or inputs.

### Copy
- Chrome (buttons, labels, tabs, placeholders, select options, table headers) lowercase; content keeps its case.
  Explanatory paragraphs are sentence case with a period; hints / status lines are lowercase fragments. Tooltips
  (`title`) and messages (errors, warnings, validation, log records) are sentence case: they are content.
- Terms: `tron power` (lowercase), `sr` for super representative in compact text, `claim` for rewards,
  `remove` for taking something out of a list the app keeps (contacts, tokens, nodes) and `delete` only for
  destroying a secret or on-chain-unrelated data (vault key).

## Applied
- ui.tsx: `Section`, `Actions`, `Addr`, `Loading`, `fmtTime`, `fmtTimeShort`, `fmtDate` (and `fmt` as the only number
  formatter); styles.css: spacing variables (every `gap` snapped to the scale), `.sec*`, `.row.center|tight`, `.w-xs|s|m|l`,
  `.actions.start`, one table look for the policy table.
- Components: 11 files lose all inline width styles and 15 their inline row overrides; 6 `toLocaleString` / `toFixed`
  display sites moved to `fmt` / `fmtTime`; txid / address shortening unified; vote optimizer rebuilt from `Field`s;
  vault modals: header `esc` and `done` became `close`; lowercase labels, table headers, select placeholders;
  busy labels `sending…` / `signing…` / `verifying…`; `Loading` for loading lines.
- Not changed on purpose: log record text (e2e asserts "Send 1 TRX"), history cells (kept on `fmt`), the fee-by-cause
  panel layout, widths below 1024px, dark / light palettes.

## Screens (docs/screens, 1400x900, mock data)
Before: `w38-before-{light,dark}-*.png`; after: `w38-after-{light,dark}-*.png`, for `tab-send-trx`, `tab-delegate`,
`tab-vote`, `tab-history`, `tab-insights` and `modal-settings`. Compare delegate (amount label, hint line, section
titles), vote (optimizer as labelled fields, `tron power` / `allocated` row), insights / history (section headers).
