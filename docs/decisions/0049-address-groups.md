# 0049 Address groups: generate, distribute, sweep (W53)

Status: accepted (2026-12-11). Builds on ADR 0046 (groups are labels), 0005 (batch + review), 0002 (sweep), 0013
(mainnet native confirm).

## Problem

One funded address should be able to create many HD addresses, give them names and a group, spread TRX and / or a
token (USDT) over them with random amounts ("20 addresses, 3-5 USDT to some, 10-20 TRX to others, some USDT only,
some TRX only"), and later move everything held by a group to one address. Today this takes 20 derive clicks, a
hand-written CSV and a sweep per address. With many addresses the sidebar and the per-tx flows (one review and on
mainnet one native dialog per tx, a full balance refresh after each tx) do not scale.

## Decisions

**One tab, `groups`** (send group, after `batch`), lazy and kept mounted once opened (like batch, so a run keeps its
state while another tab is shown). Three panels on a group picker:
- `new group`: name, label prefix (default = the name), count (1-200), HD seed (an existing one, or a new 12-word
  seed named after the group). Creates the keys in one vault call, assigns the group, and collapses the group in the
  sidebar. Then opens `distribute`.
- `distribute`: from the selected account (the tab is per-account like every send form) to the group's members.
- `sweep`: from the group's members to one address (default: the selected account).
A members table (label, address, TRX, token balances, activated) with inline rename, multi-select, "move to group"
and "relabel all" (`<prefix> 01..N`) is shown for the picked group. Entry points: the account header
(`distribute…`), the palette (`distribute to group`, `sweep group`).

**Sidebar stays clean.** No new sidebar structure: groups already collapse to one row with count and TRX total
(ADR 0046). New groups start collapsed (the collapsed set in `localStorage` gets the name on creation). The hide-zero
filter and search apply as before.

**Key generation** `vault.deriveBatch(mnemonicId, count, labelPrefix, group)`: derives the account node
`m/44'/195'/0'/0` once (one seed computation, not one per key) and then the children, in slices that yield to the
event loop, one vault save at the end. Addresses already in the vault are skipped (index still consumed, like
`deriveNext`). Labels `<prefix> NN` continue after the highest number already used by that prefix, zero-padded to
at least 2 digits. Max 200 per call. A test checks the addresses equal `TronWeb.fromMnemonic` for the same paths.
Batch label / group IPC: `renameKeys([{id, label}])`, `setKeysGroup(ids, group)` (one save each).

**Distribution plan** (pure, `src/shared/fleet.ts`, unit tested with a seeded RNG):
- inputs: members (address, activated, holdings), a split `{ tokenOnly, trxOnly, both }` (counts; the rest get
  nothing), per asset `min`, `max`, `places` (decimal places of the random amount), `skipFunded`.
- members are shuffled (Fisher-Yates), the first `both` get both, then `tokenOnly`, then `trxOnly`.
- amount: uniform random integer in `[min, max]` at `places` decimals, kept as a decimal string (bigint math, no
  float). The plan uses mulberry32 seeded from `crypto.getRandomValues` ("shuffle again" draws a new seed; a
  seeded rng keeps a plan reproducible in tests). Amounts are only spread for variety, not secrecy.
- `skipFunded` (default on): members already holding TRX or the token are left out of the pool, so running again
  after a partial run does not pay anyone twice.
- TRX rows are sent before token rows (a TRX transfer activates the address; token transfers do not).
- One token per run (TRX + one listed TRC20 / TRC10). Max 500 rows.
- Fees: one `estimateTx` per shape (trx to unactivated / activated, token to holder / non-holder), times the
  count, like batch. The plan shows totals, fees and the funder's balance after, and warns when it does not cover
  them. Token-only members are flagged: "holds no TRX: sweeping its token later needs a TRX top-up".

**Sweep plan** (pure, `src/shared/fleet.ts`):
- per member, for the chosen assets (TRX and / or listed tokens): token transfers first, then the remaining TRX.
- **gas top-up**: a member whose TRX does not cover its token transfers gets
  `need = est × 1.15 + 0.5 − trx` TRX (rounded up to 0.1) from a chosen *gas payer* (a signable key, default the
  selected account). An unactivated member is activated by that top-up (the payer pays the activation). The estimate
  per token transfer is taken from one member that can be estimated (or from the payer when none is activated) and
  re-estimated per member at run time.
- TRX last: `trx (+ top-up) − fees` at run time, read fresh after the token transfers (bandwidth may have changed).
  When TRX is not swept, top-up leftovers stay on the members (shown).
- skipped members: watch-only (no key here), nothing to sweep, the destination itself.
- the destination gets one recipient check (`checkRecipient`) with the usual acknowledgement for risky findings.

**Runner** (`useTxRunner` in the renderer, shared by distribute and sweep): sequential, per-row state
(waiting / sending / sent / failed / skipped), stop after the current tx, retry failed (with the usual "may already
be broadcast" note), result CSV. Sweep waits for a top-up to show on chain (fresh balance poll, max 30 s) before the
member's own transfers.

**One native approval per run on mainnet** (`src/main/txApproval.ts`). `approveTxSet({ purpose, items })`, items
`{ from, to, asset: 'trx' | token id, amount (max, decimal) }`, shows one native dialog and registers a short-lived
allowance. `confirmSigning` (multisig.ts, before every signature) consumes a matching item instead of opening its own
dialog: same owner, same recipient, same asset (TransferContract; TransferAssetContract of a listed TRC10;
TriggerSmartContract `transfer(address,uint256)` of a listed TRC20 with no call value), amount ≤ the approved max,
each item used once. Anything else still gets its own dialog. Rules:
- only on mainnet (testnets have no dialog), main validates everything: every `from` must be a signable key here,
  recipients valid addresses, assets listed, amounts positive, 1-1000 items;
- the dialog lists totals per asset (maximums), the senders, and every recipient that is not a signable key here in
  full; own recipients are counted with their groups (main checks they are own keys, the renderer cannot fake it);
  more than 20 distinct external recipients is refused (the run falls back to one dialog per tx);
- valid 30 minutes, cleared on network change and vault lock; `revokeTxSet(id)` when a run stops.
Spending policies (ADR 0030) still run on every tx, before the approval check. Batch payouts (CSV) keep their per-tx
confirmation for now: their recipients are mostly external, which the approval set lists in full and caps at 20.

**Refresh after a tx.** `TxReview.touch?: string[]`: when given, `runTx` refreshes only those addresses instead of
every key. The runner passes `[from, to]`. Without it nothing changes.

## Considerations (shown in the UI where relevant)

- Funding many addresses from one address, and sweeping them to one, links them on chain; the tab says so once.
- USDT to a new holder costs the sender about twice the energy of a transfer to an existing holder; on mainnet this
  dominates the cost (the fee estimate shows it; the rent tab can lower it).
- TRC20 transfers do not activate an address; the first TRX transfer does (1 TRX + 0.1 TRX paid by the sender).
- Keys are in the vault: it must be unlocked to generate, distribute (funder) and sweep (members). Encrypted backups
  carry the seed, so restoring the seed restores every member (labels and groups ride in the backup sections).

## Non-goals

Bulk key removal, energy delegation as sweep gas (rent / delegate tabs cover it), random send timing, more than one
token per distribution run, multisig members.
