# 0040 Accessibility pass (W43)

Status: accepted, 2026-12-09. Builds on ADR 0024 (modal a11y, keyboard) and ADR 0036 (UI primitives). No visual redesign.

## Method

- `e2e/a11y.spec.ts` runs axe-core (`@axe-core/playwright`, the official Deque package, pure JS, uses the browser
  Playwright already has) over the mock renderer in the light and dark project:
  every tab of all five groups, the empty-wallet onboarding, the vault create dialog, settings / tokens / contacts /
  nodes / receive / command palette / review modals, the send form with a fee estimate and after a result, and the
  mainnet banner state. Rule tags: wcag2a, wcag2aa, wcag21a, wcag21aa, best-practice.
- Serious / critical violations fail the spec. Moderate / minor are listed below (`A11Y_REPORT=1` prints every
  finding, `A11Y_SOFT=1` does not fail).
- Axe finds roughly a third of the issues; the keyboard-only walk is a second spec (`e2e/a11y-keyboard.spec.ts`).

## Findings before the fixes

| rule | impact | count (both themes, all scans) | examples / cause |
|---|---|---|---|
| `label-content-name-mismatch` | serious | 58 (every page) | header `⌘k` button: visible text `⌘k`, `aria-label` "command palette" does not contain it |
| `color-contrast` | serious | 1 (dark, mainnet) | `.mainnet-bar`: white on dark `--err` `#e5655a` = 2.9:1 |
| `aria-input-field-name` | serious | 2 | palette `role="listbox"` has no name |
| `scrollable-region-focusable` | serious | 2 | palette list scrolls but nothing in it is focusable by keyboard |
| `page-has-heading-one` | moderate | 44 | no `h1`; brand is a `span` |
| `landmark-unique` | moderate | 6 | header network `nav.seg` has no label (same role as the tab navs) |
| `region` | moderate | 4 | palette backdrop, mainnet / notice bars outside a landmark |
| `empty-table-header` | minor | 8 | `<th />` action columns (history, tokens, contacts, nodes; also vault, batch, approvals, rent) |

Everything else passed in both themes, including text contrast of all muted / warn / ok / err colours (axe does not
check placeholders or disabled controls; placeholder was measured by hand: 2.1:1, fixed below).

## Fixes (done)

1. Header `⌘k` button: `aria-label` is now "⌘k command palette" (contains the visible text, 2.5.3).
2. `--bar-err` / `--bar-err-hover`: background for white-on-red surfaces (mainnet bar, danger buttons, danger dialog
   head, mainnet network switch). `--err` stays for red text on light / dark panels (both pass 4.5:1). Mainnet
   switch text is white.
3. `--placeholder` raised to about 4.5:1 in both themes (it was 2.1:1). Expired inbox item no longer uses
   `opacity` (which failed contrast on its red text); it gets the `--err-bg` background. Stale estimate / close
   button opacity raised.
4. Command palette: `role="dialog"` with a label, input is a `combobox` (`aria-controls`, `aria-activedescendant`,
   `aria-autocomplete`), list is a named `listbox`, focus stays in the input (mouse down on the list does not steal
   it), "no command matches" is a status.
5. Headings: the brand is the `h1`; each tab body starts with a visually hidden `h2` (tab name); onboarding and
   settings sections follow (`h2` / `h3`).
6. Landmarks: the header network switch is `nav aria-label="network"`; the other segmented toggles (history range /
   direction / result, balance series, insights severity / range, theme, onboarding network, governance filter) are
   `role="group"` with a label and their buttons carry `aria-pressed` (state was colour only). Banners (mainnet, notices,
   offline, ledger) are `role="status"`, key errors `role="alert"`.
7. `<th />` action columns now hold a screen-reader-only "actions" label (11 tables).
8. Async results: fee estimate is a `role="status"` region (`aria-busy` while re-estimating); errors keep
   `role="alert"`, the transaction log stays a polite `role="log"`.
9. Already in place and now covered by tests: focus trap and focus return for every `.modal-backdrop > .modal`
   (`modalA11y.ts`; the palette is not touched by it and handles Escape itself), focus ring (`:focus-visible`,
   2px `--focus`), roving tabindex in tab navs, keyboard-selectable address list.

## Specs

- `e2e/a11y.spec.ts`: axe over all tabs / modals / states listed above, light + dark; serious and critical fail.
- `e2e/a11y-keyboard.spec.ts`: Tab through the send form to the review dialog and cancel with the keyboard (focus
  returns to the send button); confirm with Enter and see the result in the log; settings opened / closed and theme
  toggled with the keyboard; command palette (open, type, arrows, Enter, Escape); Tab through the shell and check a
  focus ring on every stop.

## Not changed (by decision)

- Table `scope`: headers sit in a single `thead` row; `th` has the implicit column scope.
- Disabled controls stay at 40% opacity (exempt from contrast rules).
- Modals other than those listed in the spec (vault manage sections, permission wizard, contract pickers) are reached
  only with extra mock state; they use the same `.modal` markup and `modalA11y.ts` and are covered by the shared fixes.
- Screen-reader testing (VoiceOver / NVDA) was not done: automated checks and keyboard walks only.

## Result

Violations before: 58 serious label-in-name, 1 serious contrast (dark), 2 + 2 serious on the palette, 44 + 6 + 4
moderate, 8 minor. After: 0 in the scanned states, in both themes (no moderate or minor left in the report).
