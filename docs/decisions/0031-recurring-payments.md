# ADR 0031: Recurring payments (W33)

Status: accepted (2026-12-09). Branch `w33-recurring`. Roadmap entry: ADR 0001, "Phase 11", W33.

## Context

Rent, salaries, subscriptions: the same payment goes out on a schedule. The wallet never signs by itself (no
background signing, ever), so a "recurring payment" here is a template plus a reminder. When a payment is due the
user clicks "prepare", the normal send form (or the batch tab when several are due) opens filled in, and the usual
review / recipient checks / signing flow runs. Nothing in this workstream signs or broadcasts.

## Decisions

### 1. Template (`src/shared/recurring.ts`)

```
RecurringTemplate {
  id, label,
  network: 'shasta' | 'nile' | 'mainnet'      // templates are per network (addresses and tokens differ)
  from: string                                 // payer address (must be a signable key; watch-only is rejected)
  to: string, token: 'trx' | TRC20 contract | TRC10 id, amount: string (decimal), memo: string,
  schedule: Schedule, startDate: 'YYYY-MM-DD' (local), createdAt,
  settled: { [dueDate]: { kind: 'paid' | 'skipped', at, txid?, manual? } }
}
Schedule = { type: 'weekly', weekday: 0-6 }                // 0 = Sunday
         | { type: 'monthly', day: 1-31 }                  // day N, clipped to the month end (31 -> 28/29/30)
         | { type: 'every', days: 1-365, anchor: 'YYYY-MM-DD' }
```

Amounts stay decimal strings (token decimals), as everywhere else. The payer is stored as an address, not a key id, so a
re-ordered keys.json does not retarget a template.

### 2. Dates

All dates are local calendar dates (`YYYY-MM-DD`). Schedules are evaluated on calendar arithmetic (y / m / d), never by
adding 24 h, so DST changes and leap years cannot shift an occurrence. An occurrence (a "period") is identified by its
due date; it becomes due at local midnight of that date (`new Date(y, m-1, d)`).

- weekly: every date with that weekday on or after `startDate`.
- monthly: the Nth of each month, clipped to the last day (Feb 29 only in leap years; day 31 -> Apr 30).
- every N days: `anchor + k*N`, `k >= 0`, on or after `startDate`.

### 3. State of a period

Per template the pure code lists the **open** periods: occurrences from `startDate` up to today + the coming-up window
that are neither paid nor skipped. Only the last `MAX_OPEN = 3` past ones are open; older unsettled ones count as
`missed` (shown as "N earlier missed", never nag, can be cleared with "skip"). For the oldest open period:

| state | when |
|---|---|
| `soon` | due date within the next 3 days (`SOON_DAYS`) |
| `due` | due date is today |
| `overdue` | due date before today |
| `none` | nothing open (all settled, next one further away) |

Soon items appear in the reminders list as "coming up" (`due: false`), due / overdue as `due: true`.

### 4. Paid detection

Order of evidence for a period with due date D:

1. A **sent tx from this app**: an outgoing history row (history cache, from the payer, `result` SUCCESS) whose
   `txid` was broadcast by this app (`sentTxs.wasSent`), with counterparty = `to`, same token, same amount (decimal
   compare, memo ignored) and time inside the window `[D - 3 days, next occurrence)`. A txid settles at most one
   period (oldest period first). The period becomes `paid` with that txid.
2. Otherwise the user clicks **mark paid** (e.g. paid from another wallet): `manual: true`, no txid.
3. **skip this period**: `skipped`, no payment expected.

The match runs in main when the list is read (cache only, no network; when no history was synced it simply finds
nothing). A matched period is persisted, so it stays paid when the cache is cleared. Sent-tx ids are kept 30 days (`sentTxs`), which is far longer than a period stays open for matching to matter. Matching never marks a period paid
from a tx not sent by this app (a sweeper bot or an incoming tx must not satisfy a template).

### 5. Prepare

"prepare" opens the matching send form (send-trx for TRX, send-token for tokens) filled in through the existing
payment-request path (`PayRequest`: address, amount, token, memo) and selects the payer key. When several periods or
templates are due on the same payer, the user may choose "prepare batch": the batch tab opens with the CSV rows
prefilled (`address,amount,token,note`), tokens grouped by one payer. In both cases the standard review modal, recipient
guard, fee estimate and signing options apply; the template is **not** marked paid by prepare: detection (or "mark
paid") does that after the tx went out. Watch-only accounts cannot be a payer (rejected on save, hidden in prepare).

### 6. Reminders integration

`remindersFor` appends recurring reminders (kind `recurring`, id `recurring:<net>:<template>:<due date>`, target
`{ tab: 'recurring', templateId }`). They are computed locally on every call (cheap). They are **in-app only**: not
passed to the notifier, not marked as seen. They show in the "due" list and the "due N" header button.

### 7. Storage

`recurring.json` next to `contacts.json` (`dirname(keysPath())`, override `RECURRING_FILE`), written with
`writePrivate` (0600, tmp + rename), git-ignored. `{ "templates": [...] }`. Invalid entries are dropped on load, a
corrupt file raises a clear error without being overwritten. Not part of the backup in this workstream.

### 8. Out of scope

Background or automatic signing; desktop notifications; end dates (delete the template); variable amounts; multisig
specifics (the normal pipeline handles pending txs: a template stays open until the tx is actually broadcast).

## Tests

`test/recurring.test.ts`: month ends (31 -> 30 / 28 / 29), leap day, DST weeks (America/New_York, Europe/Istanbul via
fixed date arithmetic), every-N anchor, open / missed counting, state transitions, paid matching (token, amount, window,
foreign txids, one tx one period), validation.
