# ADR 0037: Invoices (W39)

Status: accepted (2026-12-09). Branch `w39-invoices`. Roadmap entry: ADR 0001, "Phase 14", W39.

## Context

The receive dialog and the `tron:` URI (ADR 0017) create a payment request, but nothing remembers it or notices that
the payment arrived. An invoice is a saved payment request plus detection of the matching incoming transfer. The
wallet never signs or sends anything here; it only reads what history and live mode already read.

## Decisions

### 1. Model (`src/shared/invoices.ts`)

```
Invoice {
  id, label,
  network, address            // receiving address (any key of this wallet, watch-only included, see 6)
  token: 'trx' | TRC20 contract | TRC10 id, decimals, symbol   // snapshot at creation, so a later token edit can't change the invoice
  amount: string              // decimal, > 0
  memo: string                // reference, optional; also written into the tron: URI
  createdAt, expiresAt        // ms; expiresAt = 0 means no expiry
  attached: string[]          // txids the user attached by hand (partial / different amount / ambiguous)
  manual?: { at, note? }      // marked paid by hand (paid elsewhere)
}
Payment { txid, time, address, token, amount (decimal string), memo?: string, ok: boolean }
```

A `Payment` is one incoming transfer of the invoice's address, normalised from a history cache row or a live hit.
Live hits carry no memo (the block scan does not decode it), history rows do (`note`).

### 2. States

`open` (nothing matched, not expired), `paid` (matched total equals the amount, or marked by hand), `underpaid`
(0 < total < amount), `overpaid` (total > amount), `expired` (nothing matched and `now > expiresAt`). A matched
total always wins over expiry: money that arrived is never hidden behind "expired". Totals are bigint raw units.

### 3. Matching rules

A payment is *eligible* for an invoice when it is successful, incoming, same network / address / token, and
`createdAt <= time <= expiresAt` (no upper bound when there is no expiry).

- Invoice with a memo: an eligible payment whose memo equals it exactly is **matched** (any amount, so partial and
  over payments add up). An eligible payment without memo information, or with another memo, is never matched
  automatically; if its amount equals the invoice it is listed as a *candidate*.
- Invoice without a memo: an eligible payment whose amount equals the invoice exactly is matched **only if** it is
  the single such payment for this invoice **and** no other open invoice (same address, token, amount, overlapping
  window, no memo) could claim it. Otherwise every such payment is *ambiguous*: shown as candidate, never
  auto-settled. Payments with another amount are candidates (reason `amount`).
- The user resolves candidates with "attach" (adds the txid to `attached`; it then counts toward the total) and can
  "detach" it again. "mark paid" settles without a txid. Nothing else changes an invoice.
- A txid attached to one invoice is not offered as a candidate for another.

### 4. Detection sources

1. History cache (no network): incoming rows of the invoice address since `createdAt` (`recentIncoming` next to
   `recentOutgoing`), evaluated whenever the list is opened or refreshed.
2. Live hits: each live activity that is incoming to an address with open invoices is normalised to a `Payment`,
   evaluated, and when it changes an invoice an in-app alert (`live-alert`, rule `invoice`, severity low) is sent to
   the log and alert list. No desktop notification, no network beyond what live mode already does.

Matching state is derived on read from the stored invoice and the payments; only `attached` and `manual` are
persisted. The main process keeps a small in-memory list of recent live payments (per address, 500 max) so a hit seen
before the history cache caught up still counts.

### 5. Storage

`invoices.json` next to `contacts.json` (override `INVOICES_FILE`), written with `writePrivate`, git-ignored, part of
the backup selection list only if backups already cover `recurring.json` (they do not, so not in this workstream).
Invalid entries are dropped on load. Records of every network are kept; the tab shows the current one.

### 6. Watch-only receiving addresses

Allowed. Receiving does not grant trust: an invoice on a watch-only address does not mark that address as own
anywhere else (anomaly rules, recipient checks, wallet total). The form labels such addresses "(watch-only)".

### 7. Sharing and export

Create form shows the QR and a copy button for the `tron:` URI built by `buildPayUri` (amount, token, memo, network;
the expiry is not part of the URI). The invoice detail repeats them. CSV export goes through a main-process save
dialog (renderer never supplies a path); cells use the shared CSV formula guard. Columns: id, label, network,
address, token, amount, memo, state, created, expires, paid amount, txids.

### 8. IPC

`invoiceList`, `invoiceSave` (create only; label, address, token, amount, memo, expiry in minutes), `invoiceDelete`,
`invoiceAttach(id, txid, on)`, `invoiceMarkPaid(id, on)`, `invoiceExport`. Every channel has a schema in
`ipcSchema.ts`. The list returns each invoice with its evaluation (state, matched, candidates, paid total).

## Consequences

- Ambiguity is explicit: the tool prefers "needs your decision" over a wrong "paid".
- Live hits without memo cannot confirm a memo invoice; the history row (with `note`) does, after sync.
- Floating `value` of history rows is converted to a decimal string with the token's decimals; amounts beyond ~15
  significant digits can mismatch and show as candidates, never as a wrong "paid".
