# ADR 0033: IPC hardening (W35)

Status: accepted, implemented in `src/main/ipcSchema.ts`.

## Threat model

The renderer is untrusted. Any string the app renders (token names and symbols, memos, NFT metadata, contact names,
Tronscan tags, node error text) is attacker-influenced; an XSS there could call `window.api.*` with arguments of its
choosing. Main holds every key and signs, so the question is what an attacker with `window.api` can do:

- Signing and sending are gated twice in main already: the native confirm dialog on mainnet (`confirm.ts`) and the
  spending policies (ADR 0030), both evaluated in main from the built transaction, not from renderer claims.
- Secrets leave main only through `revealPrivateKey` / `revealMnemonic` / `backupExport`, each of which needs a
  password that the renderer must supply (it cannot read it from main).
- What was missing: a uniform check that arguments have the shape the handler assumes. Handlers were typed by
  TypeScript only, which does not exist at runtime. Wrong types reached TronWeb, `fs`, dialogs, JSON parsers, and
  log / error text; huge strings and deep objects could stall main; `__proto__` keys in objects that handlers spread
  or merge are a pollution vector.

Not in scope: a compromised main process, a malicious dependency, a user typing their password into a phishing page.

## Existing defences (audited, unchanged)

| Item | State |
| --- | --- |
| `sandbox` | `true` |
| `contextIsolation` | `true` |
| `nodeIntegration` | default `false`; now pinned explicitly, plus `nodeIntegrationInSubFrames`, `webviewTag` false, `webSecurity` true, `allowRunningInsecureContent` false |
| CSP (`index.html`, meta) | `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'`. No remote script, no `connect-src` beyond self (all network is in main), `data:` images only for the NFT image feature. `'unsafe-inline'` is styles only (React inline `style`), not scripts. |
| `setWindowOpenHandler` | always `deny`; opens `shell.openExternal` only when `externalUrlAllowed(url)` (https + a known explorer hostname) |
| `will-navigate` / `will-redirect` | blocked unless the target is the app origin (dev server) or `file://`; allowed explorer URLs go to the system browser |
| `shell.openExternal` | only the two call sites above, both behind `externalUrlAllowed`; no renderer-supplied URL reaches `shell.openPath` (only the data folder) |
| permissions | denied except the camera for the app page (`cameraPermission.ts`) |
| `dangerouslySetInnerHTML`, `innerHTML`, `eval`, `document.write`, `javascript:` in `src/renderer` | none found. Links are `<a href={explorer + txid} target="_blank" rel="noreferrer">` where `explorer` comes from main; the one `<img>` takes a `data:image/...` URL built by main (`nft.image`, type allow-list, 2 MiB cap) |
| paths coming from the renderer | none. Every file dialog (`saveTxFile`, `openTxFile`, `backupExport`, `backupPick`, `contactsExport`, `contactsImportPick`) is opened by main; the chosen path never goes back to the renderer except as display text, and `backupPreview` / `contactsImportApply` use the path remembered in main. `saveTxFile(name, …)` only gives a suggested file name, sanitized to `[A-Za-z0-9._-]` |

## Findings

1. **No runtime validation of IPC arguments (main finding).** Fixed: every channel has a schema, `handle()` validates
   before the handler runs, and a channel without a schema cannot be registered (dev: throws at startup; packaged:
   the channel answers "Request refused"). A unit test ties the preload list, the `handle()` calls and the schema table
   together so a new channel cannot skip this.
2. **No sender check.** `ipcMain.handle` accepted a call from any frame of any `webContents`. Fixed: the call is
   refused unless the sender frame is the window's main frame at the app origin (dev server origin, or `file://`
   packaged). Defence in depth: navigation is already blocked.
3. **`webPreferences` relied on defaults** for `nodeIntegration`, `webSecurity`, `webviewTag`. Pinned explicitly.
4. **Prototype-pollution keys.** `__proto__`, `constructor`, `prototype` keys are rejected at any depth, objects are
   rebuilt from the schema's known keys only (unknown keys reject), non-plain objects (Date, Map, class instances) and
   functions are rejected.
5. **Unbounded payloads.** Depth (12), node count (50 000) and total string size (8 M characters) are capped before
   schemas run; each string field has its own limit (tx files 2.5 M, everything else a few hundred characters).
6. **Open (not fixed here):** unlock / reveal password attempts are not rate limited in main; scrypt (N=2^17) costs
   about a second per guess, which bounds an XSS-driven brute force but does not stop it. A lockout after N failures
   is a follow-up (needs a decision on UX: delay vs. lock).
7. **Left as is, by design:** CSP stays a meta tag (a header needs a custom protocol in packaged mode); `'unsafe-inline'`
   for styles stays because of React inline styles.

## Inventory of channels by risk

Validation applies to all of them (types, lengths, formats). "Must also" lists what a schema enforces beyond that.

### Signs or moves value (user key id + recipient + amount)

`sendTrx`, `sendToken`, `sendNft`, `stake`, `unstake`, `delegate`, `undelegate`, `vote`, `claimRewards`,
`withdrawUnfrozen`, `cancelUnstakes`, `updatePermissions`, `contractCall`, `setAccountName`, `activateAccount`,
`signTx`, `broadcastTx`, `signMessage`.

Must: key id a non-negative integer; recipients short strings (the builders reject bad addresses, the review shows
them); TRX amounts finite, 0..1e12; token amounts decimal strings (no sign / exponent); resource one of
ENERGY / BANDWIDTH; lock period integer; votes keyed by base58 address with integer counts, at most 30 entries;
permissions: types 0..2, at most 5 keys, operations hex, at most 8 actives; contract call: base58 contract, bounded
signature / values; `TxOptions`: known fields only, `permissionId` 0..100, `signers` at most 20 ids, `note` at most
2000, `expireMinutes` 1..1440; tx JSON strings at most 2.5 M.

### Reveals secrets or changes who can sign

`vaultCreate`, `vaultUnlock`, `vaultLock`, `vaultSetAutoLock`, `vaultChangePassword`, `createMnemonic`,
`importMnemonic`, `deriveNext`, `deriveAt`, `createRandomKey`, `importPrivateKey`, `addWatchOnly`, `ledgerAdd`,
`renameKey`, `deleteKey`, `revealPrivateKey`, `revealMnemonic`, `backupExport`, `backupRestore`, `importKeysFile`,
`policySave`, `policyCancelPending`, `setNetwork` / `selectNode` / `saveNode` / `deleteNode` (change where requests go
and which key signs for which chain).

Must: passwords 1..1024 characters; private key exactly 64 hex (optional `0x`); mnemonic word count
count `oneOf(12, 24)`, derive count 1..50, index 0..2^31-1; backup selection ids bounded lists; node config known
fields only (`apiKeyIn` header / url), host at most 2048 characters (scheme / genesis rules stay in `nodes.ts`);
policy: unit maps with decimal-string limits, hours integers. Error messages never echo the value.

### Writes files (native dialogs in main)

`saveTxFile`, `backupExport`, `contactsExport`, `openTxFile`, `backupPick`, `contactsImportPick`,
`contactsImportApply`, plus local state writers: `saveContact`, `deleteContact`, `recurringSave` / `Delete` /
`Settle`, `addToken`, `removeToken`, `nftAddCollection`, `nftRemoveCollection`, `nftSetIds`, `inboxAdd`,
`inboxRemove`, `historyClear`, `setOffline`, settings pushes (`alertsConfigure`, `nftConfigure`, `intelConfigure`).

Must: no path argument anywhere; file name at most 200; contact / recurring objects with known fields, network
`oneOf`, dates `YYYY-MM-DD`, schedule a tagged union; import indexes at most 100 000 integers.

### Network (outbound requests from main)

`testNode`, `checkNode`, `lookupTx`, `nftMetadata` (fetch flag), `nftImage`, `prices`, `historySync`, `historyLabels`,
`contractRead`, `contractAbi`, `approvals`, `governance`, `checkRecipient`, `liveSet`, `remindersFor`.

Must: address lists at most 500 entries of base58 / 41-hex addresses; `nftImage` reference at most 3 M characters
(data: URIs up to 2 MiB; SSRF and size rules stay in `nft.ts`); `lookupTx` at most 600 characters.

### Read-only

`listKeys`, `vaultStatus`, `listMnemonics`, `ledgerStatus`, `ledgerList`, `listNodes`, `getNetwork`, `balances`,
`listSRs`, `srRewards`, `getPermissions`, `delegationInfo`, `rewardInfo`, `getMemoFee`, `estimateTx`, `policyStatus`,
`policyCheck`, `txReceipt`, `inspectTx`, `explorerUrl`, `accountInfo`, `verifyMessage`, `checkup`, `advice`,
`historyQuery`, `historyAnomalies`, `historyExport`, `balanceHistory`, `historyStop`, `getOffline`, `buildUnsigned`
(builds, never signs), `listTokens`, `listContacts`, `recurringList`, `inboxList`, `nftCollections`, `nftHoldings`.

Must: `estimateTx`, `policyCheck`, `buildUnsigned` validate `args` against the **action named in the same call**
(same table the handlers' builders read: wrong count or type rejects before a builder sees it); history queries:
days 1..36500, page size at most 1000, filter kinds a bounded list of short strings, anomaly parameters numeric
known keys only.

## Design of the validator

`src/main/ipcSchema.ts`, pure (no electron import), no dependency. A schema is `(value, path) => cleanValue` and
throws `IpcValidationError("arg2.opts.note: longer than 2000 characters")`. Builders: `str`, `num`, `bool`, `oneOf`,
`lit`, `arr`, `obj`, `record`, `optional`, `nullable`, domain formats `address`, `txid`, `decimalAmount`, `hexData`,
`id`, `keyId`, `txOptions`. `IPC_SCHEMAS[channel]` is the positional argument list; missing trailing arguments pass as
`undefined` (so only `optional` ones may be missing) and extra arguments reject. The cleaned values, not the raw ones,
are passed to the handler. A rejection returns `{ok:false, error:"Invalid request: ..."}` like any failure and is
logged once with `console.warn` (path and kind only, never the value).

Addresses accept base58 (`T` + 33 chars) or `41` + 40 hex; the base58 checksum is left to TronWeb in the handler.
Addresses that come from a key of the wallet use the strict format. Fields the user types (`sendTrx.to`,
`checkRecipient.to`, `balances`, `addWatchOnly`, contacts, recurring, contract / NFT / approval addresses,
`verifyMessage.expected`) are short free strings (`typedAddress`, at most 128 characters) on purpose: an invalid
address must reach the handler to produce the "not a valid address" message the UI shows, and the builders re-check.
Two objects are restored from stored state and are rebuilt with `strip` (unknown keys dropped instead of rejected):
the anomaly parameters (localStorage, merged over defaults) and `NodeConfig` (the edit form sends the stored object
back). `explorerUrl('')` is legal (the UI asks for the explorer prefix).

## Tests

`test/ipcSchema.test.ts`: every handler / preload / schema name matches; one or more real call shapes per channel
(derived from the components and `mockApi.ts`) are accepted; extra arguments, wrong kinds, huge strings, bad formats,
per-action args, `__proto__` / `constructor` / `prototype` keys, nesting bombs, non-plain objects and the sender check
are rejected. Adding a channel without a schema, a preload entry or an example fails the suite.
