# 0029 Security checkup (W31)

Status: accepted (2026-12-09). Roadmap: ADR 0001 phase 10.

## Context

Security-relevant findings already exist in several places (permission health in the permissions tab and the advisor,
the approvals tab, recipient intelligence / USDT blacklist, vault and backup state). Nothing shows them together.
W31 adds one page, the `checkup` tab in the security group: a score, findings by severity, a fix button per finding.

## Decisions

### Sources, no new network endpoints

Pure rules live in `src/shared/checkup.ts` (facts in, findings + score out). `src/main/checkup.ts` gathers the facts with
existing functions only: `balances`, `getPermissions`, `approvals`, `blacklistStatus` / cached history counterparties,
`vault.status` / `listMnemonics`, `listKeys`, `nodes`. The permission rules are not duplicated: `permissionHealth`
findings are mapped 1:1 (ids prefixed `perm-`).

### Accounts in scope

- Scored accounts: `signableKeys()` (own keys, vault keys, Ledger). Duplicate addresses are checked once.
- Watch-only entries are **not trust** (CLAUDE.md): they are excluded from the score and from every per-account
  check, and listed separately ("watching, not scored"). Only a blacklist check on the address itself is skipped too:
  nothing is read for them, so they cost no requests.
- A locked vault means its keys are not listed: an info finding says so (fix: unlock), the rest still runs on the
  keys.json accounts.

### Checks

| id | scope | severity | rule | fix |
|---|---|---|---|---|
| `single-key-owner` | account | medium (high at 10x the threshold) | owner permission is one key (or one key reaches the threshold) and funds >= threshold (default 1000 TRX or 100 USDT) | permissions, permission wizard |
| `active-broad` | account | medium | an active permission with different keys than owner has >= 80 % of all operations (full control by a delegate key) | permissions |
| `perm-*` | account | as permissionHealth (info dropped) | existing permission health rules | permissions |
| `approvals-unverified` | account | high | unlimited allowance to a spender that is not a contract or has no label / is unknown | approvals |
| `approvals-unlimited` | account | medium | other unlimited allowances (known spender) | approvals |
| `owner-moved` | account | info | owner keys do not include the account address and none is held in this wallet | permissions |
| `blacklisted-self` | account | high | the account is on the USDT blacklist | none (explain) |
| `blacklisted-counterparty` | account | medium | up to 10 most frequent counterparties (cached history, both directions) are on the USDT blacklist | history |
| `backup-never` | wallet | medium (high when a vault-held account has funds) | vault exists and was never exported as a backup | vault (backup) |
| `backup-stale` | wallet | low | last export older than 90 days | vault (backup) |
| `seed-no-passphrase` | wallet | info | HD seeds without BIP39 passphrase (only known while unlocked) | vault |
| `plaintext-keys` | wallet | medium | keys.json holds plaintext private keys: move them into the vault | vault |
| `autolock-long` | wallet | low (medium above 4 h) | auto-lock longer than 120 min | none |
| `vault-locked` | wallet | info | vault exists but locked: its accounts were not checked | unlock |
| `mainnet-no-key` | wallet | info | mainnet node without an API key (slow, rate limited, perf not security) | nodes |
| `unread-*` | wallet | info | a read failed (no finding is invented from a failed read) | none |

Testnets: every severity moves one step down (high -> medium, medium -> low, low -> info) because funds are worthless;
the page says so. The checks still run so the flow can be tested.

### Score

Weights: high 20, medium 8, low 3, info 0. Per account penalty `P_i` = sum of its finding weights, capped at 60.
Account part `A = max(P_i) + 0.25 * sum(other P_i)`, capped at 70. Wallet part `W` = sum of wallet finding weights,
capped at 40. `score = clamp(round(100 - A - W), 0, 100)`. Account scores are `100 - P_i`. Bands: >= 90 good,
>= 70 fair, below that poor. The formula is shown on the page (a title tooltip) so the number is never a black box.

### Backup time

`backup.ts` records the time of each successful export in `backup-meta.json` next to `vault.json`
(`{ lastExportAt }`, no secret, plain text, git-ignored). Restores do not count. A missing file means never.

### Rate limiting (mainnet)

The run is sequential over accounts, and per account over its reads, all through the node queue (`tw()` /
`throttled`). Approvals keep their own 60 s cache; blacklist lookups use the 5 min cache; counterparties come from the
local history cache (no network). The whole report is cached 10 min per network + key set; the re-run button
bypasses the cache for the checkup layer only (approvals use their 60 s cache unless fresh). Nothing runs on its own:
the tab loads on open (cached result first) and on the re-run button. A run is single-flight.

### UI

Tab `checkup` in the security group. Header: score, band, last run time, re-run. Findings grouped by severity; each
has a fix button (`fix.tab`, optional `fix.form`) opening the right tab or modal (vault, nodes). Per-account scores
as a small list, watch-only list below, a note when partial.

## Not decided here

Auto-lock is a constant (90 min) today, so the check cannot fire until the setting exists; it is still written
against `status().autoLockMinutes`.
