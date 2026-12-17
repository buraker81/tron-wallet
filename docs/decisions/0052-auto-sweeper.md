# 0052 Auto sweeper: groups that sweep themselves

Status: accepted (2026-12-17). Builds on ADR 0049 (address groups, sweep, one-dialog approval), 0050 (lend energy),
0030 (spending policies), 0013 (mainnet native confirm).

## Problem

A group of deposit addresses (HD keys in the vault) is swept to one "change" address by hand today (groups → sweep).
Deposits arrive at any time; the user wants the group to sweep itself: when a member receives a token (USDT) or TRX,
move it to the destination, paying the gas either with TRX or with resources only.

## Decisions (user, 2026-12-17: "go with the recommendations")

1. **Destination** must be a signable key of this app or a saved contact. Never an arbitrary pasted address.
2. **Vault locked → the sweeper pauses** (queue kept, nothing signed). Auto-lock is not postponed.
3. **`zero-trx` never burns a member's TRX.** Its own bandwidth (free 600 a day, staked) and energy may be used up; when
   they do not cover a transfer it waits instead of burning. **Without lending the payer does nothing at all**: no
   activation, no delegation, no TRX (corrected by the user the same day; the first version activated). With lending
   the payer activates a member that does not exist yet (`createAccount`, 1 TRX, capped per day), since an account
   must exist to receive a delegation.
4. **`wait` reads the member's own resources**, whatever brings them (its own stake, an outside delegation, the
   payer's budget the next day). On timeout the default is `alert` (flag it, keep checking); `topup` is the other
   choice.

## Profile (`autosweep.json`, next to keys.json, git-ignored)

One profile per (network, group):

| field | meaning |
|---|---|
| `group`, `network` | which members (groups are labels, ADR 0046), on which network |
| `destination` | own signable key or contact (checked when arming) |
| `assets` | `trx` and / or listed token ids |
| `min` | per asset, decimal: below it nothing is swept (dust) |
| `settleSec` | wait after the first deposit is seen so close deposits go out in one sweep (default 120) |
| `gas` | `trx` or `zero-trx` |
| `payerId` | signable key outside the group: sends top-ups, activates, lends its stake |
| `lend` | `zero-trx` only: delegate the payer's staked energy / bandwidth (ADR 0050) when the member is short |
| `waitTimeoutMin`, `onTimeout` | `zero-trx`: how long a member waits for resources, then `alert` or `topup` |
| `caps` | per day (UTC): `topupTrx`, `activations`; per delegation: `lendTrx` (max stake) |
| `scanMin` | periodic balance scan interval (default 5) |

No fee ratio rule: it would need prices; `min` per asset covers dust.

## Gas modes

Per member with something above `min` and settled:

- **resources first (both modes)**: activated, energy left ≥ what its token transfers need, bandwidth left ≥ their
  bytes → sweep with its own resources, nothing sent to it.
- **`trx`**: otherwise the payer sends `topUpFor(trx, n, tokenFee)` TRX (ADR 0049; activates a new member). A member
  that already holds enough TRX burns its own. Daily top-up and activation caps; over the cap → waits until the next
  UTC day (`cap reached`).
- **`zero-trx`**: never sends TRX to a member and never burns the member's TRX (bandwidth / energy shortfalls wait).
  1. lending off → the payer signs nothing; not activated → wait (a TRX deposit or anyone else activates it), short of
     energy or bandwidth → wait;
  2. lending on and the payer can delegate the shortfall (`stakeFor(energy short)`, bandwidth when the transfers do
     not fit) within `caps.lendTrx` → activate if needed (activation cap) / lend, transfers, **reclaim always**
     (cleanup also after a failure); else wait;
  3. after `waitTimeoutMin` → `alert` (flagged as stuck, still checked) or `topup` (the `trx` path, with its caps:
     the user's explicit choice to spend TRX).
  The TRX is swept only when the bandwidth left after the token transfers covers that transfer (`trxBytes`); the
  engine checks again at send time (estimate `totalTrx > 0` → left for a later scan).
- TRX is swept last (`sendAllAmount`, ADR 0049) when `trx` is in `assets`.

The decision is a pure function (`src/shared/autoSweep.ts`: member facts + profile + payer facts + usage + time →
`idle | settle | skip | wait | sweep(steps)`), unit tested. Steps reuse `SweepStep` from `fleet.ts`.

## Engine (`src/main/autoSweep.ts`, main process)

- Runs while the app is open (no daemon). Armed profiles of the current network only.
- **Triggers**: live mode hits for member addresses (instant when live mode is on) and a periodic scan every
  `scanMin` (internal txs, live mode off). Reads go through the queue at `low` priority; sends at `high`.
- **One worker per payer**, members one after another (the lend budget stays simple, ADR 0050).
- Per member state (in memory + `autosweep-state.json` for what must survive a restart): `firstSeen`,
  `waitingSince`, outstanding delegations, last result / error, backoff after a failure (1, 5, 15, 60 min).
- **Recovery**: on arm / start, delegations from the payer to group members without a lock are reclaimed first.
- **Daily usage** (`topupTrx`, `activations`, swept totals, fees) per profile per UTC day, persisted.
- Skips: watch-only, Ledger keys (need the device), the destination, the payer.
- Pauses (status shown): vault locked (a key read fails), network switched away, node errors (backoff).
- Every step goes to an in-memory log (last 500) and `autosweep-status` events to the renderer.

## Approval: standing, scoped to the engine

Signing without a dialog is new; it is narrow:

- **Arm** shows one native dialog (mainnet; testnets ask nothing, like every other tx): group, member count,
  destination in full, assets, gas mode, payer, caps. Accepting stores a **standing approval** bound to a hash of the
  profile. Any profile change disarms it.
- The standing approval is only consulted for txs signed **inside the engine's async context**
  (`AsyncLocalStorage`): a renderer-initiated tx of the same shape still gets its own dialog.
- It matches only: member → destination transfers of the profile's assets; payer → member `activate`,
  `delegate:*` without lock (≤ `caps.lendTrx`), `reclaim:*` — only when lending is on; payer → member TRX top-ups
  (daily cap enforced by the engine *and* by the approval's own counter) — only in `trx` mode or with `topup` on
  timeout. `zero-trx` without lending covers no payer tx at all.
- Cleared on disarm, vault lock (the engine re-arms only after a new dialog on mainnet), network change, app quit.
- Spending policies (ADR 0030) still run on every tx, before the approval check.

## UI

Groups tab gets an `auto` panel (beside distribute / sweep): profile form, arm / disarm, status (armed, paused and
why, next scan), member queue (state, what, next check, reason), daily usage against caps, log, `scan now`,
`reclaim all`. The window header shows `auto sweep: n armed` when any profile is armed.

## Non-goals

A background service when the app is closed; energy rental (JustLend) as a gas source (later); fee-to-value ratio;
multisig members; more than one destination per group.
