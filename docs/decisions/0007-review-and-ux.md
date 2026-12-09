# 0007 - Review on every form and the UX consistency pass (W7)

Status: accepted (2026-12-09). Parent: `0001-wallet-flows-roadmap.md` ("W7 decisions"), builds on
`0005-batch-and-review.md` (review modal, `runTx(label, fn, review)`).

## Review: one modal, action-specific content

The modal in `Review.tsx` stays the only review UI. `TxReview` gets three optional, append-only fields so forms do not
copy the modal:

- `rows?: { label, value, warn? }[]`: action-specific lines shown after the common ones (stake: resource and staked
  amount; vote: one line per SR; permissions: owner / active summaries with "changed"; contract call: contract,
  signature, parameters, call value, fee limit).
- `findings?: SafetyFinding[]`: findings the form computed itself with pure helpers from `src/shared/review.ts`
  (unit tested). They are merged with the recipient and amount findings, sorted by severity, and use the same tick box
  when `needsConfirm` is set. The tick text says "i checked the full address..." only for recipient rules, otherwise
  "i understand and want to continue".
- `broadcast?: boolean`: the tx is already built and signed (sign-tx). No fee estimate, no signer pick; the modal shows
  the decoded contract params, permission, collected weight / threshold and expiry from `TxSummary` instead.

`action` may also be `'broadcast'`. Common rows (network, action, from, to, amount, permission, signers, note, expiry,
fee) are unchanged. Every `TxAction` gets a readable action label.

### Which form gets which review fields

| Form | action | rows | findings (pure helpers) | fee estimate |
|---|---|---|---|---|
| stake | `stake` | resource, amount, tron power gained | amount above balance, leaves under 1 trx for fees | yes |
| unstake | `unstake` | resource, amount, unlock days | above staked, votes reduced when tron power drops under cast votes | yes |
| withdraw unstaked | `withdrawUnfrozen` | ready now, still locked | nothing ready (low) | yes |
| cancel unstakes | `cancelUnstakes` | pending entries and total | none to cancel | yes |
| delegate | `delegate` | receiver (through the recipient guard: `to`, kind `delegate`), resource, amount, lock | above max, lock = cannot reclaim before end | yes |
| undelegate | `undelegate` | receiver, resource, amount | above delegated | yes |
| vote | `vote` | one row per SR (name, votes), total / power | above power, unused power, replaces all votes | yes |
| claim | `claimRewards` | claimable amount | inside the 24 h window | yes |
| contract call (send) | `contractCall` | contract, signature, decoded params, call value, fee limit | unlimited approve, call value > 0, contract / receiver guard through `to` | yes |
| permissions update | `updatePermissions` | owner, each active (threshold, keys, "changed"), 100 trx fee in the estimate | unreachable threshold, no wallet key in owner (lock-out), wallet weight below threshold | yes |
| sign-tx broadcast | `broadcast` | contract type + params, permission, weight / threshold, expiry | below threshold, expires soon | no (already built) |

The review stays gated exactly as in 0005: always on mainnet, on testnets when "review before sign" is on. When it is
off, mainnet keeps the one-line confirm. Multi-step flows (migrate, batch) keep their single review for the whole run
(`preconfirmed`); nothing in this step changes them.

Rules for findings: they never block by themselves (only `needsConfirm` asks for a tick), a helper failing to load
data shows nothing instead of failing the send, amounts are compared as display numbers only for warnings (the tx
itself uses the same values as before).

## UX checklist (applied in the browser mock, light and dark, 1280x800 and 1024x768)

1. Empty / loading / error states: same wording pattern (muted line with an ellipsis while loading, `.error` line for
   failures, a muted sentence for empty lists). No spinner art.
2. Forms: labels above inputs, consistent widths, primary action last, disabled until valid.
3. Focus: every interactive element shows a visible focus ring (hairline, no shadow); tab bar is keyboard reachable.
4. Overflow: long addresses and numbers wrap or truncate with a title; tables scroll inside their container, the page
   never gets a horizontal scrollbar.
5. No layout jumps: areas that load later reserve their height or keep the previous content (as sign-tx does).
6. Tab bar with 14 tabs: stays one terminal-like line that scrolls horizontally with hidden scrollbar and the active
   tab scrolled into view, instead of wrapping into rows.
7. Chrome text lowercase, content keeps its case. No shadows, gradients, rounded corners, emoji.

Findings fixed and findings left open are listed in "Result" below once the pass is done.

## Result

Checked every tab (13 here; more once other branches add theirs) in light and dark at 1280x800 and
1024x768 against the mock API.

Fixed:
- Header overflowed the window below ~1300 px (page-wide horizontal scrollbar, "review on" and the brand wrapped onto
  two lines). Header is now `nowrap` with tighter gaps, hidden "node" caption and compact buttons under 1320 px;
  it also scrolls (no scrollbar) as a last resort.
- Tab bar wrapped labels ("send-trx" on two lines) and pushed the page wider. It is now one line that scrolls
  horizontally (thin scrollbar, wheel scrolls it, active tab scrolled into view); at 1280 px all tabs fit.
- Main column no longer grows past its box (`min-width: 0`, no horizontal page scroll); tables already scroll inside
  `.table-scroll`.
- No visible focus on buttons: global `:focus-visible` hairline outline (inputs keep the border highlight).
- Long addresses in the review modal wrap (`.mono-wrap` breaks anywhere).
- Review: unlimited approve, lock-out, "identical permissions", unclaimable rewards etc. are warned before signing.

Left open:
- Vote tab: the rewards fee estimate appears after load and moves the list down (small layout jump).
- Loading / empty wording is still mixed case ("Loading SRs...", "loading...", "Nothing to delegate") across older
  tabs; a wording sweep touches many files and is deferred.
- Tabs are not grouped (send / stake / tools / read); with more tabs than fit, the bar scrolls.
- Fee-estimate boxes reserve no height while loading in several forms.
- No automated UI tests; the review modal was checked by hand in the browser mock only.
