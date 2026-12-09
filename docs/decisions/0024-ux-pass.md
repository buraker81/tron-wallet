# ADR 0024: UI/UX pass (W26)

Status: accepted (2026-12-09)

## Context
Phase 9 asks for a first-run experience, empty / error states and a keyboard + screen-reader pass. No new UI library;
the flat monospace terminal style stays. Review done by reading the renderer and by an automated DOM audit of every
tab and modal against the mock (unnamed controls, Escape behaviour).

## Findings
1. First run: with no keys the main area says "Select an address." and nothing explains vault / key / network / API key.
2. Empty states: tabs only render with a selected key; no-keys, locked-vault, offline and keys-file-error cases share one
   grey line without a next step. Contacts and tokens modals have a bare "no contacts yet" row.
3. Errors: a failed `runTx` (exception or `ok: false`) is only a line in the log at the bottom, often below the fold.
4. Modals: Escape closes only the vault password modals; none trap focus, none have `role="dialog"` / `aria-modal`,
   focus is not restored on close (palette, settings, nodes, tokens, contacts, receive, review, batch, confirm).
5. Unnamed controls: the header `⌘k` button; `AddressInput` (text + select); file input, delegate count, vote filter and
   per-SR vote input, history search and select, permissions select, contacts filter, node radios, batch textarea.
6. Log is not a live region; the "copied" state is a text swap with no announcement.
7. Tab groups and tabs: every button is a tab stop, no arrow keys; address list items are click-only `li`s.
8. Focus ring: one hard-coded `outline: 1px solid var(--ink)`, removed on inputs (border change only), no variable.

## Decisions
- **Onboarding**: `Onboarding` panel at the top of the main area. Steps, state derived from real data (not stored):
  vault (created and unlocked, or a keys.json present), at least one key, network chosen (always true; shows the active
  one, with the switcher in the header), optional TronGrid key (only offered for mainnet, done when the active mainnet
  node has a key). Dismissal is `localStorage['onboarding']='dismissed'`; settings gets an "onboarding" section with a
  button to re-open it. It shows automatically only while there are no keys and it was not dismissed; re-opened it shows
  at any time. Every step has a button that opens the right modal.
- **Empty states**: a shared `EmptyState` (title, text, action buttons). Main area: no vault / locked vault / no keys /
  keys file error / offline each get their own message and the matching action. Contacts and tokens modals: empty row
  replaced by `EmptyState`-style text with an action. Existing per-tab `Status kind="empty"` lines stay.
- **Errors**: `runTx` keeps the failure in `actionError` (label + message) and the tab body shows it in a dismissible
  `role="alert"` box at the top; it is cleared by the next run, by switching tab or account, or by dismissing. The log
  entry stays.
- **Modals**: one `useModalA11y` effect in App (a DOM observer over `.modal-backdrop`), so the ten separate modal
  components need no edits: sets `role="dialog"`, `aria-modal`, `aria-labelledby` (from `.modal-head`), moves focus
  into the dialog, traps Tab, closes the topmost on Escape (its close / cancel button, else a backdrop click) and
  restores focus. The palette keeps its own Escape.
- **Names**: add `aria-label` where a visible label cannot be bound (list above). Prefer visible labels where a `Field`
  fits.
- **Live regions**: log `role="log"` + `aria-live="polite"`; a visually hidden polite status announces "address copied".
- **Keyboard**: roving tabindex + ArrowLeft/Right/Home/End on the group and tab navs (activates on focus move, as the
  tabs have no heavy content); address list items become focusable with Enter/Space to select.
- **Focus ring**: CSS variable `--focus` (ink in light, the same bright ink in dark with 2px outline), applied to all
  focusable elements incl. inputs via `:focus-visible`.
- **Mock**: `?mock=empty` starts with no keys, no vault file, so the onboarding is visible.
- **e2e**: onboarding visible in empty mock and dismissible / re-openable; Escape closes modals; one keyboard-only
  path (tab groups with arrows, open settings with Enter, close with Escape).

## Not done
- Full contrast audit of every muted colour pair (spot-checked only), screen-reader testing with a real reader,
  `prefers-reduced-motion` review beyond the live dot.
