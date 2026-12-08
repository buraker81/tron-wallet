# 0002 — Key migration wizard (W2, 2026-12-09)

Status: accepted. Implements the "W2 Key migration" section of ADR 0001.

## Context

A key may have to be retired (leaked, old device, moving to a hardware / PQ-safe setup). Two different needs:
keep the address and change who controls it (rotate), or move everything to another address (sweep). Today this
means a dozen manual steps in several tabs, in the right order, with fees that must be left in the account.

## Decision

- No new IPC. The wizard uses existing reads (`balances`, `delegationInfo`, `rewardInfo`, `getPermissions`) and the
  existing actions through `runTx` (so mainnet confirmation, logging, receipts and automatic signer selection apply).
  Dry-run fees come from `estimateTx` per step.
- Pure plan logic in `src/shared/migration.ts` (tested, no network). The renderer fetches the data, asks
  `planSweep` for step specs, estimates each step, then calls `planSweep` again with the fees so the final TRX amount
  is exact. A plan is a list of steps `{id, kind, action, args, estFeeTrx, blocked?, optional?}`; the status of each
  step (pending / running / done / failed / pending-signatures) lives only in the UI.
- **Rotate**: one `updatePermissions` step. Owner becomes the new key set (threshold given, default 1); every
  existing active permission keeps name / operations but gets the new keys (a default active permission is created
  when there is none). Witness permission is not touched. Warnings: old address still present in any permission
  of the result (witness), no key in the app can sign for the new owner, threshold above total weight, less than the
  fee (100 TRX) available.
- **Sweep** order: claim rewards → withdraw expired unstakes → undelegate unlocked delegations → each TRC20 / TRC10
  with balance (> 0; unreadable or zero balances skipped) → optional unstake steps → TRX last.
  TRX amount = balance + claimable rewards + expired unstakes − fees of all enabled steps (incl. its own) − reserve
  (configurable, default 0), rounded down to 6 decimals, never negative.
- Token amounts are passed as decimal strings, truncated to 15 significant digits (balances are floats), so a few
  dust units of an 18-decimal token can stay behind rather than the transfer reverting.

## Edge cases

- **Locked delegations**: cannot be reclaimed before the lock ends; the step is blocked with the unlock date and the
  staked amount behind it is excluded from unstaking.
- **Staked TRX / 14-day wait**: unstake is optional (off by default), listed after the tokens and before the TRX
  sweep when enabled so its fee is reserved. After 14 days the user runs withdraw and sweeps again (re-plan). Existing
  not-yet-expired unstakes are shown as a note with their date. Unstaking also drops votes.
- **Votes** cannot move: a note says to vote again from the new address; claim rewards happens first so none are lost.
  Rewards can be claimed once per 24 h: if not allowed yet the step is blocked with the time.
- **Multisig / moved owner**: the old key may not be the sole owner. Steps are signed with the automatic signers; when
  the owner threshold is not reached by keys in the app, steps become pending partially signed txs (sign-tx tab) and
  a warning says so; with nobody able to sign, all steps are blocked. Multisig adds its fee to every step estimate.
- **Inactive destination**: the first TRX (or TRC10) transfer activates it for 1 TRX + 0.1 TRX bandwidth; the estimate
  includes it, and a warning is shown.
- **Keep TRX for fees**: the reserve field. Estimates can be off (energy price, bandwidth recovery), so a small
  reserve is advisable; the plan is recomputed from fresh data with "build plan" before running.
- **Run all** executes remaining steps in order and stops at the first failure or pending-signatures result. Each
  step is a normal `runTx`: on mainnet every step asks for confirmation. Steps already done are skipped on re-run,
  and a rebuilt plan reflects the new on-chain state (resumable).
- Destination equal to the source is rejected. Nothing is broadcast without a click.
