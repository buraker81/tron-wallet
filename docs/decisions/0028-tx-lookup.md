# ADR 0028: transaction lookup / decoder (W30)

Status: accepted (2026-12-09)

## Context
"What did this transaction do?" comes up for txids from a support chat, an explorer link, a phishing report or our
own history. Today the answer is Tronscan. The wallet already holds everything needed to decode it locally (ABI
loading, TRC20 decoding, fee split, anomaly rules, labels), and a local decode does not tell a third party which tx
(or which of our addresses) we care about.

## Decision

**Read-only.** Nothing is signed or broadcast; no key is read. The tab is `lookup` (tools group). It works for any
tx on the selected network, whether or not it involves our addresses. Offline mode blocks it (needs a node).

### Input
A 64-hex txid (optional `0x`), or a Tronscan URL containing `/transaction/<txid>` (also `#/transaction/<txid>`).
`parseTxRef` is pure. A palette command "lookup tx <input>" and a "decode" link on every history row open the tab with
the txid. Recent lookups (txid, type, time) live in renderer memory for the session only; nothing is persisted.

### Data sources (selected node, `tw()`)
- `wallet/gettransactionbyid`: contract type, parameter, `ret.contractRet`, signatures, `raw_data.data` (memo),
  `Permission_id`, expiration.
- `wallet/gettransactioninfobyid`: block number and time, `fee`, `receipt` (`net_usage`, `net_fee`, `energy_usage`,
  `energy_fee`, `energy_usage_total`, `origin_energy_usage`, `result`), `log[]` (event logs), `internal_transactions[]`,
  `resMessage` (hex revert text), `contractResult`, `contract_address`.
- Confirmations: `latest block - block number` (`getCurrentBlock`); a tx not yet in a block is shown as pending
  (only the first source answers). An unknown txid is a clear "not found on <network>" error (wrong network is the
  usual cause; the message says so).
- ABI of the called contract: `contractAbi()` (on-chain ABI, proxy implementation merged when `proxy.implementation`
  is known). Failure is not an error: decoding falls back to the selector table.
- Tronscan tags only when the user turned public labels on (`publicTags`, mainnet): same rule as everywhere else.
  No other third-party call. Token symbol / decimals of an unlisted TRC20 are read on chain (`symbol()`,
  `decimals()`, constant calls, cached, at most 8 contracts per lookup).

### What is shown (sections, top to bottom)
1. Summary: type (our `txtypes` label), result (`SUCCESS` / `REVERT` / `OUT_OF_ENERGY`... plus revert reason decoded
   with `revertReason` from `resMessage` / `contractResult`), block, time, confirmations, txid.
2. Parties: owner, to / contract, and every address in transfers and events, each with a label: own key (`#id label`),
   watch-only (`watch-only`), contact, listed token / contract name, Tronscan tag (when enabled). Watch-only is never
   shown as "yours".
3. Movements: TRX amount, TRC10 (`trc10Id`, listed symbol or `trc10 #id`), TRC20 transfers from the call data and from
   `Transfer` events (so router swaps, multi-transfers and internal moves show up), TRC20 approvals (unlimited
   flagged), internal TRX transfers (`internal_transactions`).
4. Call: method and decoded parameters. Order of sources: ABI entry matching the 4-byte selector (full decode with
   TronWeb `decodeParams`, tuples and dynamic types included); else a built-in selector table (ERC20 / TRC20 / ERC721 /
   WETH-like: `transfer`, `approve`, `transferFrom`, `increaseAllowance`, `safeTransferFrom`, `setApprovalForAll`,
   `mint`, `burn`, `deposit`, `withdraw`, `permit`, `multicall`...) with static-type decoding; else raw words. Source
   (`abi` / `table` / `unknown`) is shown so a guess is never presented as a fact. A table entry whose data length
   does not fit its types is shown as raw (no half decode).
5. Events: `Transfer` (ERC20: 3 topics + value data; ERC721: 4 topics) and `Approval` / `ApprovalForAll` decoded
   with the built-in topic table; any other topic is decoded when the contract ABI has the event (indexed flags kept
   from the ABI), else shown as topic0 + raw data.
6. Fees: total TRX burned, split with the same `splitFees` as history (bandwidth, energy, activation, memo,
   multi-sig, permission, other; one source of truth, parameters from `feeParams()`), plus resource use: bandwidth used
   (staked or free; `net_usage`) vs burned, energy from staking vs burned, `origin_energy_usage` (contract owner paid
   part), signature count, permission id.
7. Memo text (`raw_data.data`, UTF-8; control and bidi characters are replaced, same as elsewhere).
8. Findings (see below).
9. Raw JSON (tx and info), collapsed, with copy.

### Anomaly rules on a tx that is not ours
`shared/txlookup.ts` `lookupFindings` is pure and reuses `Anomaly` / `AnomalyRule` / `Severity`, `isLookalike` and
`DEFAULT_ANOMALY_PARAMS` from `shared/anomaly.ts`, so ids and thresholds match Insights. It does not run
`detectAnomalies` itself: the history rules (large outflow, burst, odd hour, sweep, high fee) compare a tx to the
account's own past and have no meaning for a stranger's tx. Rules that are properties of the tx itself are applied:

| rule | applied when |
|---|---|
| `poisoning` | a party of a movement is not trusted and is a lookalike (`isLookalike`, params 3 / 4) of a trusted address. Trusted = our signable keys, contacts of the network, addresses we paid before (`pastRecipients` of every signable key, cache only, no network) |
| `zero-value` | a TRC20 transfer of 0 whose initiator (tx owner) is not the `from` of the transfer (someone moved 0 "for" another address); severity high when from / to is ours, else medium |
| `dust` | a movement into one of our addresses, below the dust limit of the unit, from an address we never paid (needs history; with no cache the finding is skipped, not guessed) |
| `fake-token` | a TRC20 whose symbol equals a listed token symbol on another contract (USDT excluded as in anomaly.ts) |
| `blacklisted-sender` | USDT arriving at one of our addresses from a sender the USDT contract reports blacklisted (`blacklistStatus`, on chain, only when the receiver is ours: at most 3 senders checked) |
| `approve` | any TRC20 `approve` (call or event): unlimited = high, spender trusted = low, else medium |
| `permission` | `AccountPermissionUpdate`: high when the owner is ours, else medium |
| `failed-fee` | result is not SUCCESS and TRX was burned: low |

"Ours" is `signableKeys()`; watch-only addresses count as `watched` and never as trust (CLAUDE.md "Watch-only is not
trust"): a movement into a watch-only address is shown with a `watch-only` tag, no `dust` / `blacklisted-sender` finding
is raised for it. A tx unrelated to any of our addresses still gets `poisoning` (against contacts and own keys),
`zero-value` (medium), `fake-token`, `approve`, `permission`, `failed-fee`.

### Modules
- `src/shared/txlookup.ts` (pure, unit tested): `parseTxRef`, `SELECTORS`, `decodeStatic`, `decodeKnownCall`,
  `EVENT_TOPICS`, `decodeKnownEvent`, `lookupFindings`, result types.
- `src/main/txlookup.ts`: fetches, builds labels, decodes with ABI, assembles `TxLookup`. IPC `lookupTx(input)`.
- `src/main/history.ts` exports `splitFees` and `feeParams` (no behaviour change).
- `src/shared/abi.ts` keeps `indexed` on event parameters (`AbiParam.indexed`, optional; absent elsewhere).
- Renderer: `components/Lookup.tsx`; mock in `mockApi.ts`; palette command; History "decode" link.

## Not covered
- Block-level or account-level queries, contract source verification, token price at the time of the tx.
- Decoding of `multicall` / router inner calls beyond showing the selector and the Transfer events they emit.
- Internal call trace (only `internal_transactions` as reported by the node).
