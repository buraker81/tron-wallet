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
check placeholders or disabled controls; placeholder is intentionally dim, see "not changed").

## Fixes

1. `⌘k` button: `aria-label` becomes "command palette ⌘k"? No: label must start with / contain the visible text, so the
   visible text stays `⌘k` and the label is "⌘k command palette".
2. `--err` stays for text; the mainnet bar uses its own `--bar-err` (darker in dark mode) so white text reaches 4.5:1.
3. Palette: `aria-label` on the listbox, `aria-activedescendant` + `role="combobox"` semantics on the input, list
   `tabIndex={-1}`-free: focus stays in the input (arrow keys), so the scroll region gets `tabIndex={0}` only to satisfy
   keyboard scrolling.
4. `h1` (visually unchanged, the brand) and `aria-label`s on the header navs ("network", "tab groups", "tabs").
5. Empty `<th />` get `<th><span className="sr-only">actions</span></th>` (utility class, no visual change).
6. Status bars get `role="status"` / sit inside the existing landmarks.
7. Async results: estimate, errors and results exposed through `aria-live` (see the audit in the keyboard section).
8. Focus ring: one rule for every interactive element (`:focus-visible`, 2px `--focus`, 3:1 against both themes).

## Not changed (by decision)

- Placeholder colour stays dim (hint only, never the sole label).
- Table `scope`: headers are in a single `thead` row, `th` defaults apply.

## Remaining moderate / minor after the fixes

(filled in at the end of W43)
