# ADR 0025: governance view, proposals and chain parameters (W27)

Status: accepted (2026-12-09). Parent: ADR 0001, "W27 decisions".

## Problem
Fee constants (bandwidth price, energy price, memo / multisig / permission fees, delegate lock cap) change through
SR proposals. The wallet reads them live in the fee model, but the user cannot see what they are, when they last
changed, or what is being voted on now. This tab is read-only: creating, approving or deleting a proposal is an SR
action and stays out of scope (nothing is signed or broadcast).

## Data sources (researched)
1. **`wallet/getchainparameters`** (TronWeb `trx.getChainParameters()`, already used by estimate / history /
   insights / multisig). Returns `{chainParameter: [{key, value}]}` where `key` is the java-tron getter name
   (`getTransactionFee`, `getMemoFee`, ...). A missing `value` means 0 / unset. It also holds read-only
   runtime values that are not proposal parameters (`getTotalEnergyTargetLimit`, `getTotalEnergyAverageUsage`);
   those get no proposal id and are shown as "chain state".
2. **`wallet/listproposals`** (TronWeb `trx.listProposals()`; java-tron `Wallet.getProposalList`). Returns all
   proposals: `{proposal_id, proposer_address (hex), parameters: [{key: <int id>, value}], expiration_time,
   create_time, approvals: [hex...], state}`. `state` is `PENDING | APPROVED | DISAPPROVED | CANCELED` (java-tron
   `Proposal.State`). Checked live on Shasta: ids are integers and `approvals` is absent when empty. The list is
   unpaged on the node (Shasta: 113), so paging is done locally. The node has no state filter.
3. **`wallet/getproposalbyid`** (TronWeb `trx.getProposal(id)`): same record for one id. Not needed, the list holds
   everything; kept out to save requests (3 req/s on keyless mainnet).
4. **Parameter id to key table**: java-tron `ProposalUtil.ProposalType` (actuator module,
   https://github.com/tronprotocol/java-tron, file `ProposalUtil.java`, read 2026-12-09), cross-checked with the
   getter names that Shasta's `getchainparameters` actually returns. TRON docs call the same table "committee
   parameters". Ids 27, 28, 34, 42, 43, 58 are commented out in java-tron (never active) and not in the table.

## Decisions
- **Shared table** `src/shared/governance.ts`: `id -> {key, name, label, unit, format}`. Formats: `sun` (shown in
  trx), `sunPerUnit` (sun per byte / energy, shown as is), `bool` (0 / 1 as on / off), `ms` (duration), `blocks`
  (3 s blocks, shown as time), `count` (plain number), `percent` is not needed. Unknown ids render as
  `parameter #N` with the raw value, so a new java-tron parameter never breaks the tab.
- **Status**: node `state` wins (`APPROVED` approved, `DISAPPROVED` / `CANCELED` rejected); a `PENDING` proposal whose
  `expiration_time` is in the past is `expired`, otherwise `open`. Filters: all / open / approved / expired / rejected,
  each with its count. Single `governance` IPC call returns parameters + proposals; filtering and paging (25 rows,
  "show more") happen in the renderer on the cached list.
- **Approval threshold**: java-tron approves with at least 70 % of the 27 active SRs (19 approvals). The count is
  shown as `n / 27` (constant `ACTIVE_SRS`, in the table file) and does not decide status: only the node's `state`
  does. On Shasta the SR set differs, so the denominator is informational.
- **"Affects this app"**: a hard-coded set of parameter names read by the fee model today (`getTransactionFee`,
  `getEnergyFee`, `getCreateAccountFee`, `getCreateNewAccountFeeInSystemContract`, `getMemoFee`, `getMultiSignFee`,
  `getUpdateAccountPermissionFee`, `getMaxDelegateLockPeriod`, `getFreeNetLimit`, `getTotalNetLimit`,
  `getMaxFeeLimit`, `getUnfreezeDelayDays`). Marker "used by fee estimates" in the table; a test pins the set to the
  names in the table so a rename cannot silently drop one.
- **Change history**: for each parameter, the newest `APPROVED` proposal that contains its id (by `create_time`) is
  linked ("last changed by proposal #N, date"). Derived from the list only; parameters never changed by a proposal
  (genesis values) show nothing.
- **Own approval state**: if the selected address is an SR (listed by `listSuperRepresentatives`), proposals show
  whether it is among `approvals` ("approved by this account"). Display only.
- **Proposer label**: the SR's name from `listSRs` (url) or a contact label, else the short address.
- **Cache**: proposals and parameters cached 5 min per network (`fresh` bypasses). All requests go through `tw()` so
  the rate-limit queue applies. Proposals are returned newest first, paged 25 at a time from the cache, with counts
  per filter.
- **Placement**: new `governance` tab in the `tools` group (the only group that already mixes read-only network
  views and tx tools). IPC: `governance(address, fresh)`.
- **Out of scope**: proposal create / approve / delete, notifications for new proposals, exchange of parameters
  between networks.

## Tests
Pure logic (`test/governance.test.ts`): table lookups and fallback, formatting per kind, status / expiry, filter,
last-change derivation, fee-model marker set. Shasta (read only): proposals load, parameters decode, every id seen
has a table entry or the fallback.
