# ADR 0012: vote optimizer (W12)

Status: accepted (2026-12-09). Parent: ADR 0001, "W12 decisions".

## Problem
The Vote tab lists SRs by votes only. Voters earn rewards, but which SR pays more depends on its brokerage, its rank
(top 27 also share block rewards) and how many votes it already has. The wallet should show an *estimated* APR per
SR, suggest a split for the user's tron power and say what it would earn per day. It must never present the numbers
as a guarantee.

## How rewards work (researched)
Sources: TRON developer docs, [Reward calculation](https://developers.tron.network/docs/reward-calculation) and
[Super Representatives](https://developers.tron.network/docs/super-representatives); live values read from
Shasta with `wallet/getchainparameters` / `wallet/getBrokerage` on 2026-12-09. Older docs (and a TIP) still quote
16 / 160 TRX; the current docs say 8 / 128. We never hard-code them: the chain parameters are read.

| Item | Source | Value (mainnet docs) |
|---|---|---|
| block production reward | `getWitnessPayPerBlock` (sun) | 8 TRX per block, paid to the SR that produced the block (top 27 only) |
| vote reward | `getWitness127PayPerBlock` (sun) | 128 TRX per block, shared by the top **127** candidates (27 SRs + SR Partners rank 28-127) in proportion to votes |
| brokerage | `getBrokerage(address)` | percent the SR / SRP **keeps**; voters split the rest (default 20) |
| maintenance period | `getMaintenanceTimeInterval` (ms) | 6 h on mainnet (Shasta: 10 min, read from the chain) |
| blocks / day | docs | 28800 slots, minus 2 skipped slots per maintenance: 28800 - 2 * (24 h / period) = 28792 on mainnet |

Voter formulas (docs, for a voter with `x` votes for candidate `i`; 1 vote = 1 staked TRX):

- vote reward per day = `P_v * x / V127 * (1 - b_i)`, with `P_v = voteRewardPerBlock * blocksPerDay`,
  `V127` = total votes of the top 127.
- block reward per day (top 27 only) = `(P_b / 27) * (1 - b_i) * x / v_i`, with `P_b = blockRewardPerBlock * blocksPerDay`,
  `v_i` the SR's total votes. The docs' per-SR share `P_b / 27` assumes every SR produces all its slots.
- Brokerage changes apply from the next maintenance. Vote changes apply at the next maintenance; rewards accrue per
  cycle and need an explicit claim (WithdrawBalance, once per 24 h, already in the tab).

Unsure / not modelled (the UI says "estimate"):
- Missed blocks (the docs' 3,685,376 / day is a theoretical maximum). SRs that miss slots earn less block reward.
- The docs do not say exactly how `V127` is counted when votes change mid-cycle; we use the votes at the time of the
  read and treat them as constant for the day.
- Ranks move at every maintenance; brokerage can change; rewards of an SR that leaves the top 127 stop.
- APR is TRX earned per TRX of votes; it ignores compounding and that staked TRX could earn elsewhere (e.g. resources).

## Model (pure, `src/shared/voteModel.ts`)
Input: `RewardParams {blockRewardTrx, voteRewardTrx, blocksPerDay, activeSRs: 27, voteRankers: 127}` and a list of SRs
`{address, name, votes, brokerage?}` (brokerage as a fraction the SR keeps; `undefined` = not fetched).

- `rankSRs`: sort by votes desc (stable), rank 1..n.
- `evaluate(params, srs, alloc)`: the exact daily reward in TRX of `alloc` (votes added on top of `srs`). It adds
  `alloc` to the SR votes, **re-ranks**, computes `V127` and the top 27 on the modified list, then sums the formulas
  above per allocated SR. So my own votes change the SR's total (block-reward share per vote falls as `1/(v+x)`),
  `V127` (dilutes everyone, my other SRs included) and may lift an SR into the top 27 / 127.
- `aprFor(srs, address)`: marginal estimated APR = `evaluate(.., {address: 1}) * 365` (one vote). An SR outside the
  top 127 shows 0 and "no reward". SRs without brokerage show no APR.
- `optimize`: greedy marginal allocation. Budget (power, or the unused power with "keep current votes") is placed in
  steps (budget/300, at least 1 vote); each step goes to the SR with the highest increase of `evaluate`. The same
  `evaluate` is used, so dilution and the own-votes effect are in the greedy choice. Constraints: at most `N` distinct
  SRs (the set counts kept votes), at most `maxShare` of the total tron power per SR. Unallocated rest (cap
  infeasible) is reported. Only SRs whose brokerage is known are candidates.
- Current votes baseline: the SR list already contains my current votes. For "replace" the baseline subtracts them
  first (`withoutVotes`), so the current split and the suggested split are compared on the same footing:
  `currentDaily = evaluate(base, current)`, `suggestedDaily = evaluate(base, suggested)`.
- Expected TRX/day is shown for both the current and the suggested split.

Effect of the diversification cap: the optimum without a cap tends to put everything on the single best SR until
its own dilution lowers the marginal return; the default cap is 25 % of the power and default N = 10, which also
spreads the risk of a single SR changing brokerage or being demoted. The user can change both.

## Data (main process)
`srRewards()` in `src/main/tron.ts` (cached 10 min per network + node, in memory):
1. `listSuperRepresentatives` (existing), ranked by votes.
2. `getChainParameters` for the four parameters above (defaults 8 / 128 / 6 h if missing, flagged `defaults: true`).
3. `getBrokerage(address)` for the **top 60** only, in batches of 4 through the existing per-host queue
   (`ratelimit.ts`). Ranks above 60 get `brokerage: undefined`; they are far below the top 127 reward threshold in
   usefulness and fetching 200+ calls on keyless mainnet (~3 req/s) would take over a minute. A failed call leaves
   brokerage undefined for that SR.
4. The renderer calls `window.api.srRewards()`; the plain `listSRs()` stays for the fast first paint.

## UI (Vote tab)
- New column "apr (est.)" with a tooltip: the formula, the parameters used, "estimate, not a guarantee".
- "optimizer" panel: tron power (read-only), max SRs N, max share per SR (%), checkbox "keep current votes (only
  place the unused power)". Button "suggest" shows the split with APR per SR and the expected TRX/day for the
  suggested vs the current split; "apply to form" fills the vote inputs. A clear line: **a vote transaction replaces
  all votes**; applying fills the form with the complete new set, nothing is sent until "submit votes" (and the
  review screen).
- Advisor (Insights): when `power > 0`, votes are placed, and the suggested split (N = 10, cap 25 %, replace) beats
  the current one by >= 15 % and >= 0.5 TRX/day, a suggestion "vote split earns less than the optimum" is appended
  (tab: vote). A failed fetch adds nothing.

## Testing
`test/voteModel.test.ts` (pure): blocks per day, evaluate against hand-computed numbers, rank change on adding votes,
marginal APR falling with own votes, greedy honours N / cap / budget, keep-current, unknown brokerage excluded.
`test-int` Shasta read-only case: `srRewards()` returns SRs with brokerage and finite APR numbers.
