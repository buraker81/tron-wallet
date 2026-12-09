# 0005 — Batch payouts (CSV) and the pre-sign review screen (W5)

Status: accepted (2026-12-09). Parent: `0001-wallet-flows-roadmap.md`, section "W5 decisions".

## Batch CSV

Format: `address,amount[,token][,note]`, one payment per line. Pure parsing and validation live in
`src/shared/batch.ts` (no I/O, unit tested in `test/batch.test.ts`).

- Delimiter is detected from the first data line (`,` then `;` then tab). RFC 4180 quotes (`"a,b"`, `""` escape) are
  supported. Blank lines and lines starting with `#` are skipped. A first row whose first cell is `address` is a header.
- `address`: base58 `T...` (regex here; the checksum and chain facts come from `checkRecipient`, which reports
  `invalid` as a high finding). Blocking error when the shape is wrong.
- `amount`: plain decimal **string** (`12`, `12.5`, `.5`); never a float. No exponent, no thousands separators, no
  sign. Converted with `toRawUnits(amount, decimals)` so tokens with 18 decimals are exact; more fractional digits than
  the token has, zero, or malformed = row error. TRX has 6 decimals.
- `token` (optional, empty = TRX): `trx`, a listed token's symbol (case-insensitive; ambiguous symbol = row error), a
  TRC20 contract address, a TRC10 id (digits) or a listed token id. Anything not in the token list for the current
  network is a row error (add it in the tokens dialog first), so a typo cannot pay the wrong asset.
- `note` (optional): memo, max 128 UTF-8 bytes; empty falls back to the batch-wide note.
- Limits: 500 rows, 256 KB of text. More is rejected with one global error (a payout of that size should be split; it
  also bounds fee estimation and the run time at ~3 s per tx).
- Dedupe: a row identical to an earlier one (address + token + amount + note) is flagged `duplicate of row N` and
  excluded by default (the user can include it). The same address with a different amount is only noted
  ("address appears N times"), because it is legitimate.
- Sending to the sender itself is a `self` finding from `assessRecipient` (medium), not a parse error.

## Validation, totals, fee estimate

- Per row findings: `checkRecipient(from, address, kind)` per unique (address, kind), concurrency 3 (rate-limit queue
  does the rest). `high` + `needsConfirm` findings (lookalike, TRX to a contract) need a per-row tick; `invalid`
  blocks the row. Findings never fail the batch silently.
- Totals per asset are summed in raw bigint units and compared with the loaded balance of the sender; TRX is also
  compared with "total TRX + estimated fees" (a batch that pays out everything has nothing left for fees).
- Fee estimate without one node call per row: rows are grouped into **shapes**: `(token, recipient activated?)`.
  One `estimateTx` per shape (a sample row), multiplied by the shape's row count. An unactivated address pays the
  activation fee only on its first row (`feeShapes` in `batch.ts`). The result is shown as an upper bound: staked /
  free bandwidth is consumed progressively, so later rows may be cheaper or dearer than the sample. Notes add the
  per-row memo fee because the sample uses the row's own note.

## Running

Sequential through `runTx` (no new signing path; every row gets the multisig pipeline, receipt polling and log line).
The batch is confirmed once at start with a batch review (counts, totals per asset, fee, finding counts); rows are
then sent with `review.preconfirmed` so the per-tx review / mainnet confirm is not repeated N times.

- Row status: `waiting`, `sending`, `sent` (txid), `pending` (signed, needs more signatures: kept in sign-tx),
  `failed` (message), `skipped` (excluded / blocked).
- Stop: a flag checked between rows; the row in flight finishes. Resume: continues with rows that are `waiting` (and
  rows the user re-queues). By default the run also halts on the first failure ("stop on error", on by default).
- A failed row is never retried automatically (a timeout after broadcast could double pay). "retry failed" is an
  explicit button and the UI tells the user to check the log / explorer first.
- The sender, network and options are captured at start; switching network stops the run.
- The tab stays mounted while hidden so switching tabs does not lose a running batch.

## Result CSV

`line,address,amount,token,note,status,txid,message`, built by `toResultCsv` (RFC 4180 quoting, cells starting with
`= + - @` get a leading apostrophe against spreadsheet formula injection). Downloaded through a Blob link in the
renderer; no file path IPC.

## Review screen (pre-sign)

`RunTx` gets an optional third argument `review?: TxReview`:
`{ action, from, to?, amount?, asset?, kind?, args?, opts?, preconfirmed? }`. When present and a review is required,
`runTx` opens the review modal and waits for confirm; otherwise behaviour is unchanged. One hook point in `runTx`, so
every form that passes a `review` gets it; forms covered in this step: send trx, send token (the batch uses
`preconfirmed`). Other forms keep the existing mainnet-only label confirm (still shown on mainnet) and can adopt the
`review` argument one by one.

Modal contents: network (mainnet banner), action, from (`#id`, address), to (with contact / own label), amount and
asset, permission id and who signs (explicit signers, or the automatic pick from the on-chain permission via
`pickSigners`, with weight / threshold and "will wait for more signatures"), note, estimated fee (`estimateTx`, same
builder as the real tx), and risk findings: recipient findings from `checkRecipient` plus amount rules
(`assessAmount` in `src/shared/review.ts`: above balance, 90% or more of the balance). Findings needing a confirm
render the same tick box as the form guard; the confirm button stays disabled until ticked. Fee / findings failing to
load show "unavailable" and never block (same principle as the form guard).

Setting "review before sign": localStorage `reviewBeforeSign`, default **on**, toggle in the header. On mainnet the
review is always shown and the toggle is disabled (shows "on, mainnet"). With the setting off on a testnet, `runTx`
goes straight through as before.
