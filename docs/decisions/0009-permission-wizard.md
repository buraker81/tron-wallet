# 0009 — Permission wizard and health check (W9, 2026-12-09)

Status: accepted. Implements the "W9 decisions" of ADR 0001.

## Context

The permissions tab edits raw permission JSON. Setting up a multisig or a hot / cold split by hand is error-prone and
a wrong owner permission locks the account for good. We want templates, a diff against the chain, lock-out checks and
a read-only health check of what is already on chain.

## Chain limits (TRON developer docs, "Multi-Signature": https://developers.tron.network/docs/multi-signature)

- At most **5 keys** per permission, no repeated address, each weight > 0 (int64).
- **1 to 8 active permissions** per update (ids 2..9); owner id 0, witness id 1. Permission name up to 32 chars.
- Threshold is a positive integer and must not exceed the sum of the key weights (else it can never be met).
- Witness permission: only for SR accounts / candidates, exactly 1 key.
- Update fee: chain parameter #22 (100 TRX on the usual parameters; the existing fee estimate reads it), plus the
  1 TRX multisig surcharge when the update itself is signed by 2+ keys.

## Templates (`src/shared/permissionTemplates.ts`, pure)

All templates output `{owner, actives}` (type 0 / type 2); the witness permission is never sent (the builder passes
`null`). Operations: DEFAULT = `PRESETS[0]` (everything except 46 AccountPermissionUpdate).

| id | input | owner | active permissions |
|---|---|---|---|
| `multisig` 2-of-3 | 3 keys | the 3 keys, weight 1 each, threshold 2 | `active0`: same keys, threshold 2, DEFAULT ops |
| `hotcold` | cold keys (1-3), cold threshold, 1 hot key | cold keys weight 1, threshold = cold threshold | `hot`: the hot key, weight 1, threshold 1, ops "Transfers only" (1, 2, 31) |
| `team` | 2-5 members, N required | members weight 1, threshold min(M, N+1) | `active0`: members weight 1, threshold N, DEFAULT ops |
| `custom` | - | the current permissions (or default), edited by hand in the existing editor | |

Operations of any active permission stay editable with `OperationsEditor`. Keys are picked from the wallet or pasted.

## Validation (`validateProposal`)

Errors block sending: invalid address, duplicate address in a permission, more than 5 keys, weight <= 0,
threshold < 1 or above the total weight, 0 or more than 8 actives, empty / over-32-char name, balance below the
update fee. Active permission names must be unique.

Lock-out rules (owner permission, using `pickSigners` against all keys in this app that can sign):
- threshold reachable with wallet keys: fine.
- not reachable (keys outside the wallet, or watch-only): **blocked until an explicit checkbox** "I control the
  owner keys outside this app"; the review shows the same warning. This covers handing the owner to a foreign address.
- Warnings (do not block): an active permission contains operation 46 (can rewrite permissions), active threshold
  lower than the owner's, the current signer address is removed from the owner, witness permission left as is.

Diff (`diffPermissions`): per permission (owner, each active by name) lines `added / removed / changed`: threshold,
keys with weights, operation count and names of operations added or removed.

Sending: existing `updatePermissions` action via `runTx` with a review (`action: updatePermissions`, args as the fee
estimate), so mainnet confirmation, automatic signers and pending multisig apply unchanged. Never broadcast from
tests.

## Health check (`src/shared/permissionHealth.ts`, pure)

Input: on-chain `AccountPermissions | null`, the account address, keys held in the app. Output findings
`{id, severity: high|medium|low|info, title, detail}`, sorted by severity.

| id | severity | rule |
|---|---|---|
| `threshold-unreachable` | high | a permission whose threshold exceeds its total weight (nothing can sign) |
| `active-can-update` | high when the active threshold is lower than owner's, else medium | an active permission includes op 46 |
| `single-key-all` | medium | owner is one key (or threshold met by one key) and an active permission allows everything the owner does (all ops) with the same key set: no separation of duties |
| `threshold-meaningless` | medium (high for owner) | permission has 2+ keys but one key alone reaches the threshold |
| `owner-external` | medium | the owner threshold cannot be reached with keys held in this app (control is outside the wallet) |
| `keys-external` | low | keys of an active permission not in the wallet (several signers needed from outside) |
| `active-empty-ops` | low | an active permission with no operations |
| `witness-oddity` | medium: not exactly 1 key; low: key is not the account and not in the wallet | witness permission present |
| `default-permissions` | info | no owner permission on chain (defaults apply) |
| `no-active` | info | no active permission (only owner can sign) |

## Advisor integration

`src/main/insights.ts::advice` (append-only change) also reads permissions and appends findings of severity high /
medium / low as suggestions (`id: perm-<id>`, kind `warn` for high / medium, `info` for low), `tab: 'permissions'`.
`Suggestion.tab` gains `'permissions'`. A failed permission read adds nothing. The permissions tab shows all
findings, including info.

## Not done

Witness permission editing, parent_id, PQ keys, multi-account templates, templates that touch more than one account.
