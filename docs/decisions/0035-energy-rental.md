# 0035 Energy rental (W37)

Status: accepted (phase 13). Scope: compare burn vs stake vs rent for the user's real energy use, and rent energy through
the official JustLend DAO energy rental contract (rent, view orders, return). Mainnet only.

## Contract: verified address

| network | contract | verified by |
|---|---|---|
| mainnet | `TU2MJ5Veik1LRAgjeSzEdvmDYx7mefJZvd` (proxy `MarketProxy`, implementation `MarketG1` `TNoHbPuBQrVanVf9qxUsSvHdB2eDkeDAKD`) | 1. JustLend developer docs, "Energy Rental" page (https://docs.justlend.org/developers/energy_rental) lists it as `EnergyRental`. 2. Tronscan contract detail (read-only, verified source `verify_status 2`): name `MarketProxy`, public tag "JustLend DAO: Energy Rental", blue tag `JustLend DAO` / `justlend.org`, creator `TZHPiv9d...bEAeM`, 4.4 M transactions. 3. The Tronscan method map selectors (`rentResource(address,uint256,uint256)` = `fd8527a1`, `returnResource` = `af6f4896`, `returnResourceByReceiver` = `f4017964`, `liquidate` = `26c01303`) match the documented signatures, and live constant calls (`badDebt()`, `totalRent()`, `feeRatio()`, `minFee()`, `_rentalRate(...)`, `rentals(...)`) answer on mainnet. A unit test pins the selectors. |
| nile | none | `wallet/getcontract` on `nile.trongrid.io` for the mainnet address returns `{}`; the docs list no other network |
| shasta | none | docs list mainnet only |

`getcontract` returns an empty ABI for both the proxy and the implementation (the ABI is only on the explorer), so the
ABI is not read on chain; the minimal method set is taken from the docs and the selectors are cross-checked against
Tronscan's method map. The address is pinned in a table (`src/shared/rental.ts`), never user supplied. On nile / shasta
the rent tab shows the planner comparison only, with a note.

## How it works (from the docs and live reads)

- `rentResource(address receiver, uint256 amount, uint256 resourceType) payable`: `amount` is **delegated TRX in sun**
  (stake-equivalent, not energy units); `resourceType` 0 = bandwidth, 1 = energy. The TRX sent as `msg.value` is the
  prepayment: rent plus a security deposit. The contract delegates `amount` of its staked TRX to `receiver`. Receiver
  must be an activated regular account (not a contract). The order key is `(renter, receiver, resourceType)`; calling
  again tops it up.
- Energy received = `amountTrx * energyPerTrx` (same ratio as staking: `TotalEnergyLimit / TotalEnergyWeight`).
- Price: per second per sun, scaled by 1e18: `_rentalRate(amount, type)` (live: about 4.575e9, i.e. 4.575e-9 per
  second, 0.0395 % of the delegated TRX per day). `_stableRate(type)` is a floor used for the prepayment.
- Prepayment (docs): `ceil(amountSun * max(rentalRate, stableRate) * (durationSeconds + 86400 + liquidateThreshold) / 1e18) + feeSun`,
  `feeSun = max(minFee(), ceil(amountSun * feeRatio() / 1e18))` (live: `minFee` 20 TRX, `feeRatio` 8e13 = 0.008 %).
  The docs call it a budget estimate, not a quote.
- No minimum or maximum duration is documented: duration only sizes the prepayment; the order runs until returned or
  liquidated. Renewal top-ups must be above 1 TRX.
- Return: `returnResource(receiver, amountSun, 1)` by the renter (or `returnResourceByReceiver` by the receiver). Rent
  accrues through a global `rentIndex` while the order is open; on return the accrued rent (`usageRental`) is taken
  from the deposit and the rest goes back (`subedSecurityDeposit`). A partial return releases no deposit. If the
  deposit no longer covers the rent, the order is emptied and anyone can `liquidate` (liquidator fee `liquidateFee`,
  remainder `sendBack`). The docs give no exact refund formula and do not say whether the fee reserve is refunded on a
  normal return.
- Views: `rentals(renter, receiver, type)` -> `(amount, securityDeposit, rentIndex)`;
  `getRentInfo(renter, receiver, type)` -> `(securityDeposit after accrued rent, rentIndex, liquidatable)`; `rentPaused(type)`.
- Events: `RentResource`, `ReturnResource`, `Liquidate`, `RentClaimed` (signatures in the docs).

## Decisions

1. Only this contract; no other marketplace, no API key, no custodial or off-chain service.
2. Rent goes through the normal pipeline: `BUILDERS.rentEnergy` / `returnEnergy` (a `triggerSmartContract` with
   `callValue`), review modal, spending policies, fee estimate, signing options, multisig.
3. The deposit is computed by the builder from live chain reads (never typed by the user) with the docs formula plus a
   1 % margin; the excess stays in the deposit and comes back on return. The review shows delegated TRX, energy,
   prepayment, estimated rent / day, reserve and fee, and that rent is charged per second while the order is open.
4. Cost model (`src/shared/rental.ts`): rent = `amountSun * rentalRate * seconds / 1e18`; the fee reserve is counted as
   spent (worst case, the docs do not promise a refund); the rest of the prepayment is refundable (reserve). Result
   is an estimate: the rate moves with the market.
5. Comparison for the account's real usage: energy per day from the last 30 days of cached history (`window.energy`),
   less the energy already available from staking (same rule as the cost planner). Burn = shortfall * energy price;
   rent = delegated TRX needed for the shortfall * rate (+ fee); stake = TRX to lock (opportunity cost at an assumed
   4 % yearly, shown as an assumption). The cheapest option is named; no financial advice wording beyond the numbers.
6. Policies: the TRX sent with the call is a `call` move in TRX (counts to per-tx / daily limits). An allow-list policy
   blocks it unless the rental contract is a contact (intended: the user opts in). Watch-only accounts can view only.
7. Receiver defaults to the account itself; another receiver goes through the usual recipient checks (activated, not a
   contract, contacts, lookalike).
8. Orders list: `rentals()` for each own address (incl. watch-only for viewing) plus receivers the user used before
   (remembered locally) and an "other receiver" lookup. No chain-wide scan.
9. Tests: pure model (formula, refund, comparison, selector pin), intent / policy of a rent tx, IPC schemas, mock,
   a read-only mainnet integration test (skipped when the node is unreachable). Rent is never broadcast by tests.

## Not covered

Bandwidth rental (resourceType 0), `returnResourceByReceiver` (receiver side), liquidation, `claimRental` (sTRX only).
