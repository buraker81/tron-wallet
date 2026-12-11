# 0050: Group sweep can lend energy instead of sending TRX

Status: accepted (2026-12-11)

## Context

ADR 0049's sweep pays token fees with **TRX top-ups**: a member that holds only USDT gets
`est × 1.15 + 0.5` TRX from a gas payer, burns most of it on energy, and the rest comes back with the
member's TRX. Every token transfer burns about 6.5 TRX of energy (65k energy at 100 sun; twice that to an
address that has never held the token). A payer with staked TRX already owns that energy and could lend it.

Facts the design rests on:

- An address that has never received TRX does not exist on chain. **Activation cannot be delegated**: it is a
  1 TRX fee plus bandwidth, paid by whoever creates the account (`createAccount`, or the first TRX transfer).
  `delegateResource` to an account that does not exist fails.
- Delegation without a lock can be reclaimed at any time. When it is reclaimed, the energy the receiver used
  moves back to the owner's usage and recovers over 24 h. So one stake can be lent to member after member, but
  the energy actually used adds up: the payer can lend about `delegatable stake` worth of energy per day.
- The minimum delegation is 1 TRX of stake. Energy per TRX of stake = `TotalEnergyLimit / TotalEnergyWeight`
  (`getAccountResources`), bandwidth per TRX = `TotalNetLimit / TotalNetWeight`.
- An activated account has 600 free bandwidth per day. One USDT transfer is ~345 bytes, a TRX transfer ~267:
  one token transfer fits, a second token transfer or token + TRX does not (the TRX transfer then burns ~0.27
  TRX from the member's own TRX, as before).

## Decision

Sweep gets a **gas** choice: `top up trx` (ADR 0049, default) or `lend energy` (Stake 2.0).

With `lend energy`, a member that sends tokens gets, from the gas payer:

1. `activate` if the member does not exist yet (`createAccount`, 1 TRX fee, payer's bandwidth),
2. `lend energy`: `max(1, ceil(energy × 1.1 / energyPerTrx))` TRX of stake, no lock,
3. `lend bandwidth` only when the member's token transfers do not fit its free bandwidth,
4. then the member's token transfers and the TRX left (as before),
5. `reclaim` bandwidth and energy, **always**, also when a token transfer failed (cleanup step).

Budget: the plan walks the members in order and keeps the payer's delegatable stake, minus what each member is
expected to use (`used energy / energyPerTrx`). Members beyond it, or when the payer has nothing staked for
energy, fall back to a TRX top-up and the plan says how many. Nothing is burned for energy on lent members;
the payer's cost is the activations plus the bandwidth of its own delegate / reclaim / activate txs (free or
staked bandwidth first, ~0.3 TRX each otherwise).

Recovery: the sweep panel reads the payer's outgoing delegations; any still out to members of this group are
shown with "reclaim all" (a run that was stopped, a crash, a failed cleanup).

### Approval (mainnet)

The one-dialog approval set (ADR 0049) also covers `activate`, `delegate:<energy|bandwidth>` and
`reclaim:<energy|bandwidth>` items, matched on owner, receiver, resource and stake amount ≤ max:

- receivers of these items must be **signable keys of this app** (lending to an outside address is not covered);
- a delegation with a lock never matches (it could not be reclaimed);
- the dialog lists "lends up to X TRX of staked energy, reclaimed after use" and the number of activations;
  reclaims are listed as returning, not as cost.

## Non-goals

- No energy rental market here (ADR 0039 has JustLend): lending is from the payer's own stake.
- No parallel lending to many members at once (the budget model and cleanup stay simple and sequential).
- Distribute does not lend: it sends TRX / tokens to members, which is what it is for.
