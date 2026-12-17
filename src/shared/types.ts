import type { FeeSplit } from './txtypes'
import type { FeeBucket, Filters, Totals } from './historyData'
import type { AbiEntry, AbiParam, ContractCallInput } from './abi'
import type { Anomaly, AnomalyParams, AnomalyResult, AnomalyRule, Severity } from './anomaly'
import type { ResourcePrices, Suggestion } from './advisor'
import type { SrRewards } from './voteModel'
import type { Reminder } from './reminders'
import type { RecurringInput, RecurringTemplate } from './recurring'
import type { Invoice, InvoiceInput, InvoiceView } from './invoices'
import type { LiveAlert, LiveAlertSettings } from './liveAlerts'
import type { LedgerConfig } from './ledger'
import type { TxLookup } from './txlookup'
import type { DiagnosticsSnapshot } from './diagnostics'
import type { ImportPreview, ImportResult } from './contactsIo'
import type { CheckupResult } from './checkup'
import type { YearSummary } from './accounting'
import type { Policy, PolicyReason, PolicyState } from './policies'
import type { RentalInfo } from './rental'
import type { PortfolioSeries } from './portfolioHistory'
import type { AutoProfile, AutoSweepState } from './autoSweep'

/** W32: an asset a policy limit can be set for */
export interface PolicyUnit {
  unit: string
  symbol: string
  decimals: number
}

/** W32: policy of one account on the current network, as the policies tab shows it */
export interface PolicyStatus {
  address: string
  network: NetworkId
  /** vault locked: policies cannot be read or changed */
  locked: boolean
  vaultExists: boolean
  state: PolicyState
  /** what this app broadcast from the account in the last 24 h, per asset (raw units) */
  spent24h: { unit: string; symbol: string; decimals: number; raw: string }[]
  /** assets a limit can be set for (TRX and the listed tokens) */
  units: PolicyUnit[]
}

/** W32: verdict for a tx that has not been signed yet */
export interface PolicyCheck {
  /** the account has an active policy and the tx moves value */
  active: boolean
  block: PolicyReason[]
  confirm: PolicyReason[]
}

export type { Policy, PolicyReason, PolicyState }

export interface AdviceResult {
  suggestions: Suggestion[]
  windowDays: number
  window: Totals
  prices: ResourcePrices
}

export type { AbiEntry, AbiParam, ContractCallInput }

export type NetworkId = 'shasta' | 'nile' | 'mainnet'
export type Resource = 'ENERGY' | 'BANDWIDTH'

export type KeySource = 'file' | 'hd' | 'random' | 'imported' | 'watch' | 'ledger'

export interface PublicKey {
  id: number
  address: string
  label?: string
  source: KeySource
  /** false for watch-only addresses */
  canSign: boolean
  hd?: { mnemonicId: string; index: number; path: string }
  /** hardware wallet key: address and path only, the key never leaves the device */
  ledger?: { path: string; index: number }
  /** user-defined group (a label only, no trust meaning; ADR 0046) */
  group?: string
}

export interface LedgerStatus {
  connected: boolean
  /** TRON app settings read from the device */
  config?: LedgerConfig
  error?: string
}

export interface LedgerAddress {
  index: number
  path: string
  address: string
  /** id of the key when this address was already added */
  keyId?: number
}

/** shown while the device waits for a button press */
export interface LedgerPrompt {
  active: boolean
  text: string
}

export interface VaultStatus {
  exists: boolean
  unlocked: boolean
  path: string
  autoLockMinutes: number
}

export interface MnemonicInfo {
  id: string
  name: string
  words: number
  hasPassphrase: boolean
  nextIndex: number
  derived: number
  /** HD indexes of this seed currently in the vault (sorted) */
  indexes: number[]
  createdAt: number
}

export interface Balances {
  address: string
  activated: boolean
  trx: number
  /** the network's built-in USDT (null when unreadable); kept for the USDT chart */
  usdt: number | null
  /** every listed token (built-in USDT first); balance null when the read failed */
  tokens: TokenBalance[]
  energy: { used: number; limit: number }
  bandwidth: { used: number; limit: number }
  frozen: { type: Resource; amount: number }[]
  unfreezing: { amount: number; expireAt: number }[]
  tronPower: number
  votes: { address: string; count: number }[]
  /** TRX delegated to others / received from others, per resource */
  delegatedOut: { energy: number; bandwidth: number }
  delegatedIn: { energy: number; bandwidth: number }
}

export interface Delegation {
  /** the other side: receiver for outgoing, delegator for incoming */
  address: string
  resource: Resource
  amount: number
  /** ms timestamp; 0 when not locked */
  lockedUntil: number
}

/** ADR 0050: resource units per TRX of stake */
export interface StakeRatios {
  energyPerTrx: number
  netPerTrx: number
}

export interface DelegationInfo {
  out: Delegation[]
  in: Delegation[]
  maxDelegatable: { energy: number; bandwidth: number }
  /** chain limit in blocks (3 s each) */
  maxLockPeriodBlocks: number
}

export interface TxResult {
  txid: string
  ok: boolean
  message?: string
  /** set when the tx was signed but does not have enough weight yet (multisig) */
  pending?: PendingTx
}

export interface PendingTx {
  /** signed (partially) transaction as JSON */
  json: string
  txid: string
  weight: number
  threshold: number
}

export interface TxSummary {
  txid: string
  network: NetworkId
  /** account the tx acts on */
  owner: string
  contractType: string
  /** human readable contract params (addresses base58, amounts in TRX where known) */
  params: [string, string][]
  permissionId: number
  permissionName: string
  note?: string
  expiration: number
  expired: boolean
  signatures: number
  /** base58 addresses that already signed */
  approved: string[]
  weight: number
  threshold: number
  keys: PermissionKey[]
  /** ENOUGH_PERMISSION when it can be broadcast */
  status: string
  statusMessage?: string
  /** true when produced without any node access (offline mode): no weight, keys or permission data */
  offline?: boolean
}

export type InboxState = 'pending' | 'ready' | 'expired'
export type InboxSource = 'run' | 'import' | 'envelope'

/** W16: a partially signed tx kept in the local inbox (ADR 0016) */
export interface InboxItem {
  network: NetworkId
  txid: string
  /** tx JSON with the signatures collected so far */
  json: string
  owner: string
  kind: string
  label: string
  permissionId: number
  permissionName: string
  threshold: number
  /** undefined when it cannot be computed (offline, permission keys unknown) */
  weight?: number
  signers: string[]
  keys: PermissionKey[]
  expiration: number
  created: number
  updated: number
  source: InboxSource
  note?: string
  state: InboxState
}

/** W11: an unsigned tx ready to carry to an offline instance */
export interface UnsignedBuild {
  /** the ColdEnvelope as JSON text (file content / QR payload) */
  json: string
  txid: string
  expiration: number
  label: string
}

export interface OfflineStatus {
  offline: boolean
  path: string
}

export interface SavedFile {
  path: string
}

export interface SR {
  address: string
  name: string
  votes: number
}

export interface PermissionKey {
  address: string
  weight: number
}

export interface Permission {
  type: number
  id?: number
  permission_name: string
  threshold: number
  operations?: string
  keys: PermissionKey[]
}

export interface AccountPermissions {
  owner: Permission | null
  witness: Permission | null
  actives: Permission[]
}

export type TxAction =
  | 'sendTrx'
  | 'sendToken'
  | 'stake'
  | 'unstake'
  | 'withdrawUnfrozen'
  | 'cancelUnstakes'
  | 'delegate'
  | 'undelegate'
  | 'vote'
  | 'claimRewards'
  | 'updatePermissions'
  | 'contractCall'
  | 'setAccountName'
  | 'activateAccount'
  | 'sendNft'
  | 'rentEnergy'
  | 'returnEnergy'

/** W10: ABI of a contract read from chain (docs/decisions/0010-contract-abi.md) */
export interface ContractAbiResult {
  address: string
  name?: string
  entries: AbiEntry[]
  /** the ABI looks like a proxy's: its own functions are not the implementation's */
  proxy?: { reason: string; implementation?: string }
  cached: boolean
}

/** result of a constant (read-only) contract call */
export interface ContractReadResult {
  ok: boolean
  energyUsed: number
  /** constant_result hex (no 0x) */
  raw: string
  /** decoded with the given output types */
  decoded?: { name?: string; type: string; value: string }[]
  decodeError?: string
  /** revert reason when !ok */
  error?: string
}

/** W22: result of signing a message (docs/decisions/0022-messages.md) */
export interface SignedMessageResult {
  address: string
  message: string
  signature: string
  standard: 'TIP-191'
}

export interface VerifyResult {
  verdict: 'match' | 'mismatch' | 'invalid' | 'unchecked'
  recovered?: string
  expected?: string
  error?: string
}

export interface AccountInfo {
  address: string
  activated: boolean
  /** '' when unset (or the account does not exist) */
  name: string
}

export interface RewardInfo {
  /** TRX */
  claimable: number
  /** ms timestamps; 0 when never claimed */
  lastClaim: number
  nextClaim: number
}

export interface FeeEstimate {
  bytes: number
  /** how the bandwidth is paid */
  bandwidth: { source: 'staked' | 'free' | 'burn'; available: { staked: number; free: number }; burnTrx: number }
  energy: { required: number; available: number; burnTrx: number }
  /** extra fixed fees in TRX */
  fees: { label: string; trx: number }[]
  totalTrx: number
  warnings: string[]
  /** the tx creates the receiving account (no free bandwidth for it) */
  createsAccount?: boolean
  /** chain prices the estimate used, for replaying a run of txs (shared/feeRun.ts) */
  prices?: { bandwidthSun: number; energySun: number; createAccountBandwidthSun: number }
}

/** Tx type key used by the history filters, see shared/txtypes.ts (e.g. 'transfer', 'delegate', 'account-create'). */
export type HistoryKind = string

/** W47 / ADR 0044: volume of one token with one counterparty (`token` is 'trx' or the contract / TRC10 id) */
export interface CounterpartyFlow {
  token: string
  unit: string
  in: number
  out: number
}

export type CounterpartySort = 'count' | 'trx' | 'usdt'

export interface Counterparty {
  address: string
  /** txs with this address (both directions, failed ones included) */
  count: number
  countIn: number
  countOut: number
  /** TRX, USDT, then the other tokens by volume; successful txs only */
  flows: CounterpartyFlow[]
  /** TRX fees this account paid on txs with it */
  feeTrx: number
  first: number
  last: number
}

export interface CounterpartyResult {
  rows: Counterparty[]
  /** distinct counterparties in the range */
  distinct: number
  /** false when nothing was ever synced for the account */
  known: boolean
}

export interface HistoryItem {
  txid: string
  time: number
  /** raw contract type without the "Contract" suffix, or "<SYMBOL> transfer" for TRC20 */
  type: string
  kind: HistoryKind
  direction: 'in' | 'out' | 'self' | 'other'
  counterparty?: string
  /** display text, e.g. "25 trx", "1500 votes" */
  amount?: string
  /** numeric amount + unit ("trx", token symbol in lower case, "votes"…) */
  value?: number
  unit?: string
  /** token of a transfer: TRC20 contract (base58) or TRC10 token id (digits) */
  tokenContract?: string
  /** true only for the network's real USDT contract (scam tokens also use the USDT symbol) */
  isUsdt?: boolean
  /** +1 received, -1 sent, 0 neither (stake, vote, self…) — only set for transfers and tokens */
  sign: 1 | -1 | 0
  result: string
  /** true when this address sent the tx, i.e. paid its fees */
  paidByMe: boolean
  /** total TRX burned; `fees` says why */
  feeTrx: number
  fees: FeeSplit
  /** a TRX transfer that created the receiving account */
  createdAccount?: boolean
  energy: number
  bandwidth: number
  note?: string
  /** contract calls: 4-byte method selector (hex, no 0x) */
  method?: string
  /** contract call to approve(spender, amount) on a token (tokenContract = the token) */
  approval?: { spender: string; unlimited: boolean; amount: string }
  /** fees of an incoming tx (paid by the sender) were read from its receipt (incoming TRC20 transfers) */
  receipt?: boolean
}

export interface BalancePoint {
  /** YYYY-MM-DD (UTC) */
  day: string
  trx: number
}

export interface BalanceHistory {
  points: BalancePoint[]
  source: string
}

/** ADR 0054: one UTC day of an address from Tronscan's own index (no rows needed) */
export interface ChainDay {
  /** YYYY-MM-DD */
  day: string
  txs: number
  /** energy used / of it paid by burning TRX (energy units) */
  energy: number
  energyBurn: number
  /** bandwidth used / of it paid by burning TRX (bytes) */
  bandwidth: number
  bandwidthBurn: number
}
export interface ChainDays {
  days: ChainDay[]
  source: string
  /** current prices the burned resources are valued at (sun per unit) */
  energySun: number
  bandwidthSun: number
}

/** W44: portfolio over time (ADR 0041) */
export type PortfolioRange = '30d' | '90d' | '1y'
export interface PortfolioHistory {
  range: PortfolioRange
  /** accounts that loaded */
  accounts: number
  includeWatch: boolean
  /** watch-only entries in the wallet (excluded unless includeWatch) */
  watchOnlyCount: number
  series: PortfolioSeries
  warnings: string[]
  time: number
}

/** Accounting export range: inclusive UTC days, YYYY-MM-DD */
export interface AccountingRange {
  from: string
  to: string
}

export interface AccountingPreview {
  address: string
  from: string
  to: string
  rows: number
  summary: YearSummary[]
  /** rows or fees in the range without a daily price */
  missingPrices: number
  /** sends whose gain is unknown */
  unknownGains: number
  unmatchedAmount: boolean
  historyComplete: boolean
  warnings: string[]
  /** price requests made for this preview (0 = all from the local cache) */
  requests: number
}

export interface AccountingExportResult {
  path: string
  summaryPath: string
  rows: number
}

export interface HistoryFeedStatus {
  feed: 'all' | 'trc20' | 'usdt'
  /** rows cached */
  count: number
  /** newest / oldest block time cached (ms) */
  newest?: number
  oldest?: number
  /** backfill reached the account's first tx */
  complete: boolean
  syncedAt?: number
  /** ADR 0054: rows older than this were dropped (row cap) and are never read again; their day sums are kept */
  floor?: number
}

/** What the history tab asks for: range, filters and one page. Everything is computed in the main process. */
export interface HistoryQuery {
  days: number
  filters: Filters
  page: number
  pageSize: number
  /** listed tokens with their current balance, for rebuilding a daily balance series per token */
  tokens: { contract: string; balance: number | null }[]
  /** anomaly thresholds (defaults when omitted) */
  anomaly?: Partial<AnomalyParams>
}

/** ADR 0053: the history tab's totals read straight from the stored day summaries (before the index is loaded) */
export interface HistorySummary {
  totals: Totals
  buckets: FeeBucket[]
  counts: [string, number][]
  rangeTotal: number
  weekly: boolean
}

export interface HistoryQueryResult {
  /** the requested page of the filtered rows, newest first */
  rows: HistoryItem[]
  /** anomaly flags of the rows on this page, by txid */
  flags: Record<string, { rule: AnomalyRule; severity: Severity; message: string }[]>
  /** anomalies in the range per severity */
  anomalyCounts: Record<Severity, number>
  page: number
  pageSize: number
  /** rows matching range + filters */
  total: number
  /** rows in the range (before filters) */
  rangeTotal: number
  /** rows cached for the account */
  cachedTotal: number
  /** ADR 0054: start (ms, UTC day) of the oldest day with rows or a saved day sum; older range days have no data here */
  firstDay?: number
  /** tx type counts in the range (for the filter chips) */
  counts: [string, number][]
  totals: Totals
  buckets: FeeBucket[]
  weekly: boolean
  /** daily balance per requested token (same order as HistoryQuery.tokens, null balances skipped) */
  tokens: TokenSeries[]
  status: HistoryFeedStatus[]
  syncing: boolean
  source?: { host: string; fallback: boolean }
  /** sqlite file */
  path: string
}

export interface TokenSeries {
  contract: string
  points: { day: string; value: number }[]
  /** cached transfers of the token */
  count: number
  /** set when the feed the series is rebuilt from isn't loaded back to the start of the range */
  cutFrom?: string
}

/** A tx in a new block that touches one of the watched addresses (live mode). */
export interface LiveActivity {
  network: NetworkId
  block: number
  time: number
  txid: string
  /** contract type without "Contract" */
  type: string
  /** the watched address involved */
  address: string
  direction: 'in' | 'out'
  counterparty?: string
  /** TRX transfers and transfers of listed tokens */
  amount?: number
  unit?: string
  result?: string
  /** tx initiator (base58); differs from `address` when someone else started a tx touching it */
  owner?: string
  /** TRC20 contract of a token transfer, listed or not */
  tokenContract?: string
  /** a decoded TRC20 amount that is exactly 0 (also for unlisted tokens) */
  zero?: boolean
}

export interface LiveStatus {
  enabled: boolean
  /** last tick succeeded */
  ok: boolean
  network?: NetworkId
  block?: number
  blockTime?: number
  error?: string
}

export interface HistoryProgress {
  address: string
  network: NetworkId
  feed: 'all' | 'trc20' | 'usdt' | 'receipts'
  added: number
  phase: 'new' | 'older'
}

/** State of the history engine process (ADR 0047), sent to the windows on every change. */
export interface HistoryEngineEvent {
  state: 'stopped' | 'starting' | 'ready' | 'restarting' | 'failed'
  restarts: number
}

export interface TxReceipt {
  found: boolean
  /** read from the solidity node (irreversible); otherwise from the full node: in a block, not yet solidified */
  solid?: boolean
  result?: string
  feeTrx?: number
  energy?: number
  bandwidth?: number
  block?: number
}

/** ADR 0049: one transfer of a run approved at once on mainnet. `amount` is the maximum (decimal string). */
export interface TxApprovalItem {
  from: string
  to: string
  /** 'trx' or a token config id */
  asset: string
  amount: string
}
export interface TxApprovalRequest {
  /** shown in the native dialog (max 80 chars) */
  purpose: string
  items: TxApprovalItem[]
}
/** id '' and prompted false on testnets (no per-tx dialog there, nothing kept) */
export interface TxApprovalResult {
  id: string
  prompted: boolean
  expiresAt: number
}

export interface TxOptions {
  permissionId?: number
  /** key ids that sign; defaults to the account's own key */
  signers?: number[]
  /** memo stored in raw_data.data (utf8) */
  note?: string
  /** tx lifetime in minutes (default ~1). Use more when collecting signatures. Max 1440. */
  expireMinutes?: number
}

export type TokenType = 'trc20' | 'trc10'

export interface TokenConfig {
  /** stable id, e.g. "shasta:trc20:TG3X…" */
  id: string
  network: NetworkId
  type: TokenType
  /** TRC20 contract (base58) or TRC10 token id (digits) */
  address: string
  symbol: string
  name: string
  decimals: number
  /** the network's USDT, always listed */
  builtin?: boolean
}

export interface TokenState {
  tokens: TokenConfig[]
  path: string
}

// ---------- W29: TRC721 NFTs (docs/decisions/0027-nft.md) ----------

export interface NftCollection {
  network: NetworkId
  address: string
  name: string
  symbol: string
  /** manually listed token ids (for collections the indexer cannot list); verified with ownerOf */
  ids?: string[]
}

export interface NftCollectionState {
  collections: NftCollection[]
  path: string
}

export interface NftItem {
  contract: string
  tokenId: string
}

export interface NftCollectionHoldings {
  collection: NftCollection
  /** balanceOf(owner) on chain; null when the call failed */
  balance: number | null
  /** ids found and verified with ownerOf */
  ids: string[]
  /** how the ids were found */
  source: 'enumerable' | 'indexer' | 'manual' | 'none'
  /** ids the owner has but that could not be listed (balance minus found), 0 when complete */
  missing: number
  error?: string
}

export interface NftHoldings {
  address: string
  network: NetworkId
  collections: NftCollectionHoldings[]
}

export interface NftMetadataResult {
  contract: string
  tokenId: string
  /** tokenURI as the contract returns it (shown before anything is fetched) */
  uri: string
  /** current owner on chain */
  owner: string | null
  /** set once the metadata was fetched */
  metadata?: import('./nft').NftMetadata
  /** why the metadata could not be fetched / parsed */
  error?: string
}

export interface NftSettings {
  /** main process fetches images and returns data: URLs (default off: fetching tells the host your IP) */
  loadImages: boolean
  /** use Tronscan to list token ids of a collection when the contract is not enumerable (default on) */
  indexer: boolean
  /** https gateway for ipfs:// */
  ipfsGateway: string
}

export interface TokenBalance {
  id: string
  /** TRC20 contract (base58) or TRC10 token id */
  address: string
  symbol: string
  type: TokenType
  balance: number | null
}

export interface NodeConfig {
  id: string
  name: string
  network: NetworkId
  fullHost: string
  apiKey?: string
  /**
   * Where the key goes. 'header' (default): sent as `apiKeyHeader`.
   * 'url': replaces `{key}` in fullHost, or is appended as `/<key>` (GetBlock, Chainstack, Ankr style).
   */
  apiKeyIn?: 'header' | 'url'
  /** Header used to send apiKey. Defaults to TRON-PRO-API-KEY (TronGrid). */
  apiKeyHeader?: string
  builtin?: boolean
}

export interface NodeState {
  nodes: NodeConfig[]
  selected: Record<NetworkId, string>
  path: string
  /** TRONGRID_API_KEY env var is set (used by built-in TronGrid nodes without a saved key) */
  envKey: boolean
  /** set by saveNode when the genesis check could not confirm the network (node saved anyway) */
  warning?: string
}

/**
 * Genesis check: block 0 of the node compared with the known genesis of its network.
 * ok = same chain; mismatch = genesis of another known network (`actual`); unknown = unreachable or a chain
 * we don't know (private net).
 */
export interface NetworkCheck {
  status: 'ok' | 'mismatch' | 'unknown'
  actual?: NetworkId
  genesis?: string
  error?: string
}

export interface NodeTestResult {
  ok: boolean
  latencyMs: number
  block?: number
  error?: string
  network?: NetworkCheck
}

/** Wallet backup file (ADR 0023, W41 sections). */
export const BACKUP_SECTIONS = ['recurring', 'invoices', 'nfts', 'tokens', 'nodes', 'policies', 'groups'] as const
export type BackupSectionId = (typeof BACKUP_SECTIONS)[number]
export interface BackupSelection {
  mnemonicIds: string[]
  /** single keys (random / imported / watch-only) by vault id */
  keyIds: number[]
  contacts: boolean
  recurring?: boolean
  invoices?: boolean
  nfts?: boolean
  tokens?: boolean
  /** custom nodes (without API keys unless nodeKeys) */
  nodes?: boolean
  /** put node API keys into the file (secrets) */
  nodeKeys?: boolean
  policies?: boolean
  /** account groups (ADR 0046) */
  groups?: boolean
}
/** Which parts of a backup to apply on restore. Unset = everything the file has, except node API keys. */
export interface RestoreSelection {
  /** seeds and single keys */
  wallet?: boolean
  contacts?: boolean
  recurring?: boolean
  invoices?: boolean
  nfts?: boolean
  tokens?: boolean
  nodes?: boolean
  nodeKeys?: boolean
  policies?: boolean
  groups?: boolean
}
export interface BackupKeyEntry {
  label: string
  address: string
  source: 'hd' | 'random' | 'imported' | 'watch'
  privateKey?: string
  hd?: { mnemonicId: string; index: number }
}
/** a node as stored in a backup; apiKey is only present when the export ticked it */
export interface BackupNode {
  id: string
  name: string
  network: NetworkId
  fullHost: string
  apiKey?: string
  apiKeyIn?: 'header' | 'url'
  apiKeyHeader?: string
  builtin?: boolean
}
export interface BackupData {
  createdAt: number
  mnemonics: { id: string; name: string; phrase: string; passphrase?: string; nextIndex: number }[]
  keys: BackupKeyEntry[]
  contacts?: Contact[]
  recurring?: RecurringTemplate[]
  invoices?: Invoice[]
  nfts?: NftCollection[]
  tokens?: TokenConfig[]
  nodes?: BackupNode[]
  policies?: Record<string, PolicyState>
  /** account groups by address (ADR 0046) */
  groups?: { address: string; group: string }[]
}
export interface BackupSectionPreview {
  total: number
  existing: number
  /** nodes: some entries carry an API key; policies: how many loosenings would be scheduled */
  secrets?: number
  scheduled?: number
}
export interface BackupPreview {
  createdAt: number
  seeds: { name: string; words: number; hasPassphrase: boolean; hdKeys: number; exists: boolean }[]
  keys: { label: string; address: string; source: BackupKeyEntry['source']; exists: boolean }[]
  contacts?: { total: number; existing: number }
  sections?: Partial<Record<BackupSectionId, BackupSectionPreview>>
}
export interface BackupResult {
  seeds: number
  keys: number
  contacts: number
  skipped: number
  /** imported count per new section */
  sections?: Partial<Record<BackupSectionId, number>>
}

export interface Api {
  listKeys(): Promise<{ keys: PublicKey[]; error?: string; path: string }>
  vaultStatus(): Promise<VaultStatus>
  vaultCreate(password: string): Promise<VaultStatus>
  vaultUnlock(password: string): Promise<VaultStatus>
  vaultLock(): Promise<VaultStatus>
  /** minutes: 5, 15, 30, 60, 90, 120 or 240; vault must be unlocked */
  vaultSetAutoLock(minutes: number): Promise<VaultStatus>
  vaultChangePassword(oldPw: string, newPw: string): Promise<VaultStatus>
  listMnemonics(): Promise<MnemonicInfo[]>
  createMnemonic(name: string, words: 12 | 24, passphrase?: string): Promise<{ id: string; phrase: string }>
  importMnemonic(name: string, phrase: string, passphrase?: string): Promise<MnemonicInfo[]>
  deriveNext(mnemonicId: string, count: number, labelPrefix?: string): Promise<PublicKey[]>
  deriveAt(mnemonicId: string, index: number, label?: string): Promise<PublicKey>
  createRandomKey(label: string): Promise<PublicKey>
  importPrivateKey(label: string, privateKey: string): Promise<PublicKey>
  addWatchOnly(label: string, address: string): Promise<PublicKey>
  ledgerStatus(): Promise<LedgerStatus>
  ledgerList(from: number, count: number): Promise<LedgerAddress[]>
  ledgerAdd(index: number, label: string): Promise<PublicKey>
  onLedgerPrompt(cb: (p: LedgerPrompt) => void): () => void
  importKeysFile(): Promise<{ added: number; skipped: number }>
  renameKey(id: number, label: string): Promise<void>
  /** ADR 0046: empty string removes the key from its group */
  setKeyGroup(id: number, group: string): Promise<void>
  renameGroup(from: string, to: string): Promise<void>
  /** ungroups its keys; never removes keys */
  deleteGroup(name: string): Promise<void>
  /** ADR 0049: derive `count` (1-200) new HD addresses labelled `<labelPrefix> NN` (numbering continues) into `group` */
  createGroupKeys(mnemonicId: string, count: number, group: string, labelPrefix: string): Promise<PublicKey[]>
  /** rename many keys at once (vault keys; one save) */
  renameKeys(changes: { id: number; label: string }[]): Promise<void>
  /** move many keys to a group ('' ungroups) */
  setKeysGroup(ids: number[], group: string): Promise<void>
  /** one native approval for a run of transfers on mainnet; rejects when refused or cancelled */
  approveTxSet(req: TxApprovalRequest): Promise<TxApprovalResult>
  revokeTxSet(id: string): Promise<void>
  /** ADR 0052: auto-sweep profiles (autosweep.json) and the engine's state */
  autoSweepState(): Promise<AutoSweepState>
  autoSweepSave(profile: AutoProfile): Promise<AutoSweepState>
  autoSweepDelete(id: string): Promise<AutoSweepState>
  /** one native dialog on mainnet, then the engine signs matching txs without asking until disarmed */
  autoSweepArm(id: string): Promise<AutoSweepState>
  autoSweepDisarm(id: string): Promise<AutoSweepState>
  autoSweepScan(id: string): Promise<AutoSweepState>
  /** reclaim delegations from the payer to the group still out */
  autoSweepReclaim(id: string): Promise<AutoSweepState>
  deleteKey(id: number): Promise<void>
  revealPrivateKey(id: number, password: string): Promise<string>
  revealMnemonic(id: string, password: string): Promise<{ phrase: string; passphrase?: string }>
  /** save dialog in main; undefined when cancelled */
  backupExport(sel: BackupSelection, vaultPassword: string, backupPassword: string): Promise<{ path: string; seeds: number; keys: number; contacts: number; sections?: Partial<Record<BackupSectionId, number>> } | undefined>
  /** item counts of the optional backup sections; nodeKeys = nodes holding an API key */
  backupCounts(): Promise<Record<BackupSectionId, number> & { nodeKeys: number }>
  /** open dialog in main; the chosen path stays in main for this session. undefined when cancelled */
  backupPick(): Promise<{ name: string } | undefined>
  backupPreview(backupPassword: string): Promise<BackupPreview>
  backupRestore(backupPassword: string, vaultPassword: string, sel?: RestoreSelection): Promise<BackupResult>
  onVaultChanged(cb: () => void): () => void
  listNodes(): Promise<NodeState>
  saveNode(node: NodeConfig): Promise<NodeState>
  deleteNode(id: string): Promise<NodeState>
  selectNode(network: NetworkId, id: string): Promise<NodeState>
  testNode(node: NodeConfig): Promise<NodeTestResult>
  /** genesis check of a saved node (cached per node URL, one request) */
  checkNode(id: string): Promise<NetworkCheck>
  getNetwork(): Promise<NetworkId>
  setNetwork(n: NetworkId): Promise<NetworkId>
  /** fresh: bypass the short read cache (manual refresh, ADR 0043) */
  balances(address: string, fresh?: boolean, priority?: 'high' | 'normal' | 'low'): Promise<Balances>
  /** last-known public state of the current network (display only, ADR 0048) */
  stateCache(): Promise<StateCacheSlice>
  listSRs(): Promise<SR[]>
  /** SRs with rank, brokerage (top ranks) and reward parameters for the vote optimizer; cached ~10 min */
  srRewards(): Promise<SrRewards>
  getPermissions(address: string): Promise<AccountPermissions>
  sendTrx(id: number, to: string, amount: number, opts?: TxOptions): Promise<TxResult>
  /** amount as a decimal string in token units (converted with the token's decimals, no float rounding) */
  sendToken(id: number, tokenId: string, to: string, amount: string, opts?: TxOptions): Promise<TxResult>
  listTokens(): Promise<TokenState>
  /** add a TRC20 contract address or a TRC10 token id on the given network; metadata is read on chain */
  addToken(network: NetworkId, ref: string): Promise<TokenState>
  removeToken(id: string): Promise<TokenState>
  stake(id: number, amount: number, resource: Resource, opts?: TxOptions): Promise<TxResult>
  unstake(id: number, amount: number, resource: Resource, opts?: TxOptions): Promise<TxResult>
  withdrawUnfrozen(id: number, opts?: TxOptions): Promise<TxResult>
  cancelUnstakes(id: number, opts?: TxOptions): Promise<TxResult>
  delegationInfo(address: string): Promise<DelegationInfo>
  stakeRatios(address: string): Promise<StakeRatios>
  getMemoFee(): Promise<number>
  estimateTx(action: TxAction, id: number, args: unknown[], opts?: TxOptions): Promise<FeeEstimate>
  rewardInfo(address: string): Promise<RewardInfo>
  claimRewards(id: number, opts?: TxOptions): Promise<TxResult>
  /** one page of cached history plus totals / chart data for the range and filters (instant, from the cache) */
  historyQuery(address: string, q: HistoryQuery): Promise<HistoryQueryResult>
  /** totals of the range from the stored day summaries, while the history index loads (undefined: none / loaded) */
  historySummary(address: string, days: number): Promise<HistorySummary | undefined>
  /** fetch new txs and continue loading older ones; resolves when done */
  /** `allReceipts`: read every pending incoming-transfer receipt, not one batch (deposit fee summary) */
  historySync(address: string, opts?: { allReceipts?: boolean }): Promise<HistoryFeedStatus[]>
  historyStop(address: string): Promise<void>
  historyClear(address: string): Promise<void>
  onHistoryProgress(cb: (p: HistoryProgress) => void): () => void
  /** ADR 0047: the history engine process started / died and is restarting / is ready again */
  onHistoryEngine(cb: (e: HistoryEngineEvent) => void): () => void
  onAutoSweep(cb: (s: AutoSweepState) => void): () => void
  liveSet(on: boolean, addresses: string[]): Promise<LiveStatus>
  onLiveStatus(cb: (s: LiveStatus) => void): () => void
  onLiveActivity(cb: (hits: LiveActivity[]) => void): () => void
  onLiveGap(cb: (g: { network: NetworkId; from: number; to: number }) => void): () => void
  /** W6: alert settings from the renderer (rules, quiet mode) */
  alertsConfigure(settings: LiveAlertSettings): Promise<void>
  onLiveAlert(cb: (alerts: LiveAlert[]) => void): () => void
  /** a desktop notification was clicked */
  onLiveAlertOpen(cb: (a: { address: string; txid: string }) => void): () => void
  /** W6: USD prices of TRX / listed tokens on the current network (mainnet only) */
  prices(): Promise<PriceResult>
  balanceHistory(address: string, days: number): Promise<BalanceHistory>
  chainDays(address: string, days: number): Promise<ChainDays>
  txReceipt(txid: string): Promise<TxReceipt>
  /** W30: decode any tx of the selected network (txid or Tronscan link), read-only (docs/decisions/0028-tx-lookup.md) */
  lookupTx(input: string): Promise<TxLookup>
  /** anomalies over the cached history in the last `days` days: newest 300 per severity + counts / total of the range */
  historyAnomalies(address: string, days: number, params?: Partial<AnomalyParams>): Promise<AnomalyResult>
  /** top counterparties from the local history cache (days 0 = all), no network */
  counterparties(address: string, q: { days: number; by: CounterpartySort; limit: number }): Promise<CounterpartyResult>
  /** rows of the range + filters as CSV (accounting export) */
  historyExport(address: string, q: { days: number; filters: Filters; anomaly?: Partial<AnomalyParams> }): Promise<string>
  /** W44: USD value per day of the signable accounts (mainnet), ADR 0041; sends addresses to Tronscan (daily TRX balance) */
  portfolioHistory(range: PortfolioRange, includeWatch: boolean): Promise<PortfolioHistory>
  /** W40: accounting export of one range (mainnet): FIFO cost basis + daily USD closes, ADR 0038; preview fetches the prices */
  accountingPreview(address: string, range: AccountingRange): Promise<AccountingPreview>
  /** W40: asks for a file name in the main process, writes `<name>.csv` and `<name>-summary.csv` */
  accountingExport(address: string, range: AccountingRange): Promise<AccountingExportResult | undefined>
  /** optimization suggestions (account state + last 30 days of cached history + resource prices) */
  advice(address: string): Promise<AdviceResult>
  /** W31: security checkup over every signable account (cached 10 min; `fresh` re-reads), ADR 0029 */
  checkup(fresh?: boolean): Promise<CheckupResult>
  /** W32: spending policy of an account on the current network (ADR 0030) */
  policyStatus(address: string): Promise<PolicyStatus>
  /** W32: set the policy; needs the vault password. Tightening applies now, loosening after the cool-down */
  policySave(address: string, policy: Policy, password: string): Promise<PolicyStatus>
  /** W32: drop a scheduled loosening */
  policyCancelPending(address: string): Promise<PolicyStatus>
  /** W32: what the policy says about an action (same builder and rules main applies before signing) */
  policyCheck(action: TxAction, id: number, args: unknown[], opts?: TxOptions): Promise<PolicyCheck>
  inspectTx(json: string): Promise<TxSummary>
  /** W11: offline mode (no node / price / history requests while on), persisted */
  getOffline(): Promise<OfflineStatus>
  /** W48: performance snapshot (event-loop lag, memory, ipc timing, request counts, index sizes); no addresses */
  diagnostics(): Promise<DiagnosticsSnapshot>
  resetDiagnostics(): Promise<void>
  setOffline(on: boolean): Promise<OfflineStatus>
  /** W11: build an unsigned tx (sendTrx / sendToken) with the chosen expiration, wrapped for export */
  buildUnsigned(action: TxAction, id: number, args: unknown[], opts: TxOptions | undefined, label: string): Promise<UnsignedBuild>
  /** W11: native save / open dialogs for tx files; undefined when cancelled */
  saveTxFile(name: string, text: string): Promise<SavedFile | undefined>
  openTxFile(): Promise<{ path: string; text: string } | undefined>
  signTx(json: string, signerIds: number[]): Promise<{ json: string; summary: TxSummary }>
  broadcastTx(json: string): Promise<TxResult>
  /** W16: multisig inbox (current network). `refresh` re-reads the weight from the node when online. */
  inboxList(refresh?: boolean): Promise<InboxItem[]>
  inboxAdd(json: string, source: InboxSource, label?: string): Promise<InboxItem>
  inboxRemove(txid: string): Promise<void>
  /** W19: due / coming-up reminders (current network); notifies once per item. `force` skips the 10 min cache. */
  remindersFor(addresses: string[], force?: boolean): Promise<Reminder[]>
  delegate(
    id: number,
    receiver: string,
    amount: number,
    resource: Resource,
    lockPeriodBlocks: number,
    opts?: TxOptions
  ): Promise<TxResult>
  undelegate(id: number, receiver: string, amount: number, resource: Resource, opts?: TxOptions): Promise<TxResult>
  vote(id: number, votes: Record<string, number>, opts?: TxOptions): Promise<TxResult>
  updatePermissions(
    id: number,
    owner: Permission,
    actives: Permission[],
    opts?: TxOptions
  ): Promise<TxResult>
  /** constant call (no signing); `outputs` = return types to decode, e.g. "uint256,string" */
  contractRead(call: ContractCallInput, caller: string, outputs?: string, outputAbi?: AbiParam[]): Promise<ContractReadResult>
  /** W10: ABI published on chain (cached per network + address; `fresh` reloads) */
  contractAbi(address: string, fresh?: boolean): Promise<ContractAbiResult>
  /** signed TriggerSmartContract through the signing pipeline */
  contractCall(id: number, call: ContractCallInput, opts?: TxOptions): Promise<TxResult>
  // ---- W22 messages (docs/decisions/0022-messages.md) ----
  /** TIP-191 signature with a wallet key (local, no node) */
  signMessage(id: number, message: string): Promise<SignedMessageResult>
  verifyMessage(message: string, signature: string, expected?: string): Promise<VerifyResult>
  accountInfo(address: string): Promise<AccountInfo>
  /** name an account (once per account on TRON) */
  setAccountName(id: number, name: string, opts?: TxOptions): Promise<TxResult>
  /** create (activate) a new account paid by key #id */
  activateAccount(id: number, address: string, opts?: TxOptions): Promise<TxResult>
  // ---- W8 approvals (docs/decisions/0008-approvals.md) ----
  /** open TRC20 allowances: pairs from history + manual `extra`, allowance read on chain; `fresh` bypasses the 60 s cache */
  approvals(address: string, extra?: { token: string; spender: string }[], fresh?: boolean): Promise<ApprovalsResult>
  // ---- W27 governance (docs/decisions/0025-governance.md), read-only ----
  /** chain parameters + proposals (cached 5 min per network; `fresh` bypasses); `address` marks SR approvals */
  governance(address: string, fresh?: boolean): Promise<GovernanceResult>
  // ---- W4: address book + send safety ----
  listContacts(): Promise<ContactState>
  saveContact(c: ContactInput): Promise<ContactState>
  deleteContact(id: string): Promise<ContactState>
  /** save dialog in main; undefined when cancelled */
  contactsExport(format: 'csv' | 'json'): Promise<{ path: string; count: number } | undefined>
  /** open dialog in main; the path stays in main. Returns the conflict preview, undefined when cancelled */
  contactsImportPick(): Promise<ImportPreview | undefined>
  /** applies the ticked row indexes of the picked file (re-read and re-checked in main) */
  contactsImportApply(indexes: number[]): Promise<{ state: ContactState; result: ImportResult }>
  /** W33 recurring payments: templates of every network (paid detection runs for the current one); never signs */
  recurringList(): Promise<RecurringState>
  recurringSave(input: RecurringInput): Promise<RecurringState>
  recurringDelete(id: string): Promise<RecurringState>
  recurringSettle(id: string, date: string, kind: 'paid' | 'skipped' | 'open'): Promise<RecurringState>
  /** W39 invoices: saved payment requests with detection (history cache + live); never signs or sends */
  invoiceList(): Promise<InvoiceView[]>
  invoiceSave(input: InvoiceInput): Promise<InvoiceView[]>
  invoiceDelete(id: string): Promise<InvoiceView[]>
  invoiceAttach(id: string, txid: string, on: boolean): Promise<InvoiceView[]>
  invoiceMarkPaid(id: string, on: boolean): Promise<InvoiceView[]>
  /** CSV of the current network's invoices through a main-process save dialog; undefined when cancelled */
  invoiceExport(): Promise<{ path: string; count: number } | undefined>
  /** on-chain + local checks of a typed recipient (never blocks, the UI decides) */
  checkRecipient(from: string, to: string, kind: 'trx' | 'token' | 'call' | 'delegate' | 'nft', token?: string): Promise<RecipientCheck>
  /** W15: allow third-party label lookups (tronscan, mainnet only; sends the recipient address there). Default off. */
  intelConfigure(settings: { publicLabels: boolean }): Promise<void>
  /** W29: NFT collections of the current network and holdings of an address */
  nftCollections(): Promise<NftCollectionState>
  nftAddCollection(address: string): Promise<NftCollectionState>
  nftRemoveCollection(network: NetworkId, address: string): Promise<NftCollectionState>
  /** list token ids by hand (verified with ownerOf when holdings are read) */
  nftSetIds(address: string, ids: string[]): Promise<NftCollectionState>
  nftHoldings(owner: string, fresh?: boolean): Promise<NftHoldings>
  /** reads tokenURI + ownerOf; fetches and parses the metadata only when `fetch` is true (user action) */
  nftMetadata(contract: string, tokenId: string, fetch: boolean): Promise<NftMetadataResult>
  /** data: URL of an image reference; rejects when the image setting is off */
  nftImage(ref: string): Promise<string>
  nftConfigure(settings: NftSettings): Promise<void>
  sendNft(id: number, contract: string, to: string, tokenId: string, opts?: TxOptions): Promise<TxResult>
  /** W37: rent energy from the JustLend DAO contract (mainnet); `amountSun` = delegated trx in sun (digits) */
  rentEnergy(id: number, receiver: string, amountSun: string, days: number, opts?: TxOptions): Promise<TxResult>
  /** W37: return a rented amount (refunds what is left of the deposit) */
  returnEnergy(id: number, receiver: string, amountSun: string, opts?: TxOptions): Promise<TxResult>
  /** W37: rental market state and the orders of `address` (own addresses + `extraReceivers`) */
  rentalInfo(address: string, extraReceivers?: string[]): Promise<RentalInfo>
  /** W18: Tronscan labels of history counterparties (public labels on, mainnet; budget 30 per call, cached 24 h) */
  historyLabels(addresses: string[]): Promise<Record<string, { level: 'scam' | 'caution' | 'label'; label: string }>>
}

// ---------- W4: address book + send safety ----------

export interface Contact {
  id: string
  label: string
  address: string
  /** a contact is shown on its network only; 'any' = every network */
  network: NetworkId | 'any'
  note: string
  /** lower-case tags, at most 8 (ADR 0032); missing in files saved before */
  tags?: string[]
}
export type ContactInput = Omit<Contact, 'id'> & { id?: string }
export interface RecurringState {
  templates: RecurringTemplate[]
  path: string
}

export interface ContactState {
  contacts: Contact[]
  path: string
}

export type SafetySeverity = 'high' | 'medium' | 'low' | 'info'
export type SafetyRule =
  | 'invalid'
  | 'lookalike'
  | 'contract'
  | 'self'
  | 'inactive'
  | 'first-time'
  | 'watch-only'
  | 'known'
  | 'amount'
  | 'permission'
  | 'approval'
  | 'resource'
  | 'blacklist'
  | 'tag'
export interface SafetyFinding {
  rule: SafetyRule
  severity: SafetySeverity
  message: string
  /** high findings with this flag need the extra confirm checkbox before sending */
  needsConfirm: boolean
  /** the trusted address a lookalike resembles */
  similarTo?: string
}
/** On-chain facts about a recipient; null = unknown (node failed). */
export interface RecipientFacts {
  activated: boolean | null
  isContract: boolean | null
}
export interface RecipientCheck {
  to: string
  facts: RecipientFacts
  findings: SafetyFinding[]
  /** true when the sender's history was in the local cache (first-time / lookalike-of-past are reliable) */
  historyKnown: boolean
  /** W15: what the lookups said (blacklist status, public tags, contract facts) */
  intel?: RecipientIntel
}

import type { RecipientIntel } from './recipientIntel'
/** W6: USD prices by asset id: "_" = TRX, TRC20 contract, TRC10 id. A missing id means no price (never 0). */
export interface PriceResult {
  network: NetworkId
  prices: Record<string, number>
  /** ms epoch of the last successful fetch */
  time?: number
  /** testnets: tokens have no market value */
  unsupported?: boolean
  /** last refresh failed; `prices` is the older cache */
  stale?: boolean
  error?: string
}

// ---- W8 approvals (docs/decisions/0008-approvals.md) ----

export type ApprovalFlag = 'unlimited' | 'not-contract' | 'unknown-spender' | 'stale' | 'unlisted-token'
export type ApprovalRisk = 'ok' | 'low' | 'medium' | 'high'

export interface ApprovalRow {
  /** TRC20 contract */
  token: string
  symbol: string
  decimals: number | null
  spender: string
  /** own key or contact */
  label?: string
  spenderIsContract: boolean | null
  /** current allowance (raw integer string), null when the read failed */
  allowance: string | null
  unlimited: boolean
  /** newest approve in the history (0 when only added by hand) */
  lastTime: number
  lastTxid: string
  flags: ApprovalFlag[]
  risk: ApprovalRisk
}

// ---- W27 governance (docs/decisions/0025-governance.md) ----
export interface GovProposal {
  id: number
  proposer: string
  /** SR name (url) or contact label of the proposer, when known */
  proposerLabel?: string
  createTime: number
  expiration: number
  /** node state: PENDING | APPROVED | DISAPPROVED | CANCELED */
  state: string
  /** base58 addresses of the SRs that approved */
  approvals: string[]
  changes: { id: number; value: number }[]
}

export interface GovernanceResult {
  /** getchainparameters list (a missing value means 0) */
  params: { key: string; value?: number }[]
  proposals: GovProposal[]
  /** set when the proposal list could not be read (parameters still shown) */
  proposalsError?: string
  /** the selected address is a registered super representative */
  isSr: boolean
  readAt: number
}

export interface ApprovalsResult {
  rows: ApprovalRow[]
  /** pairs found in history that were not read because of the per-run cap */
  skipped: number
  /** the account's history cache has rows (false: sync history first) */
  historyKnown: boolean
  readAt: number
}

/** Last-known public state of one network (ADR 0048): display only, never an input of signing / estimates / policies. */
export interface StateCacheSlice {
  network: NetworkId
  /** per address: epoch ms of the successful read + the Balances it returned */
  balances: Record<string, { at: number; value: Balances }>
  srs?: { at: number; value: SR[] }
  /** mainnet only */
  prices?: { at: number; value: Record<string, number> }
}
