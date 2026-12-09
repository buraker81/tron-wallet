# ADR 0017: Payment requests (W17)

Status: accepted (2026-12-09). Branch `w17-payment-requests`. Roadmap entry: ADR 0001, "W17 decisions".

## Context

The receive modal shows a QR of the bare address. A payee wants to ask for a specific amount of a specific token
with a memo, and a payer wants to paste or scan that request into a send form instead of retyping it.

## Research: is there a TRON payment URI?

Searched (2026-12-09) for a `tron:` payment URI, TronLink / Trust Wallet / Binance Pay deep links and any TRON
counterpart of BIP-21 / EIP-681. Result: **no widely adopted standard exists**.

- TronLink's documented deep link (`tronlinkoutside://pull.activity?param=<urlencoded json>`) is a dApp bridge for
  login / sign requests, not a payment request ([TronLink docs](https://docs.tronlink.org)). Wallets scan a bare
  `T...` address from QR codes and ignore amounts.
- `tron:<network>` appears as a network identifier in x402-style payment routes
  ([t402 TRON guide](https://t402-docs.pages.dev/guides/tron-integration)); that is a CAIP-like id, not a URI for
  payees.
- Other chains do have standards, which this format follows in spirit: BIP-21 (`bitcoin:<addr>?amount=&label=&message=`,
  `req-` prefix for must-understand params), [EIP-681](https://eips.ethereum.org/EIPS/eip-681)
  (`ethereum:<addr>[@chain]/transfer?address=&uint256=`), [TON deep links](https://docs.ton.org/ecosystem/wallet-apps/deep-links)
  (`ton://transfer/<addr>?jetton=&amount=&text=`) and [Helium](https://docs.helium.com/deep-links-and-qr-codes)
  (`helium://payment?address=&amount=&memo=`).

Decision: define our own format, modelled on BIP-21 (the simplest, and amounts in human decimals), and document it as
this app's format. Other wallets will still read the address in a QR only if they tolerate the `tron:` prefix; the
modal therefore also keeps the plain-address QR available (toggle), so nothing regresses for third-party payers.

## Format

```
tron:<address>[?amount=<decimal>][&token=<trx|TRC20 contract|TRC10 id>][&memo=<text>][&network=<mainnet|shasta|nile>]
```

- Scheme `tron` (case-insensitive on input, lowercase on output). `tron://<address>` is also accepted on input.
- `address`: `T` + 33 base58 characters. The pure parser checks the shape; the send form's recipient guard still runs
  the base58check and on-chain checks.
- `amount`: human decimal, `^\d+(\.\d{1,18})?$`, greater than zero. No exponent, sign, grouping or comma. Precision
  is checked against the token's decimals when filled (`toRawUnits`), never with floats. Amounts stay strings.
- `token`: `trx` (default when absent), a TRC20 contract address (`T...`), or a TRC10 id (digits). Anything else is
  rejected. Token symbols are **not** accepted: a symbol is spoofable, a contract / id is not.
- `memo`: percent-encoded UTF-8, at most 128 bytes (same cap as batch notes); control characters rejected. It fills
  the on-chain note field (which costs a memo fee).
- `network`: optional hint. The address is identical on every network, so the form warns when it differs from the
  selected node network. It never switches the network.
- Strictness: duplicate parameters, malformed percent-encoding and unknown `req-*` parameters are errors; other
  unknown parameters are ignored (forward compatible). Anything over 1 KB is rejected.

## Fill rules (send forms)

1. A request never sends by itself. It only fills fields; the user still presses send, and the normal review modal and
   recipient guard apply. The address is shown in full in the fill banner and the review.
2. Pasting a `tron:` URI into the address field, pressing "paste request", or scanning with the W11 camera scanner
   parses it. A plain address pasted behaves as before.
3. `token=trx` fills the TRX form. A TRC20 / TRC10 token that is in the token list switches to the send-token tab and
   selects it. An **unknown** token is not added silently: the banner says "unknown token <ref>" and offers "add
   token" (existing `addToken`, which reads metadata on chain); after adding, the request is applied.
4. Amount is converted with `toRawUnits` against the token's decimals; too many decimals shows the existing warning
   and leaves the amount in the field for the user to fix, nothing is rounded.
5. The memo goes into the note field. Existing field values are overwritten only by an explicit paste / scan, and the
   banner lists what was filled so a swapped address is visible.

## Security notes

- Clipboard hijackers swap addresses; the address is displayed in grouped full form in the banner and the existing
  guards (lookalike, first-time recipient) still run on the filled address.
- A QR from an untrusted payer may carry a lookalike token contract: only the contract is trusted, the banner prints
  symbol (when listed) plus the full contract; unknown ones need the explicit add step.
- No network request is made while parsing. The scanner is the W11 component (camera only while open).

## Receive modal

Optional amount / token / memo fields build the URI with the same module; QR, "copy request" and "copy address". The
token select lists TRX plus the network's tokens. Invalid input shows the parser error and falls back to the address
QR.
