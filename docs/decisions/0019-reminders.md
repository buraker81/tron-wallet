# ADR 0019: Reminders (W19)

Status: accepted (2026-12-09). Branch `w19-reminders`. Roadmap entry: ADR 0001, "W19 decisions".

## Context

Several things on TRON become actionable only with time: unstaked TRX can be withdrawn after the unlock period, voting
rewards can be claimed once per 24 h, a locked delegation can be reclaimed after its lock, and a partially signed tx in
the inbox (ADR 0016) dies at its expiration. Nothing tells the user when. This workstream lists what is due and nudges
once. It never signs or broadcasts anything.

## Decisions

### 1. Due rules (pure, `src/shared/reminders.ts`)

| kind | due when | dueAt | action target |
|---|---|---|---|
| `withdraw` | at least one `unfrozenV2` entry has `unfreeze_expire_time <= now` | latest matured expiry | stake tab (withdraw button) |
| `reward` | claimable reward >= 1 TRX **and** `now >= latest_withdraw_time + 24 h` | `latest_withdraw_time + 24 h` (0 if never claimed) | vote tab (claim button) |
| `unlock` | an outgoing delegation has a lock (`expire_time_for_*`) ending within the next 24 h (not yet ended) | lock end | delegate tab, that row highlighted |
| `inbox` | a non-expired inbox tx expires within 1 h | expiration | sign-tx tab, tx JSON loaded |

Thresholds are constants exported from the module (`MIN_REWARD_TRX = 1`, `UNLOCK_WINDOW_MS = 24 h`,
`INBOX_WINDOW_MS = 1 h`, `CLAIM_INTERVAL_MS = 24 h`). Locks that ended already are not reminded (the user may keep the
delegation on purpose; it would nag forever). Output is sorted by `dueAt`, items due now first.

Each item has a stable `id` used for de-duplication: `withdraw:<net>:<addr>:<matured expiry>`,
`reward:<net>:<addr>:<last claim>`, `unlock:<net>:<addr>:<receiver>:<resource>:<lock end>`, `inbox:<net>:<txid>`. The
id changes when the situation changes (a new unstake matured, a new claim happened), so a new situation notifies again.

### 2. Data sources (all existing reads, no new endpoints)

- `wallet/getaccount` (one call per address): `unfrozenV2[].unfreeze_expire_time`, `latest_withdraw_time`, `votes`,
  `delegated_frozenV2_balance_for_*`. Verified read-only on Shasta (`TXyZ...85zy`): `unfrozenV2` carries
  `unfreeze_expire_time` in ms (`1790750376000`); `latest_withdraw_time` is a field of the account proto and is
  **absent when the account never claimed** (as on the genesis account), so absent means 0. `rewardInfo` in `tron.ts`
  already relies on it (`nextClaim = lastClaim + 24 h`).
- `wallet/getReward` only for accounts that vote.
- Delegations (`getDelegatedResourceAccountIndexV2` + `getDelegatedResourceV2` per receiver) only when the account
  has delegated-out balance. Lock end = `expire_time_for_energy` / `expire_time_for_bandwidth`.
- Inbox: `inboxList(false)` (stored rows; expiry computed from the stored expiration), current network.
- Not `balances()`: it reads one TRC20 balance per listed token, too heavy for a periodic check on mainnet.

### 3. Cadence

No new polling loop while idle beyond one check per 10 minutes. The main process caches the result per
(network, address list) for 10 minutes. The renderer asks (a) when the keys / network change, (b) on the existing
refresh button (`force`, bypasses the cache), (c) on a 10 min timer. All provider requests go through the existing
rate-limit queue. Offline mode: no network, inbox items only. Errors per address are swallowed (that address adds
nothing this round).

### 4. Notifications

- `remindersFor(addresses, force?)` (IPC, main) computes the list and raises desktop notifications for items whose
  id has not been notified yet. The set of notified ids is persisted in `cache.sqlite` (table `reminders_seen`,
  `id` + timestamp, pruned after 60 days), so a restart does not repeat them. A deleted cache only costs a repeat.
- Respects alerts quiet mode (`alerts.ts` keeps the settings; a small append-only export `notifyReminders` reuses its
  Notification bookkeeping). Quiet = nothing shown and nothing marked as seen (it fires once quiet mode is off).
- When the window is focused no OS notification is raised (the list is in view); the id is still marked seen only if a
  notification was shown, so an item first seen in focus can still nudge after the window loses focus.
- Several new items in one round are grouped into one notification.
- Clicking a notification focuses the window.

### 5. UI

- Insights tab: a "due" panel on top (kind, address label, amount, due time, one action button per item).
- Header: small `due N` count button next to alerts (opens insights); hidden when 0.
- Action button opens the target tab and focuses the control: withdraw / claim buttons and the reclaim row get a
  highlight class; inbox items load the tx JSON into sign-tx. Selecting the item's address first when it differs from
  the selected one. **Nothing is signed or sent**: the user still goes through the normal form, review modal and
  confirmation.

### 6. Tests

`test/reminders.test.ts` (pure rules, boundaries, ids, ordering, notification text / de-dupe helper) and a read-only
Shasta case (`remindersFor([genesis])` returns an array, never throws).
