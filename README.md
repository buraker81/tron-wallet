# Tron Wallet

A desktop wallet for **TRON** (Mainnet, Shasta and Nile) built for people who run many addresses and every kind of
transaction: sends and batch payouts, address groups with random distribution and one-click sweeps, Stake 2.0 and
resource lending, multisig and cold signing, Ledger, account permissions, history with fees and anomalies, and
spending policies, all behind an encrypted vault. Private keys never leave the app's main process.

Electron + React + TronWeb 6 · Windows, macOS, Linux installers · TronGrid or your own node.

![overview](docs/screenshots/overview-dark.png)

## Highlights

- **Keys**: encrypted vault (scrypt + AES-256-GCM), HD seeds (BIP39, `m/44'/195'/0'/0/i`), imported and random
  keys, watch-only addresses, **Ledger**, encrypted backup / restore, key migration (sweep / rotate).
- **Sending**: TRX, any TRC20 / TRC10 token, NFTs (TRC721), batch payouts from CSV, payment requests (`tron:`),
  recurring payments, invoices. A fee estimate on every form and a pre-sign review on mainnet.
- **Address groups**: create up to 200 HD addresses at once, spread random TRX / token amounts over them, sweep
  a group back to one address paying gas with TRX top-ups or **lent staked energy**, export members as CSV.
- **Stake 2.0**: stake / unstake / withdraw / cancel, delegate and reclaim resources (with lock), energy rental,
  voting with an optimizer and reward estimates.
- **Multisig**: account permissions with an operations editor and wizard, automatic signer selection, partially
  signed txs, a multisig inbox, offline signing by file or animated QR, TIP-191 message signing.
- **Records**: history with fees per tx (bandwidth / energy / other), filters, balance charts, CSV and accounting
  export, live mode and alerts, insights (anomalies, incoming fees, optimization advice), tx lookup.
- **Safety**: recipient checks (first time, lookalikes, blacklists, contracts), spending policies enforced before
  signing, native confirmations on mainnet, approvals center (revoke allowances), security checkup.

## Screenshots

| | |
|---|---|
| ![send and review](docs/screenshots/review.png) pre-sign review | ![history](docs/screenshots/history.png) history |
| ![distribute](docs/screenshots/groups-distribute.png) groups: distribute | ![sweep](docs/screenshots/groups-sweep.png) groups: sweep with lent energy |
| ![members](docs/screenshots/groups-members.png) groups: members and csv export | ![insights](docs/screenshots/insights.png) insights |
| ![vote](docs/screenshots/vote.png) vote optimizer | ![permissions](docs/screenshots/permissions.png) permissions |
| ![checkup](docs/screenshots/checkup.png) security checkup | ![light theme](docs/screenshots/overview-light.png) light theme |

Screenshots use the built-in mock data (`npm run screenshots` regenerates them).

## Contents

- [Quick start](#quick-start)
- [Install / build installers](#install--build-installers)
- [Keys and accounts](#keys-and-accounts)
- [Sending](#sending)
- [Address groups](#address-groups)
- [Staking, resources and voting](#staking-resources-and-voting)
- [Signing, multisig and permissions](#signing-multisig-and-permissions)
- [Records and monitoring](#records-and-monitoring)
- [Contracts and chain](#contracts-and-chain)
- [Security](#security)
- [App, nodes and configuration](#app-nodes-and-configuration)
- [Development](#development)

## Quick start

```bash
npm install
cp keys.example.json keys.json   # then fill in your keys
npm run dev
```

`keys.json` (git-ignored) is an array of `{ "id": number, "address": "T...", "privateKey": "hex" }`.
Private keys are only read in the Electron main process and never sent to the UI.

Get Shasta test TRX from the faucet: https://shasta.tronex.io

## Install / build installers

Installers are built with electron-builder (`electron-builder.yml`) into `dist/` (git-ignored):

```bash
npm run dist        # current platform
npm run dist:mac    # dmg, arm64 + x64
npm run dist:win    # nsis setup, x64
npm run dist:linux  # AppImage, x64
```

Each script runs `npm run build` (typecheck + bundle) first. Only `out/**` and the production dependency
(`tronweb` and its deps) are packaged; React and the font are bundled into the renderer at build time.

The builds are **not code-signed or notarized**:

- macOS: the app is only ad-hoc signed. On first launch right-click the app → **Open** → Open (or
  System Settings → Privacy & Security → Open Anyway). If macOS says the app "is damaged", remove the quarantine
  flag: `xattr -dr com.apple.quarantine /Applications/tron-wallet.app`.
- Windows: SmartScreen warns about an unknown publisher → **More info** → **Run anyway**.

The installed app keeps its files (`keys.json`, `vault.json`, `nodes.json`, `tokens.json`, `contacts.json`, `cache.sqlite`) in the per-user data
folder instead of the project root; menu **File → Open data folder** opens it:

| OS | Data folder |
|---|---|
| macOS | `~/Library/Application Support/tron-wallet` |
| Windows | `%APPDATA%\tron-wallet` |
| Linux | `~/.config/tron-wallet` |

The env vars below (`KEYS_FILE`, ...) still override these paths. Note that `npm run dev` uses the same folder for
Electron's own data, but reads the wallet files from the project root.

## Keys and accounts

### Vault & address generation

Besides `keys.json` you can keep keys in an encrypted **vault** (`vault.json` next to `keys.json`, git-ignored).
Both sources show up in the address list (tagged `file`, `hd`, `random`, `imported`, `watch`), and `getKey(id)`
looks in `keys.json` first, then in the vault.

- Create / unlock / lock from the top of the sidebar. Auto-locks after 90 minutes of inactivity by default
  (vault → settings: 5 to 240 min; the choice is stored inside the encrypted vault).
- Encryption: scrypt (N=2^17, r=8, p=1) + AES-256-GCM. While unlocked only the derived key is kept in memory
  (main process). Private keys never reach the UI unless you use *show private key* (asks for the password again).
- **HD seeds**: generate a 12/24-word BIP39 seed or import one (optional BIP39 passphrase), then *derive next*
  addresses at `m/44'/195'/0'/0/i` (the standard TRON path used by TronLink / Ledger). *derive index* derives one
  specific index (0 to 2^31-1), e.g. to bring back a removed key; the seed table lists missing indexes (below the next
  index, no key in the vault) and clicking one fills it in. An index already in the vault is rejected.
- **Single keys**: random key, import a private key, or add a watch-only address.
- **Settings**: import all `keys.json` entries into the vault, change password.
- New addresses are not on chain until they receive TRX: select one and use *fund* to send 1 TRX from a funded key.

### Ledger

Vault → **ledger**: connect a Ledger with the TRON app open, list addresses (`44'/195'/0'/0/i`), add one (the
device shows it). Ledger keys store only address + path; they sign like any key (automatic signer pick, multisig),
on the device: a bar asks you to confirm there. The signature is checked against the address (wrong device / seed is
rejected). Memos need "allow data", contract calls "allow contract data" in the TRON app, otherwise hash signing is
used when enabled. Offline (cold) signing and message signing (TIP-191) also work with a Ledger key; a device
signature is verified against the address before it is returned. Linux needs the
Ledger udev rules. Ledger keys are skipped in backups (nothing secret to back up).

### Account list

The sidebar scales to hundreds of addresses: search (address, label, group; `/` focuses it), sort (default, balance,
label), collapsible groups with counts and the TRX total of signable keys (watch-only never counted), hide zero
balances, full keyboard navigation (arrows, Home / End, Enter). Long lists are virtualised. Groups of vault keys are
stored encrypted in the vault, others in `groups.json`.

### Backup and restore

Vault → *backup*: export chosen seeds (with passphrases), keys, watch-only entries, labels and optionally contacts
into a file encrypted with a separate backup password (at least 12 characters, different from the vault password;
scrypt + AES-256-GCM, header authenticated). Restore: pick the file, preview what is new / already there, then
import with the vault password; every key is checked against its address and HD keys are re-derived, one
mismatch rejects the whole file.

### Backup sections

The encrypted backup can also carry recurring templates, invoices, NFT collections, the token list, custom nodes and
spending policies, each with its own tick on export and restore (counts shown; existing entries are skipped, never
overwritten). Node API keys are left out unless "include node api keys" is ticked, and restored only with a second
tick; a key written into a node url travels with the url. A restored policy that loosens an existing one waits for
that account's cool-down; tightening applies at once. Old backups restore as before.

### Key migration

The `migrate` tab moves an account to new keys in one of two ways:

- **Sweep** to another address: an ordered plan (claim rewards → withdraw expired unstakes → undelegate unlocked
  delegations → every token with a balance → TRX last, minus the fees of the remaining steps and an optional reserve).
  Locked delegations and the 14-day unstake wait are shown as blocked steps. "build plan" estimates every step first;
  steps then run one by one (or "run all remaining") through the normal signing pipeline.
- **Rotate** keeping the address: owner + active permissions are set to new key(s) (100 TRX). Warns when the old key
  would remain in any permission or when no key in the app could sign for the new owner.

## Sending

### Fee estimate, receipts and history

- **Estimate**: every form shows the expected cost of the exact tx it would send (same builder, including note,
  signers and permission id), refreshed as you type:
  - bandwidth: tx bytes and whether staked bandwidth, the free daily allowance, or burned TRX pays for it
  - energy (TRC20): `estimateEnergy` (falls back to a constant call), available energy, TRX burned for the rest;
    warns if it would exceed the 100 TRX fee limit
  - fixed fees: new account activation (TRX to an inactive address), memo, multi-signature, permission update
  - fee parameters are read from the chain (`getChainParameters`)
- **Receipts**: after a broadcast the log polls `getTransactionInfo` and shows the real result, fee, energy and
  bandwidth once the tx is in a block (or the failure reason, e.g. `out_of_energy`).
- **History** tab (selected address):
  - history is **cached locally in SQLite** (`cache.sqlite` next to `keys.json`, git-ignored; Electron's built-in
    `node:sqlite`, no native module). Opening the tab shows the cache instantly, then syncs in the background:
    new confirmed txs since the last sync, plus loading older ones (5,000 per feed per run, 20,000 for the USDT feed;
    *load older* continues, so the full history builds up over time). Confirmed txs never change, so each is downloaded
    once. Raw API rows are stored and turned into items when read, so fee / type rules can change without re-downloading.
    Past daily balances are cached too (today is refreshed). *clear cache* deletes one address's cache. Set
    `CACHE_FILE` to use another path.
  - the main process keeps each open account's processed history in memory once (a few accounts, LRU), adds newly
    synced rows incrementally, and answers queries (range, filters, totals, chart data, one page of rows); the table is
    paginated (100 rows per page), so the UI never holds the whole history
  - the transaction feed is merged with the TRC20 feed (your own TRC20 sends become one row with the token amount
    and the fees)
  - range `30d · 90d · 1y · all` for everything below
  - **balance chart**: daily TRX balance from the Tronscan API (`account/analysis`, end of day UTC), or one series per
    listed token, rebuilt from today's balance using its cached transfers: USDT from a separate, contract-filtered
    feed (so other tokens can't crowd it out), other TRC20 tokens from the generic TRC20 feed, TRC10 tokens from the
    transaction feed. Until the feed is cached back to the range start, the chart starts at the oldest cached day and
    says so. Shows start → end and the change
  - **fees burned** by txs this address sent, by cause:
    - resource shortage: bandwidth / energy burned because staked + free resources did not cover the tx
    - fixed fees: account creation (TRX to a new address: 1 TRX system fee + its 0.1 TRX bandwidth fee, with the
      number of accounts created), memo, multi-signature, permission update, other
    TronGrid only reports total / bandwidth / energy fee per tx; the rest is attributed from the tx (note, signature
    count, contract type, new-account transfer) using the network's current fee parameters
  - **totals**: energy and bandwidth used, failed txs, TRX and USDT in / out / net; with a token filter, also in /
    out / net of the selected token (or of each unlisted token)
  - **deposits · fees burned by senders**: what the senders of incoming txs paid to send them (their cost, not
    yours): total, deposits with a known fee, average per deposit, the largest one (opens it in tx lookup), deposits
    sent without burning anything (the sender used staked or free resources), split by cause, a table **per asset**
    (TRX, each token, other incoming txs: deposits, amount received, fees, average) and **per sender** (top 15 plus
    the rest; a click lists that sender's deposits). Token deposits count once their receipt is read; a sync reads
    300, *load all* keeps going until every pending one is read (~3 per second on keyless mainnet)
  - **fees per day** (per week for ranges over 120 days) bar chart: fees paid by this address, or fees burned by the
    senders of its deposits
  - **filters**: one chip per tx type with counts (trx transfer, account create, trc20 transfer, contract call,
    stake, unstake, cancel unstakes, withdraw unstaked, delegate, undelegate, vote, claim rewards, permission update,
    …), direction, result, token (all / one listed token / other tokens = transfers of tokens not in the list),
    search (txid, address, note, your key labels);
    totals and the fee chart follow the filters
  - tokens using the USDT symbol from another contract are flagged and left out of USDT figures
  - if the active node is not TronGrid, the built-in TronGrid host of the network is used
- **Voting rewards**: the vote tab shows unclaimed rewards and a *claim* button (WithdrawBalance, once per 24 h).

### Tokens

The network's USDT is built in. Use the **tokens** button in the header (or *manage tokens* in the send-token tab)
to add others on the current network:
- **TRC20**: paste the contract address. The app checks it is a contract and reads `decimals()`, `symbol()` and
  `name()` with constant calls; addresses that aren't contracts or don't answer `decimals()` are rejected.
- **TRC10**: enter the numeric token id (e.g. `1000001`); name, abbreviation and precision come from the chain.

Tokens are saved in `tokens.json` next to `keys.json` (git-ignored; only user-added tokens are stored, USDT always
comes from `networks.ts`). Listed tokens show up in:
- **balances**: one row per token in the account panel; the sidebar shows TRX plus up to two non-zero tokens.
  TRC10 balances come with the account (no extra request); each TRC20 is one `balanceOf` call, paced by the node queue
  like everything else, so on keyless mainnet a long token list makes loading slower.
- **send-token tab**: token picker, *max* button, warnings for too many decimals / above balance. TRC20 sends
  `transfer(address,uint256)` (fee limit 100 TRX), TRC10 sends a `TransferAssetContract`. Amounts are converted
  with the token's decimals as strings (no float rounding). The fee estimate uses the selected contract and amount
  (`estimateEnergy`); a transfer that would revert (amount above balance, blocked) shows a warning.
- **live mode / sign-tx**: amounts of listed TRC20 / TRC10 transfers are decoded with the right symbol and decimals.
- **history**: TRC20 rows use TronGrid's `token_info` (falls back to the listed token); TRC10 rows of listed tokens
  show the symbol and decimals. Each listed token gets a balance series and a history filter; the USDT chart and
  totals count only the official USDT contract.

### Contacts, recipient checks, QR, command palette

- `contacts.json` (git-ignored) holds labelled addresses; contacts appear in address pickers and history.
- Every send form checks the recipient: lookalike of a contact / own key / past recipient (high: needs a confirm
  tick), contract address, not activated (1.1 TRX activation), self, first-time recipient.
- "receive (qr)" shows the address as a QR code (generated locally). Cmd/Ctrl+K opens the command palette.

### Contacts import / export

Contacts → import / export csv / export json. CSV columns `address,name,note,tags` (tags separated by `;`). Import
shows a preview first: new, changed, identical, invalid and lookalike-of-an-existing-address rows; new and changed
are ticked, lookalikes never by default; nothing is deleted or silently overwritten. Contacts have notes and tags
(filter chips). Labels everywhere follow one order: own key > contact > watch-only > token / contract > Tronscan tag.

### Recipient intelligence

Token sends check the recipient against the token's on-chain blacklist (`isBlackListed`, e.g. mainnet USDT); a
blacklisted recipient needs a confirm tick. Optional (off by default, mainnet only, sends the address to Tronscan):
public labels and scam tags from Tronscan next to the recipient (red / scam tags = high risk), and verified name
of contract recipients.

### Batch payouts and review

- The `batch` tab sends many payouts from a CSV `address,amount[,token][,note]` (paste or load a file): every row is
  validated and checked like a single send, totals per asset are compared with the balance, fees are estimated per
  shape, rows run sequentially (stop / resume / retry failed) and the results export as CSV (txid per row).
- Before signing, a review modal shows the decoded tx (action, from, to, amount, permission, signers, note, fee,
  risk findings) and needs a confirm. Always on for mainnet; a header toggle turns it off for testnets.

### Payment requests

The receive modal can add an amount, token and memo: it shows a `tron:<address>?amount=&token=&memo=&network=`
link and QR (this app's format, modelled on BIP-21; no TRON standard exists; *plain address* QR for other wallets).
Pasting such a link into a send form's address field (or *paste request* / *scan request*) fills the form; an
unlisted token is only added after *add token*. Nothing is sent until you press send.

### Recurring payments

Send → **recurring**: templates (payer, recipient, token, amount, memo; weekly, monthly on day N clipped to the month
end, or every N days, in local time). Due and overdue ones show in the due list. "prepare" fills the send form (or the
batch tab when several are due for one payer); you review and sign as usual, the app never signs by itself. A
period counts as paid when a matching successful tx sent by this app is in the history cache, else "mark paid" /
"skip this period". Stored in `recurring.json` (not in the encrypted backup).

### Invoices

Records → **invoices**: a payment request per receiving address (amount, token, optional reference, expiry) with QR
and `tron:` link. Incoming payments are matched from the history cache and live mode: an exact amount in the window
(or, with a reference, payments carrying it, summed) settles it as paid / underpaid / overpaid; anything ambiguous is
only offered as a candidate to attach by hand. CSV export. Stored in `invoices.json`.

### NFTs (TRC721)

Send → **nfts**: add a collection by contract address; ids come from the contract (Enumerable), the optional
Tronscan indexer (settings → privacy, off by default) or ids you type, each checked with `ownerOf`. Metadata loads
only on click (the metadata host sees your IP); images only when "load nft images" is on. Sending uses
`safeTransferFrom` with the usual review, recipient checks and fee estimate. Local / private hosts are refused,
also when a public name resolves to one.

## Address groups

The `groups` tab (send group) works with many addresses at once (ADR 0049):

- **new group**: derive up to 200 HD addresses in one step from an existing seed or a new one, named
  `<prefix> 01`, `<prefix> 02`, … The group shows as one collapsed row in the address list, so the sidebar stays short.
- **members**: balances per member (trx + tokens), rename one inline, rename all / selected with a new prefix, move
  members to another group.
  **export csv…** picks the columns (name, address, group, id, type, seed, index, path, activated, trx, each token,
  energy / bandwidth left) and the rows (this group, selected, filtered, all groups); the column choice is remembered.
  Private keys and seed phrases are never exported.
- **distribute**: from one address, send random amounts to the group, e.g. 3-5 USDT to some, 10-20 TRX to others:
  counts for token only / trx only / both, min / max / decimals per asset, skip members that already hold funds,
  "shuffle again" for a new draw. TRX goes first (it activates the address; a token transfer does not). The plan
  shows the fee estimate per transfer shape and what stays on the funding address.
- **sweep**: move everything in the group to one address. Gas for the members' token transfers comes from a payer
  outside the group, in one of two ways:
  - **top up trx**: members short of TRX get fee estimate × 1.15 + 0.5 TRX first; what the fee doesn't burn comes
    back with the member's TRX at the end.
  - **lend energy** (Stake 2.0, ADR 0050): the payer activates members that don't exist yet (1 TRX fee each,
    activation can't be delegated), delegates its staked energy (and bandwidth when a member's free bandwidth is
    not enough), the member sends, and the payer reclaims right after. Nothing is burned for energy. The energy a
    member used stays on the payer's stake for 24 h, so a stake covers that many members per day; the plan shows
    how many and tops up the rest. Delegations still out to the group (a stopped run) can be reclaimed in one
    click.
- Runs are sequential, stop on the first failure, and can resume / retry failed rows; results export as CSV.
  Spending policies run on every transfer. On mainnet the whole run is approved in **one** native dialog (sender,
  recipients by group, totals, at most per transfer); the app then signs only transfers that match an approved
  item exactly (same sender, recipient, asset, amount at most the approved one, once each, 30 min, cleared on lock
  or network change). Anything else still asks one by one.
- Also reachable from an address ("distribute to group…") and the command palette.

## Staking, resources and voting

### Delegation

The `delegate` tab lends energy or bandwidth from staked TRX to another address (Stake 2.0 `DelegateResource`).
It shows how much you can delegate right now, lets you lock a delegation for a number of days (capped by the chain's
`getMaxDelegateLockPeriod`, 3 s blocks), and lists delegations out (with *reclaim*, full or partial, disabled while
locked) and received.

### Energy rental

Stake → **rent**: compares covering your energy (default: your real use of the last 30 days) by burning TRX, renting
from JustLend DAO, or staking (4 % yearly yield on locked TRX is an assumption, labelled). On mainnet you can rent
energy for yourself or another address through JustLend's energy rental contract
(`TU2MJ5Veik1LRAgjeSzEdvmDYx7mefJZvd`, pinned, verified on Tronscan and in JustLend's developer docs), see your orders
and return them. Rent accrues per second until returned; you prepay a deposit and get the rest back. The 20 TRX
minimum fee is counted as spent. Testnets have no rental contract: comparison only. Rent goes through review and
spending policies like any other tx. Not broadcast-tested yet.

### Vote optimizer

The **vote** tab shows an estimated APR per SR (block reward share when in the top 27, vote reward share in the
top 127, minus the SR's brokerage; read from chain parameters, not a guarantee). The optimizer suggests a split of
your tron power (max SRs, max share per SR, keep current votes) and compares TRX/day with the current split;
*apply to form* fills the vote form (a vote replaces all votes). Insights suggests it when the gain is notable.

## Signing, multisig and permissions

### Notes, signing and multisig

Every transaction form has:

- **note**: a memo stored on chain in `raw_data.data` (UTF-8). The network charges a memo fee (shown next to the field,
  `getMemoFee`, 1 TRX on Shasta/mainnet at the time of writing).
- **signing** (collapsed by default):
  - *permission id*: `0` owner, `2+` active permissions.
  - *signers*: which keys sign (`keys.json` or vault). **Empty = automatic**: the app reads the account's permission
    on chain and uses the keys it holds that belong to it (own key first, then heavier keys) until the threshold is
    reached. So if you moved an account's owner to another key you hold, just send as usual: the signing line shows
    e.g. `auto: #2 TUjAye… (owner 1/1)`. If you hold only some of a multisig's keys, it signs with those and keeps the
    tx pending. The account itself can be watch-only.
  - *valid for*: tx lifetime in minutes (default ~1 min, max 24 h). Raise it when other people still need to sign.

Every signer is checked against the tx's permission before signing. If the signatures reach the permission threshold
the tx is broadcast; otherwise it is kept as **pending** (log: `pending 1/2 · open in sign-tx`).

The **sign-tx** tab works with plain TRON transaction JSON (so it interoperates with TronWeb / wallet-cli):
paste one or open a pending one, see the decoded contract (TRC20 transfers included), note, permission, expiry and
which keys signed, add signatures with the keys you have, copy the JSON for other signers, and broadcast when ready.
Pasted transactions are verified with `txCheck` (the readable `raw_data` must match the signed `raw_data_hex` and txID).

### Multisig inbox

Partially signed txs (a send below the threshold, an imported tx saved with *save to inbox*) are kept in the
**sign-tx** inbox: progress (`1 / 2 weight`), expiry, which wallet keys can still sign; *sign*, *broadcast* when
ready, *export* (file / animated QR, as in cold signing), *remove*. The badge on the tools group counts them.

### Cold signing (offline)

*offline mode* (header) blocks every network call in the main process; use it on an air-gapped machine.
1. Online: sign-tx → *build unsigned tx* (send TRX / token, expiry up to 24 h, from any key incl. watch-only) →
   save as a file or show an animated QR (`tw1:<i>/<n>:<crc32>:<data>` frames).
2. Offline: open the file or scan the QR with the camera → local review (type, owner, params, memo, expiry,
   existing signers) → sign with chosen keys → export the signed tx the same ways.
3. Online: import the signed tx → the usual sign-tx inspect / broadcast (signer weight checked there).

### Permissions: operations bitmask

Active permissions have an `operations` field: a 32-byte hex mask of allowed contract types. In the Permissions tab you
build it with checkboxes (grouped, with presets like *Transfers only* or *Stake & vote*). You can also paste raw hex,
and the checkboxes update. Bit `N % 8` of byte `N / 8` enables contract type id `N`.

### Messages and account extras

Tools → **messages**: sign a message with a wallet key (TIP-191, `signMessageV2`, works offline) and get
`{address, message, signature, standard}` JSON; verify a pasted signature (match / mismatch / invalid, recovered
address labelled own or watch-only). Also: set the account name (once per account on TRON, needs a confirm tick)
and activate a new address explicitly (`createAccount`).

## Records and monitoring

### Live mode

The **live** button in the header follows new blocks (~every 3 s; the dot pulses on each block and the block number
is shown). Each tick fetches the latest block, which contains all its txs, and scans it locally for your addresses
(keys.json + unlocked vault), so watching many addresses costs one request per block. Missed blocks are fetched in
one range call; long gaps (sleep, offline) trigger a full refresh.

When one of your addresses appears in a block:
- the log gets a `live` line (`#2 ← received +12.5 trx from …`; amounts of listed TRC20 / TRC10 tokens decoded from
  the tx, block, tx link)
- that address's balance is refreshed and its row flashes
- the history cache syncs ~75 s later, once the tx is confirmed

Detected: TRX / TRC10 transfers, TRC20 `transfer` / `transferFrom`, stake, delegate, vote, permission… (owner,
receiver and vote addresses). Not detected: transfers made inside other contracts, so balances are also refreshed
every 2 minutes while live. Works on public TronGrid without a key (one small request per block). The setting is kept.

### Live alerts and portfolio

- With live mode on, each new tx touching a watched address is checked: poisoning, zero-value transfers, dust, large
  outflows, sweeper pattern and txs sent from your address that this app did not broadcast. Alerts go to the log and
  the alert list, no desktop notifications (per-rule toggles under settings → alerts).
- Mainnet balances show USD values from Tronscan's public price list (cached 5 min); missing prices are never guessed.
  Testnets show no market value.

### Insights

The `insights` tab works on the cached history (sync it in `history` first) and the account state:

- **Optimization**: suggestions with an estimated saving per 30 days: stake for energy / bandwidth instead of burning
  TRX (amount computed from the chain's current energy / bandwidth per staked TRX), claim rewards, withdraw expired
  unstakes, unused votes, idle staked energy, activation-heavy sends, memo / multisig fees, failed txs, low TRX
  runway, reclaimable delegations.
- **Incoming fees**: what the senders of incoming txs burned (bandwidth / energy / activation). Incoming TRC20
  transfers need their receipt; they are read in the background after each sync (budgeted, stored in
  `cache.sqlite`). The history fee column shows the sender's fee in italics; the history tab breaks them down per
  sender, per asset and per day.
- **Anomalies**: address poisoning (lookalike of an address you own or paid, same first 3 / last 4 characters),
  zero-value token transfers by third parties, fake tokens (listed symbol, other contract), dust, large outflows
  (vs your median), sweeper pattern (funds leave right after arriving), bursts, odd hours, high fees, failed txs
  that burned fees, permission changes, token approvals (unlimited = high). Thresholds are editable under
  "detection parameters" (stored locally). History rows show the flags too.

### Accounting export

History → **accounting export** (mainnet): two CSV files per account and year (UTC): every transfer with its USD value
at the daily close (00:00 UTC) and the fees this account paid, plus a per-token summary with FIFO cost basis and
realized gain. Prices: Binance daily klines for TRX, CoinGecko public API for TRC20 (last 365 days only), USDT = 1;
only token + dates are requested, never an address; cached in `cache.sqlite`. Missing prices stay empty and are
counted. Staking rewards and unstakes have no amount in the tx data, so they create no lots. Not tax advice.

### Tx lookup

Tools → **lookup**: paste a txid or a Tronscan link (also from the command palette, or "decode" on a history row) to
see type, result / revert reason, parties with labels, amounts (TRX, TRC10, TRC20, NFT, approvals), the decoded
call (contract ABI, else a table of common methods, labelled as such), events, internal transfers, fee split and
the anomaly rules that apply to a single tx (poisoning, dust, zero-value, fake token, approvals...). Read-only.

### Reminders

The header shows *due N* when something needs you: an unstake ready to withdraw, rewards claimable (24 h since the
last claim), a delegation lock ending within 24 h, an inbox tx expiring within 1 h. Insights lists them; *open*
jumps to the form (highlighted). No desktop notifications. Nothing is signed.

### Diagnostics

Settings → **diagnostics**: main-process event-loop lag (max / p95 over the last minute), memory, the slowest IPC
channels, provider request counts and the history index size per loaded account, refreshed while open. **copy
report** puts a plain-text summary on the clipboard to paste into a bug report: channel and endpoint names and numbers
only (no addresses, txids, amounts, labels or keys; custom node hosts appear as `custom-host`).

## Contracts and chain

### Contract calls

The **contract** tab calls any smart contract function, for experiments:
- **contract** address (or pick a listed TRC20 token), **function signature** like `transfer(address,uint256)`
  (spaces and `uint` / `int` aliases are normalized), and one value row per parameter type. Supported types:
  `address`, `bool`, `string`, `bytes`, `bytes1`..`bytes32`, `uint8`..`uint256`, `int8`..`int256`, and one array
  level (`address[]`, `uint256[3]`, ...: comma-separated or a JSON array; `string[]` needs JSON). Integers can be
  decimal or `0x` hex and are kept as strings (range-checked, no float). *examples* fills common token calls.
- **read**: constant call (`triggerconstantcontract`) as the selected address, nothing is signed. Shows energy used,
  the result decoded with the optional **output types** (e.g. `uint256,string`; addresses as base58), else raw hex.
  A revert shows the `Error(string)` reason.
- **send**: a `TriggerSmartContract` through the normal signing pipeline (note, permission id, signers, multisig
  pending flow), with **call value** (TRX sent to a payable function) and **fee limit** (TRX, default 100). The fee
  estimate runs `estimateEnergy` on the exact call; a call that would revert is shown as a warning with its reason.
- sign-tx / live describe other contract calls by selector (common token functions are named) plus the raw
  32-byte argument words.
- **abi**: *load abi* reads the contract's ABI from chain (cached; *reload* refreshes) or *paste abi json*. A method
  picker groups read (view / pure) and write functions (payable marked); each parameter shows its name and type.
  Tuples and nested / fixed arrays are typed as JSON (tuples also as `{name: value}` objects); read results show
  named fields. When the ABI looks like a proxy, *load abi of implementation* uses the implementation's ABI while
  calls still go to the proxy.

### Approvals

The **approvals** tab lists TRC20 allowances this address has granted (found from its approve history, then read
on chain with `allowance(owner, spender)`), with risk labels: unlimited, spender is not a contract, unknown
spender, stale (> 90 days), unlisted token. *revoke* sends `approve(spender, 0)` through the review; *revoke all
risky* goes through high-risk rows one at a time (medium optional). Pairs not in the history can be checked by hand.

### Governance

Tools → **governance** (read-only): chain parameters with readable values (trx, durations, on/off), `*` on the ones
the fee estimates use, and which approved proposal last changed each; network proposals with formatted parameter
changes, approvals, status (open / approved / expired / rejected) and time left. Nothing is signed.

## Security

### Security model

Sandboxed renderer, navigation and permission requests denied (camera only for QR scanning), external links only
to known explorers. On **mainnet** every send, approve, contract call and permission update shows a native
confirmation built from the tx in the main process before signing. Vault v2 binds its header to the cipher (v1
files upgrade on save), failed password checks back off; local JSON files are written 0600; API keys are redacted
from errors; CSV cells are guarded against formulas.

### Security checkup

Security → **checkup**: a 0-100 score over every account this wallet can sign for, with findings by severity and a
fix button: single-key owner on a funded account, broad active permissions, unlimited approvals (worse for
unverified spenders), blacklisted account or frequent counterparties, vault never / long not backed up, plaintext
keys in keys.json, seeds without passphrase, mainnet node without API key. Watch-only entries are listed, not
scored; on testnets every severity is one step lower.

### Spending policies

Security → **policies**, per account (stored in the encrypted vault, changes need the vault password): max per tx
and per rolling 24 h (per asset, never converted), allowlist-only (contacts and own keys), cool-down for new
contacts, typed confirm above an amount. Tightening applies at once; loosening waits the policy's cool-down
(default 24 h). Main checks every tx it signs or broadcasts (forms, batch rows, contract tab, sign-tx, offline
signing); confirm reasons raise a native dialog. A contact's age comes from the vault, not from contacts.json. Not
covered: stake / vote / delegate, contract calls other than transfers or calls with TRX attached, txs signed in
other tools. A local safety net, not protection against someone who has the vault password.

## App, nodes and configuration

### Getting started and keyboard

With no keys yet a "get started" checklist shows (vault, key, network, optional TronGrid key for mainnet); dismiss
it and re-open it from settings → onboarding. Every tab says what to do next when it has nothing to show. Keyboard:
arrow keys move through tab groups and tabs, Up/Down through addresses, Escape closes (cancels) the top dialog,
dialogs keep focus inside. Errors of a failed action show at the top of the tab, not only in the log. In offline mode
only sign-tx and messages are available.

### UI

Monospace (IBM Plex Mono), flat, light and dark themes (toggle in the header; defaults to the OS setting).

Preview the UI in a normal browser with fake data: run `npm run dev` and open `http://localhost:5173`
(when the Electron preload is missing, a dev-only mock API is used).

### Navigation

Tabs are grouped: send · stake · tools · records · security; Cmd/Ctrl+1..5 switch groups (last tab per group),
Cmd/Ctrl+K opens the command palette.

### Settings

The header *settings* button (or the palette) opens one place for: review screen, live alert rules and quiet mode,
privacy (Tronscan public labels, USD prices), anomaly thresholds, theme, offline mode. With public labels on
(mainnet), history shows Tronscan tags of counterparties; incoming USDT from blacklisted senders is flagged.

### Instant startup

The last known balances, SR list and prices (public data only, `state-cache.json`) are shown at once on startup
and account switch, marked "saved N min ago" / "updating…" until fresh values arrive. The selected account and
user actions go first in the request queue; other accounts, history backfill and prices follow. Sending, estimates,
policies and signing always read fresh data.

### Nodes

Use the node dropdown in the header to pick the active node per network, and the **Nodes** button to manage them:
add your own (e.g. a local java-tron at `http://127.0.0.1:8090`), edit, delete, test (latest block + latency), and
see/edit API keys. TronGrid nodes for each network are built in.

Nodes are stored in `nodes.json` next to `keys.json` (git-ignored because it holds API keys).

**Network check**: a node's block 0 (genesis, one `getblockbynum` request, cached per URL) is compared with the
known genesis block of the network it was added under (Shasta, Nile, Mainnet ids are hard-coded in
`src/main/networks.ts`). Saving a node that is actually another known network (e.g. a Nile URL added as Shasta) is
rejected with a message naming the real network; an unreachable node or an unknown chain (private net) is saved with
a warning. *Test* shows the result in the status column, and when the active node of the current network is on the
wrong chain (checked at startup and after switching), a red bar under the title says so.

**API keys** can be sent as a header (default `TRON-PRO-API-KEY`, TronGrid style; header name is configurable) or
in the URL (`API key in: url`): appended as `<full host>/<key>` (GetBlock, Chainstack, …) or placed wherever `{key}`
appears in the full host, e.g. `https://rpc.ankr.com/premium-http/tron/{key}`.

**Rate limits**: public TronGrid mainnet without a key allows ~3 requests/s and suspends the caller for 5 s when
exceeded. All requests go through a per-node queue: keyless TronGrid mainnet is paced to one request every 400 ms,
keyless TronGrid testnets 3 in parallel, everything else 8 in parallel. On HTTP 429/403/503 the node's queue
pauses for the time the server asks for and the request is retried (up to 4 times). The app shows a notice when
you are on keyless mainnet TronGrid; get a free key at trongrid.io and add it under *nodes* (or set
`TRONGRID_API_KEY`).

### Config (env vars)

| Var | Purpose |
|---|---|
| `KEYS_FILE` | Path to a keys file other than `./keys.json` |
| `VAULT_FILE` | Path to a vault file other than `vault.json` next to the keys file |
| `CACHE_FILE` | Path to the history cache other than `cache.sqlite` next to the keys file |
| `NODES_FILE` | Path to a nodes file other than `nodes.json` next to the keys file |
| `TOKENS_FILE` | Path to a token list other than `tokens.json` next to the keys file |
| `CONTACTS_FILE` | Path to an address book other than `contacts.json` next to the keys file |
| `OFFLINE_FILE` | Path to the offline-mode flag other than `offline.json` next to the keys file |
| `TRONGRID_API_KEY` | Fallback API key for the built-in TronGrid nodes (when none is saved in the app) |
| `SHASTA_USDT` | Shasta USDT contract (default `TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs`) |
| `NILE_USDT` | Nile USDT contract (default `TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf`) |

### Notes

- Mainnet: a red border + badge is shown, and every transaction asks for confirmation (a group run asks once for
  the whole run).
- A vote transaction replaces all previous votes. You need staked TRX (Tron Power) to vote.
- Permission updates cost 100 TRX. A wrong owner permission can lock the account forever.

## Development

```bash
npm run dev          # Electron app with hot reload
npm run build        # typecheck (node + web + tests) and bundle
npm test             # unit tests (vitest, no network)
npm run test:e2e     # Playwright on the mock renderer (light + dark)
npm run test:electron  # drive the real app through every tab, fail on any rejected IPC call
npm run check        # build + unit + e2e
npm run test:shasta  # read-only integration suite against Shasta (builds and estimates, never broadcasts)
npm run bench        # longest main-process block per IPC call on a 100k-row account
npm run screenshots  # regenerate docs/screenshots from the mock
```

`npm run dev` and opening `http://localhost:5173` in a browser runs the UI on mock data (no keys, no network).
CI runs build, unit, e2e, the Electron walk and the benchmarks on Windows and macOS; `package.yml` builds the
unsigned Windows installer on demand. Design decisions are in [`docs/decisions/`](docs/decisions/).

### Code map

- `src/main/key.ts`: `Key` interface, `getKey(id)`, `listKeys()`
- `src/main/tron.ts`: all TronWeb reads/writes
- `src/main/networks.ts`: Shasta / Nile / Mainnet defaults + USDT contracts
- `src/main/estimate.ts`: fee / bandwidth / energy estimate
- `src/main/history.ts`: TronGrid v1 history pages, item processing (types, fee causes), tx receipts
- `src/main/live.ts`: live mode (block follower and scanner)
- `src/main/historyCache.ts`: SQLite history cache and sync
- `src/main/multisig.ts`: signing pipeline (note, expiration, signer checks, weight, broadcast) and sign-tx tools
- `src/main/client.ts`: TronWeb client for the active node / network
- `src/main/vault.ts`: encrypted vault, HD derivation, key import/export
- `src/main/nodes.ts`: node list, selection, API keys, connection test
- `src/main/tokens.ts`: token list (built-in USDT + `tokens.json`), on-chain metadata, lookups by contract / id
- `src/main/contract.ts`: contract tab reads (constant call, output decoding, revert reasons)
- `src/shared/abi.ts`: signature / parameter parsing and validation for contract calls
- `src/shared/units.ts`: token amount ↔ raw units (bigint, no float rounding), TRC10 id decoding
- `src/shared/operations.ts`: operations bitmask encode/decode + contract type list
- `src/main/insights.ts`, `src/shared/advisor.ts`, `src/shared/anomaly.ts`: insights tab (suggestions, anomalies)
- `src/shared/fleet.ts`: address groups (labels, distribution / sweep plans, approval items); `src/main/txApproval.ts`: one-dialog approval sets
- `src/shared/migration.ts`: migrate plans; `src/shared/batch.ts`: batch CSV; `src/shared/sendSafety.ts`: recipient checks
- `src/main/contacts.ts`, `src/main/safety.ts`: address book, on-chain recipient facts
- `src/main/alerts.ts`, `src/shared/liveAlerts.ts`: live alerts; `src/main/prices.ts`, `src/shared/portfolio.ts`: USD values
- `docs/decisions/`: design decisions (ADRs)
- `src/renderer/src/`: React UI
