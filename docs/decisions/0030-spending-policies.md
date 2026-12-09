# 0030 Spending policies (W32)

Status: accepted (2026-12-09). Roadmap: ADR 0001 phase 11.

## Context

The wallet signs whatever the user (or a compromised renderer) asks for. A local safety net that caps how much can leave an
account, and where it can go, limits the damage of a typo, a bad batch or a renderer bug. It is **not** a security boundary
against someone who knows the vault password: they can change the policy (after the cool-down) or use another tool with the
same key.

## Decisions

### Where policies live

Per account, per network (`<network>:<address>`), inside the encrypted vault (`VaultData.policies`), so a file edit cannot
change them. Reading needs the vault unlocked. Because a keys.json account does not need the vault to sign, a plain
non-secret hint file `policies-hint.json` (next to `vault.json`) lists the accounts that have an active policy; when the vault
is locked and the sending account is in the hint, signing is refused ("unlock the vault to check the spending policy").
Deleting the hint needs disk access, which is outside the threat model.

### Rules (all optional; a missing rule does not limit)

| rule | meaning |
|---|---|
| `perTxMax[unit]` | one tx may not move more than this of that unit |
| `dailyMax[unit]` | rolling 24 h total of this app's broadcast txs from the account, plus this one, may not exceed it |
| `allowlistOnly` | recipients must be an own signable key or a contact on the network (watch-only is not trust) |
| `newRecipientHours` | a contact younger than N hours cannot receive value (own keys are exempt) |
| `confirmAbove[unit]` | a tx above this amount needs the typed phrase (review) and a native dialog (main) |

Units are the asset itself: `TRX`, `trc20:<contract>`, `trc10:<id>`. Different units are **never** summed or converted (no
price feed in a safety rule); a limit exists per unit that has one. Limits are stored as decimal strings in display units and
compared as bigint raw units.

### What counts as moving value (read from the built tx, never from renderer input)

- `TransferContract` (TRX), `TransferAssetContract` (TRC10).
- `TriggerSmartContract`: `transfer(address,uint256)` (token = contract, recipient = argument), TRC721
  `safeTransferFrom(address,address,uint256)` (recipient = argument, no amount, only the recipient rules apply), `call_value`
  > 0 (TRX, recipient = the contract).
- `approve(spender, amount)`: recipient rules only (spender must be allowlisted); amounts are not limited (unlimited approvals
  have their own warning and the approvals tab).
- Any other contract call: only a `call_value` is valued. With `allowlistOnly` the contract address must be allowlisted. Its
  token effects are unknown and **not covered**.
- Not covered: stake / unstake / vote / delegate / permission updates (nothing leaves the account for good; permission updates
  have their own lock-out checks), `transferFrom` by a spender, anything signed in another tool.

### Evaluation order

1. Hard blocks, all reported together: allowlist, new-recipient cool-down, per-tx max, daily max.
2. Confirm reasons (only when not blocked or shown beside the blocks): amount above `confirmAbove`.

`evaluate(policy, intent, ctx)` is pure (`src/shared/policies.ts`); `ctx` carries `now`, the recipients' trust data and the
spend log. Equal to the limit is allowed.

### Daily spend

Table `spend_log(txid, network, owner, unit, raw, at)` in `cache.sqlite`, written when this app **broadcasts** (the shared
`broadcast()`), one row per moved unit. The window is the last 24 h rolling. Pending partially signed txs count when they are
finally broadcast. If the database cannot be opened, an in-memory list is used (the limit then forgets the past on restart).

### Enforcement points (main, before any signature)

`multisig.execute` (every action, so every builder, batch rows and contract tab), `signTx` (online and offline `signLocal`), and
`broadcastTx` (a tx signed elsewhere and broadcast here). A block throws `Spending policy: <reasons>`. Confirm reasons raise a
native dialog (Cancel / Confirm) in main on every network, because a renderer flag could be forged. The review modal calls
`policyCheck` (same builder, same evaluation) first: blocks disable the confirm button and are listed, confirm reasons need a
typed phrase (`confirm`) before the button works. Batch rows are enforced one by one in main; a blocked row fails with the
reason and the rest continue unless stop-on-error is on.

Offline signing: **enforced** (policy store, contacts and spend log are local; nothing needs the network). The offline machine
has to have the vault with the policy and its own spend log; a machine without the vault is a different trust zone.

### Changing a policy

Password required (`verifyPassword`) for every change. The form submits the desired policy; main takes, per field, the
stricter of current and desired and applies that at once (**tightening**: lower limit, new limit, allowlist on, longer
cool-down). If the desired policy is looser anywhere (raise or remove a limit, allowlist off, shorter cool-down, lower the
loosening delay) it is stored as `pending` with `effectiveAt = now + coolDownHours` (default 24, choices 1..168, taken from the
**current** policy). A later tightening also tightens the pending target. Pending applies lazily at the next read. Cancelling a
pending change needs no password. The loosening delay is itself protected by the same rule (lowering it is a loosening).

Contact age for `newRecipientHours` comes from the contact id (`c_<base36 time>...`); ids that do not parse (imports) use a
first-seen record (table `recipient_seen`, written the first time the recipient is evaluated), so such a contact waits the
cool-down after its first payment attempt. The rule only concerns contacts: an address that is no contact is not delayed by it
(combine with allowlist-only to cover those).

### UI

A `policies` tab in the security group (next to permissions: both decide what the account can do). It works in offline mode
(local only). Editing happens in a form that starts from the current rules and shows whether the change tightens or loosens.

### Not decided here

Spending limits across several own accounts, per-recipient limits, time-of-day windows.
