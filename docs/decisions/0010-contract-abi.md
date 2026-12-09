# 0010 — Contract tab: ABI from chain, method picker, tuples / nested arrays (W10, 2026-12-09)

Status: accepted. Implements the "W10 decisions" of ADR 0001.

## Context

The contract tab takes a hand-typed signature (`transfer(address,uint256)`), flat parameters and optional output types.
That cannot express tuples (`swap((address,uint256)[],uint8)`), nested or multi-dimensional arrays, and the user has to
know the signature by heart. We want to load the contract's ABI, pick a method from a list and get named results.

## ABI source and caching

- **Chain first**: `getContract(address)` (`/wallet/getcontract`) returns `abi.entrys` for contracts deployed with
  their ABI. Entries use the TRON shape: `{type, name, inputs:[{name,type,components?}], outputs, stateMutability |
  constant, payable}`. TRON `type` values are `Function`, `Event`, `Constructor`, `Fallback`, `Receive`, `Error`
  (any case): they are lower-cased and normalized to the Ethereum JSON ABI shape (`stateMutability` from
  `stateMutability`, else `constant` → `view`, `payable` → `payable`, else `nonpayable`).
- **Fallback**: paste ABI JSON (a JSON array, or an object with `abi` / `entrys` / `abi.entrys`, which covers solc and
  TronBox artifacts). A pasted ABI is validated with the same normalizer and is never cached or sent anywhere.
- A contract without a published ABI (empty `abi`) is reported as "no ABI on chain: paste one, or use the manual form".
- **Cache**: in memory in the main process, key `network:address`, so switching networks never mixes ABIs. Entries
  live until the app closes (a contract's ABI cannot change; a proxy's own ABI stays the same when its target changes).
  The renderer has a "reload" that bypasses the cache. No disk cache: nothing sensitive, and one request per contract
  per session is cheap (goes through the rate-limit queue).

## Proxy detection (heuristic, shown as a hint, never automatic)

An ABI "looks like a proxy" when its callable functions (not events / errors) are all within the usual proxy surface
`{implementation, getImplementation, upgradeTo, upgradeToAndCall, admin, changeAdmin, proxiableUUID, proxyAdmin,
_implementation, masterCopy}` or there are none at all and a `fallback` exists. When it does, the main process tries a
constant call to `implementation()` (then `getImplementation()`); a returned non-zero address is offered as the
implementation. The UI shows a note ("this looks like a proxy: the ABI above is the proxy's own") and a button
"load abi of implementation <addr>" (also accepts an address typed by hand). The ABI of the implementation replaces the
method list, but calls still go to the **proxy address** the user entered. Storage-slot (EIP-1967) reads are not done:
TRON nodes have no portable `eth_getStorageAt`; the call-based hint plus manual address covers the common cases.

## Typing of tuple / array input

- Types in signatures use the canonical ABI notation: tuples as `(t1,t2)`, any number of array dimensions
  (`(address,uint256)[]`, `uint256[2][]`). `parseTypeList` splits at top-level commas only.
- Input per parameter is a text box. **Elementary types**: as today. **1-D arrays of elementary types** keep the
  comma-separated shortcut as well as JSON. **Everything with a tuple or 2+ dimensions: JSON only**, e.g.
  `[["T...", "1000"], ["T...", "5"]]`. A tuple is a JSON array in component order (the UI shows the component
  names in the hint, e.g. `(address to, uint256 amount)[]`); objects keyed by component name are accepted when the
  ABI names are known and are converted to arrays. Integers may be JSON numbers (only if safe) or strings.
- Validation is recursive and pure (`src/shared/abi.ts`): per leaf the existing rules (range, address, bytesN length),
  fixed arrays check their length, errors carry a path (`parameter 2[1].amount: ...`).

## Encoding path

`prepareCall` keeps producing TronWeb `{type, value}` parameters, with `type` being the canonical string
(`(address,uint256)[]`) and the signature the same canonical form with tuples in parentheses (that is what the node
hashes for the selector). TronWeb's `triggerSmartContract` encodes with ethers' `AbiCoder.encode(types, values)`, which
accepts parenthesized tuple types. TronWeb only converts addresses at the top level and in `address[...]`, so
`callArgs` (main) converts every address that sits inside a tuple to `0x` + 20 bytes hex before the call
(`mapAddresses`, a pure walker in shared). The same `callArgs` serves send, fee estimate and read, so all three share
one encoding. `funcABIV2` / `encodeParamsV2ByABI` is not used: it mutates its arguments and needs the full fragment.

## Decoded output with names

Reads decode with the ABI outputs (types + names + tuple components) via the same coder, and `formatDecoded`
(pure, shared) renders: integers as decimal strings, addresses as base58 (callback from main), bytes as hex, arrays as
JSON, tuples as JSON objects keyed by component name (`_<index>` when unnamed). `ContractCallInput.inputs` (optional, the picked
method's ABI inputs) travels with the call so the main process validates object-form tuples with the same names. `ContractReadResult.decoded` gets an
optional `name`. Without an ABI the manual `outputs` string still works (tuples allowed there too).

## Method picker

After "load abi": methods are grouped **read** (`view` / `pure`) and **write** (`nonpayable` / `payable`), sorted by
name; overloaded functions are listed by full signature. Picking one fills signature, mode (read / send), output
params and one input per parameter with a type hint and name; payable methods show the call value field, others hide it.
Write goes through the existing `contractCall` + review + `runTx` path (nothing new is signed outside the pipeline).
Events, errors, constructor, fallback and receive are listed read-only in a collapsed section (count only).

## Limits

- Tuples as JSON only; no ABI-file import beyond paste; no proxy slot reads; no `string` ↔ `bytes` auto conversion.
- `trcToken` is treated as `uint256` (as TronWeb does); `function` and fixed-point types are unsupported.
- Max nesting depth 8 and max 1000 array items per parameter (UI guard, protects the renderer).
- Revert reasons stay as in `callRevertReason`; custom `error` decoding is not done.

## Tests

- Unit (`test/abi.test.ts`): tuple / nested / fixed array parsing and errors, signature from ABI entries (incl. tuples),
  TRON entry normalization, proxy heuristic, address mapping, named output formatting.
- Integration (`test-int`, Shasta, read-only): load the Shasta USDT ABI with `contractAbi`, pick `balanceOf` and
  `decimals` from the entries and call them through `contractRead` using the picker's signature / outputs.
