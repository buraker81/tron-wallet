// Dev-only fake API for previewing the UI in a browser. Never used inside Electron.
import { varintLen } from '../../shared/feeRun'
import { permissionHealth } from '../../shared/permissionHealth'
import { normalizeAbi } from '../../shared/abi'
import { BACKUP_SECTIONS, type BackupSectionId, type RestoreSelection } from '../../shared/types'
import type { Balances, BackupPreview, BackupSelection, MnemonicInfo, NetworkCheck, NetworkId, NodeConfig, NodeState, PublicKey, TokenConfig, TokenState, VaultStatus } from '../../shared/types'
import { DEFAULT_OPS } from '../../shared/operations'
import { DEFAULT_ANOMALY_PARAMS, capAnomalies, detectAnomalies, severityCounts } from '../../shared/anomaly'
import { advise } from '../../shared/advisor'
import { HistoryColumns, buildMergedSteps, counterpartiesSteps } from '../../shared/historyColumns'
import { runSync } from '../../shared/chunked'
import {
  DAY_MS, emptyPolicy, evaluate, requestChange, sanitizePolicy, settle,
  type Intent, type Policy, type PolicyState, type SpendRecord
} from '../../shared/policies'
import { toRawUnits } from '../../shared/units'
import { nextLabelNumber, numberedLabels } from '../../shared/fleet'
import { emptyUsage, profileError, profileId, type AutoProfile, type AutoProfileView, type AutoSweepState } from '../../shared/autoSweep'
import { runCheckup, type AccountFacts, type CheckupResult } from '../../shared/checkup'
import { computeReminders, sortReminders } from '../../shared/reminders'
import { changedStates, describeEval, evaluateAll, validateInvoice, type Invoice, type InvoiceInput, type InvoiceView, type Payment } from '../../shared/invoices'
import { addDays, localYmd, recurringReminders, validateInput, type RecurringInput, type RecurringTemplate } from '../../shared/recurring'
import { paramsFromChain, rankSRs, type RankedSr } from '../../shared/voteModel'
import { historyCsv } from '../../shared/historyCsv'
import { buildAccounting, neededDays } from '../../shared/accounting'
import { buildPortfolioSeries, lastDays, type DayPrices } from '../../shared/portfolioHistory'
import { dayStart } from '../../shared/priceHistory'
import { assessRecipient, looksLikeAddress } from '../../shared/sendSafety'
import type { RecipientIntel } from '../../shared/recipientIntel'
import { RENTAL_CONTRACTS, prepay, type RentalInfo, type RentalOrder, type RentalRates } from '../../shared/rental'
import type { Contact, ContactInput, ContactState, RecurringState } from '../../shared/types'
import { diffContacts, normalizeTags, parseContactsFile, selectable, type ImportRow } from '../../shared/contactsIo'
import { formatUnits, parseTxRef, type TxLookup } from '../../shared/txlookup'
import { ZERO_FEES } from '../../shared/txtypes'
import { applyFilters, cutSeries, dayList, feeBuckets, inRange, kindCounts, mergeFeeds, tokenSeries, totals } from '../../shared/historyData'

const MOCK_REWARD_PARAMS = [
  { key: 'getWitnessPayPerBlock', value: 8_000_000 },
  { key: 'getWitness127PayPerBlock', value: 128_000_000 },
  { key: 'getMaintenanceTimeInterval', value: 21_600_000 }
]
/** 130 SRs, votes falling from 3 bn; brokerage known for the top 60 (as the real backend), a few cheap ones. */
function mockSrs(): RankedSr[] {
  const names = ['Poloniex', 'Binance Staking', 'JustLend DAO', 'TRONLink', 'Ankr', 'HTX', 'BitTorrent', 'Sesameseed']
  return rankSRs(
    Array.from({ length: 130 }, (_, i) => ({
      address: i === 7 ? 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp' : `TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCs${String(i).padStart(3, '0')}`,
      name: names[i % 8] + (i >= 8 ? ` ${i}` : ''),
      votes: Math.round(3_000_000_000 - i * 19_000_000),
      brokerage: i < 60 ? [0.2, 0.2, 0.1, 0.0, 0.2, 0.5, 0.2, 1.0, 0.3, 0.2, 0.15, 0.2][i % 12] : undefined
    }))
  )
}

/** `?mock=empty`: a fresh install (no keys.json entries, no vault file, no seeds), to preview the first-run onboarding */
const EMPTY = typeof location !== 'undefined' && new URLSearchParams(location.search).get('mock') === 'empty'

const fileKeys: PublicKey[] = [
  { id: 1, address: 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy', source: 'file', canSign: true },
  { id: 2, address: 'TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA', source: 'file', canSign: true }
]
const SEED_VAULT_KEYS: PublicKey[] = [
  { id: 3, address: 'TT2RHcg9JRU3LFx8sPukc9UizBYF8D44U2', source: 'hd', canSign: true, label: 'multisig/0', hd: { mnemonicId: 'm1', index: 0, path: "m/44'/195'/0'/0/0" } },
  { id: 4, address: 'TQpzvGQ9Xzn2UfVTn9uvBRV9riqSjvZ1U7', source: 'hd', canSign: true, label: 'multisig/1', hd: { mnemonicId: 'm1', index: 1, path: "m/44'/195'/0'/0/1" } },
  { id: 5, address: 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp', source: 'watch', canSign: false, label: 'co-signer' }
]
/** `?mock=cached`: the saved last-known state is available at startup and the real balance reads are slow */
const CACHED = typeof location !== 'undefined' && new URLSearchParams(location.search).get('mock') === 'cached'

/** `?mock=many`: ~200 accounts (hd, random, watch-only, a few groups), vault unlocked, to exercise the account list at scale */
const MANY = typeof location !== 'undefined' && new URLSearchParams(location.search).get('mock') === 'many'
const manyKeys = (): PublicKey[] =>
  Array.from({ length: 196 }, (_, i): PublicKey => {
    const id = 100 + i
    const address = 'TManyAcct' + String(id).padStart(3, '0') + 'ABCDEFGHJKLMNPQRSTUVWXYZ23'.slice(0, 22)
    const watch = i % 7 === 3
    return {
      id,
      address,
      source: watch ? 'watch' : i % 5 === 0 ? 'random' : 'hd',
      canSign: !watch,
      label: i % 4 === 0 ? undefined : watch ? `watch ${i}` : `${['', 'treasury', 'payroll', 'hot'][i % 4]} ${i}`,
      hd: !watch && i % 5 !== 0 ? { mnemonicId: 'm1', index: 10 + i, path: `m/44'/195'/0'/0/${10 + i}` } : undefined,
      group: i % 11 === 0 ? 'cold' : i % 13 === 0 ? 'exchanges' : undefined
    }
  })
let vaultKeys: PublicKey[] = EMPTY ? [] : MANY ? [...SEED_VAULT_KEYS, ...manyKeys()] : SEED_VAULT_KEYS
const MOCK_BACKUP_COUNTS: Record<BackupSectionId, number> = { recurring: 2, invoices: 3, nfts: 1, tokens: 2, nodes: 2, policies: 2, groups: 3 }
/** time of the last backup export in this mock session (null = never), read by the checkup */
let mockLastBackup: number | null = null
let vault: VaultStatus = { exists: !EMPTY, unlocked: MANY, path: '/Users/you/projects/tron_wallet/vault.json', autoLockMinutes: 90 }
// nextIndex 4 with keys at /0 and /1 only: /2 and /3 show up as missing (removed) indexes
let seeds: MnemonicInfo[] = EMPTY ? [] : [{ id: 'm1', name: 'multisig', words: 12, hasPassphrase: false, nextIndex: 4, derived: 2, indexes: [0, 1], createdAt: Date.now() }]
/** derived / indexes always follow the current vault keys (deleting a key opens a gap) */
const seedView = (): MnemonicInfo[] =>
  seeds.map((s) => {
    const indexes = vaultKeys.filter((k) => k.hd?.mnemonicId === s.id).map((k) => k.hd!.index).sort((a, b) => a - b)
    return { ...s, derived: indexes.length, indexes }
  })
const listeners = new Set<() => void>()
const changed = () => listeners.forEach((l) => setTimeout(l, 0))
/** fake 65-byte signature: a pure function of address + message, so verify can "recover" the address */
const mockSignature = (address: string, message: string): string => {
  let h = 2166136261
  const src = address + '|' + message
  let out = ''
  for (let i = 0; out.length < 130; i++) {
    h = Math.imul(h ^ src.charCodeAt(i % src.length), 16777619) >>> 0
    out += h.toString(16).padStart(8, '0')
  }
  return '0x' + out.slice(0, 130)
}
const randAddr = () => 'T' + Array.from({ length: 33 }, () => '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[Math.floor(Math.random() * 58)]).join('')
const PHRASE = 'abandon ability able about above absent absorb abstract absurd abuse access accident'
const keys = () => [...(EMPTY ? [] : fileKeys), ...(vault.unlocked ? vaultKeys : [])]
const nextId = () => Math.max(...fileKeys.map((k) => k.id), ...vaultKeys.map((k) => k.id)) + 1
/** the fake device has two addresses (index 0 and 1; higher indexes repeat them) */
const MOCK_LEDGER = ['TKTX96CBxr5kvhjsDHcqoiPWZageGxoTW3', 'TCo75zcxTuWn5nnFqZUeK5socdVnG11f2T']

/** set (or clear with '') the group of every key matching `pick`, in both stores */
const mockRegroup = (pick: (k: PublicKey) => boolean, group: string) => {
  const set = (k: PublicKey): PublicKey => (pick(k) ? { ...k, group: group || undefined } : k)
  vaultKeys = vaultKeys.map(set)
  for (let i = 0; i < fileKeys.length; i++) fileKeys[i] = set(fileKeys[i])
  changed()
}

const addVaultKey = (k: Omit<PublicKey, 'id'>) => {
  const key = { ...k, id: nextId() }
  vaultKeys = [...vaultKeys, key]
  changed()
  return key
}

const USDT_BY_NET: Record<NetworkId, string> = {
  shasta: 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs',
  nile: 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf',
  mainnet: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
}
let tokenState: TokenState = {
  path: '/Users/you/projects/tron_wallet/tokens.json',
  tokens: [
    ...(Object.keys(USDT_BY_NET) as NetworkId[]).map((n): TokenConfig => ({
      id: `${n}:trc20:${USDT_BY_NET[n]}`, network: n, type: 'trc20', address: USDT_BY_NET[n], symbol: 'USDT', name: 'Tether USD', decimals: 6, builtin: true
    })),
    { id: 'shasta:trc20:TE6doBoThGLMmdQzRXLQaYvikbD5FZ2hti', network: 'shasta', type: 'trc20', address: 'TE6doBoThGLMmdQzRXLQaYvikbD5FZ2hti', symbol: 'KKUSDT', name: 'KKUSDT', decimals: 10 },
    { id: 'shasta:trc10:1000655', network: 'shasta', type: 'trc10', address: '1000655', symbol: 'JP007plato', name: 'JACKPOT007PLATO', decimals: 6 }
  ]
}
// candidates the mock "reads on chain" when added
const MOCK_CHAIN: Record<string, Omit<TokenConfig, 'id' | 'network'>> = {
  TDxz9RnLbKvZL1JwFDKgFEfbRFydMzNTBf: { type: 'trc20', address: 'TDxz9RnLbKvZL1JwFDKgFEfbRFydMzNTBf', symbol: 'MBB', name: 'MakerBB', decimals: 18 },
  '1000001': { type: 'trc10', address: '1000001', symbol: 'SEED', name: 'SEED', decimals: 0 }
}
const tokenBalances = (address: string, usdt: number) =>
  tokenState.tokens
    .filter((t) => t.network === network)
    .map((t) => ({
      id: t.id, address: t.address, symbol: t.symbol, type: t.type,
      balance: t.builtin ? usdt : address === fileKeys[0].address ? (t.type === 'trc10' ? 3_000_000 : 10_000) : 0
    }))

const bal = (address: string, trx: number, usdt: number, active = true): Balances => ({
  address,
  activated: active,
  trx,
  usdt,
  get tokens() {
    return tokenBalances(address, usdt)
  },
  energy: { used: 1200, limit: trx > 1000 ? 52000 : 0 },
  bandwidth: { used: 210, limit: 600 },
  frozen: trx > 1000 ? [{ type: 'ENERGY', amount: 2000 }, { type: 'BANDWIDTH', amount: 500 }] : [],
  unfreezing: trx > 1000 ? [{ amount: 100, expireAt: Date.now() + 86400e3 * 3 }] : [],
  tronPower: trx > 1000 ? 2500 : 0,
  votes: trx > 1000 ? [{ address: 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp', count: 1500 }] : [],
  delegatedOut: trx > 1000 ? { energy: 500, bandwidth: 0 } : { energy: 0, bandwidth: 0 },
  delegatedIn: trx === 12 ? { energy: 500, bandwidth: 0 } : { energy: 0, bandwidth: 0 }
})

const balances: Record<string, Balances> = {
  [fileKeys[0].address]: bal(fileKeys[0].address, 4821.553, 129.5),
  [fileKeys[1].address]: bal(fileKeys[1].address, 98.2, 0),
  [SEED_VAULT_KEYS[0].address]: bal(SEED_VAULT_KEYS[0].address, 12, 0),
  [SEED_VAULT_KEYS[1].address]: bal(SEED_VAULT_KEYS[1].address, 0, 0, false),
  [SEED_VAULT_KEYS[2].address]: bal(SEED_VAULT_KEYS[2].address, 310.4, 25)
}
if (MANY)
  manyKeys().forEach((k, i) => {
    // about a third are empty (a few of those inactive), the rest hold between 1 and ~5000 trx
    balances[k.address] = i % 3 === 1 ? bal(k.address, 0, 0, i % 9 !== 1) : bal(k.address, Math.round(((i * 7919) % 5000) * 100) / 100 + 1, i % 6 === 0 ? 12 : 0)
  })

let network: NetworkId = 'shasta'
let nodes: NodeState = {
  path: '/Users/you/projects/tron_wallet/nodes.json',
  envKey: false,
  selected: { shasta: 'trongrid-shasta', nile: 'trongrid-nile', mainnet: 'trongrid-mainnet' },
  nodes: [
    { id: 'trongrid-shasta', name: 'TronGrid Shasta', network: 'shasta', fullHost: 'https://api.shasta.trongrid.io', apiKey: 'a1b2c3d4-0000-1111-2222-333344445555', builtin: true },
    { id: 'local', name: 'local java-tron', network: 'shasta', fullHost: 'http://127.0.0.1:8090', apiKey: '' },
    // added under the wrong network: genesis check reports a mismatch (select it to see the notice bar)
    { id: 'misfiled', name: 'nile mirror', network: 'shasta', fullHost: 'https://nile.trongrid.io', apiKey: '' },
    { id: 'trongrid-nile', name: 'TronGrid Nile', network: 'nile', fullHost: 'https://nile.trongrid.io', apiKey: '', builtin: true },
    { id: 'trongrid-mainnet', name: 'TronGrid Mainnet', network: 'mainnet', fullHost: 'https://api.trongrid.io', apiKey: '', builtin: true }
  ]
}

/** genesis check by URL: a nile / shasta / api.trongrid.io host tells the real network, 127.0.0.1 is down */
const mockCheck = (n: NodeConfig): NetworkCheck => {
  if (n.fullHost.includes('127.0.0.1')) return { status: 'unknown', error: 'fetch failed (ECONNREFUSED)' }
  const actual: NetworkId | undefined = n.fullHost.includes('nile')
    ? 'nile'
    : n.fullHost.includes('shasta')
      ? 'shasta'
      : n.fullHost.includes('api.trongrid.io')
        ? 'mainnet'
        : undefined
  if (!actual) return { status: 'unknown', genesis: 'ab'.repeat(32), error: 'Genesis block does not match any known network' }
  return { status: actual === n.network ? 'ok' : 'mismatch', actual, genesis: '0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc' }
}
const LABEL: Record<NetworkId, string> = { shasta: 'Shasta', nile: 'Nile', mainnet: 'Mainnet' }

const abiLoaded = new Set<string>()
let diagTick = 0
const wait = <T>(v: T, ms = 150) => new Promise<T>((r) => setTimeout(() => r(v), ms))
const mockMultisig = (opts?: any) => {
  const txid = Math.random().toString(16).slice(2).padEnd(64, 'b')
  const json = JSON.stringify({ mock: true, txID: txid, txid, signed: [fileKeys[0].address], note: opts?.note, exp: Date.now() + 3600e3 })
  inboxSeed().unshift({ tx: JSON.parse(json), created: Date.now(), source: 'run' })
  return wait({ txid, ok: false, message: 'signed 1/2, needs more signatures', pending: { json, txid, weight: 1, threshold: 2 } }, 400)
}
// W16 inbox mock: stored as mock txs, items derived on every list so signing updates progress
let inboxTxs: { tx: any; created: number; source: string; label?: string }[] | undefined
const inboxSeed = () =>
  (inboxTxs ??= [
    { tx: { mock: true, txID: 'a1'.repeat(32), txid: 'a1'.repeat(32), raw_data: { mock: true }, raw_data_hex: '0a02a1', owner: fileKeys[0].address, to: 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp', amount: '120 trx', exp: Date.now() + 5 * 3600e3, signed: [fileKeys[0].address] }, created: Date.now() - 3600e3, source: 'run', label: 'TransferContract · to address TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp, amount 120 trx' },
    { tx: { mock: true, txID: 'b2'.repeat(32), txid: 'b2'.repeat(32), raw_data: { mock: true }, raw_data_hex: '0a02b2', owner: fileKeys[0].address, to: 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp', amount: '5000 trx', exp: Date.now() + 40 * 60e3, signed: ['TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp'] }, created: Date.now() - 7200e3, source: 'import', label: 'TransferContract · from a co-signer file' },
    { tx: { mock: true, txID: 'c3'.repeat(32), txid: 'c3'.repeat(32), raw_data: { mock: true }, raw_data_hex: '0a02c3', owner: fileKeys[0].address, to: fileKeys[1].address, amount: '1 trx', exp: Date.now() - 3600e3, signed: [fileKeys[0].address] }, created: Date.now() - 86400e3, source: 'envelope', label: 'TransferContract · old test' }
  ])
const inboxItem = (e: { tx: any; created: number; source: string; label?: string }) => {
  const sm: any = summarize(JSON.stringify(e.tx))
  const weight = sm.offline ? undefined : sm.weight
  const expired = e.tx.exp <= Date.now()
  return {
    network, txid: e.tx.txID, json: JSON.stringify(e.tx), owner: sm.owner, kind: sm.contractType,
    label: e.label ?? `${sm.contractType} · ${e.tx.amount}`, permissionId: sm.permissionId, permissionName: sm.permissionName,
    threshold: sm.threshold, weight, signers: e.tx.signed, keys: sm.keys, expiration: e.tx.exp, created: e.created, updated: Date.now(),
    source: e.source, note: e.tx.note, state: expired ? 'expired' : weight !== undefined && weight >= sm.threshold ? 'ready' : 'pending'
  }
}
const OFFLINE_MSG = 'Offline mode is on: no network requests are made. Turn it off to use this feature.'
let offlineOn = false
const unwrapMock = (json: string) => {
  const m = JSON.parse(json)
  return m.type === 'tron-wallet-tx' ? m.tx : m
}
const summarize = (json: string) => {
  const m = unwrapMock(json)
  if (!m.mock) throw new Error('raw_data does not match raw_data_hex / txID (tampered or corrupted transaction)')
  const permKeys = [fileKeys[0].address, vaultKeys[0].address, 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp']
  if (offlineOn) {
    return {
      txid: m.txid, network, owner: m.owner ?? fileKeys[0].address, contractType: 'TransferContract',
      params: [['to address', m.to ?? fileKeys[1].address], ['amount', m.amount ?? '25 trx']], permissionId: 0, permissionName: '',
      note: m.note, expiration: m.exp, expired: m.exp <= Date.now(), signatures: m.signed.length, approved: m.signed,
      weight: 0, threshold: 0, keys: [], status: 'OFFLINE', offline: true,
      statusMessage: 'offline mode: permission and signature weight are checked when the transaction is imported online'
    }
  }
  return {
    txid: m.txid, network, owner: m.owner ?? fileKeys[0].address, contractType: 'TransferContract',
    params: [['to address', m.to ?? fileKeys[1].address], ['amount', m.amount ?? '25 trx']], permissionId: 2, permissionName: 'treasury',
    note: m.note, expiration: m.exp, expired: m.exp <= Date.now(), signatures: m.signed.length, approved: m.signed,
    weight: m.signed.length, threshold: 2, keys: permKeys.map((address) => ({ address, weight: 1 })),
    status: m.signed.length >= 2 ? 'ENOUGH_PERMISSION' : 'NOT_ENOUGH_PERMISSION'
  }
}
const ledgerListeners = new Set<(p: { active: boolean; text: string }) => void>()
/** fake device: signing with a ledger key shows "confirm on device" for a moment */
const mockLedgerSign = async (ids: unknown[], what = 'transaction') => {
  const l = vaultKeys.some((k) => k.source === 'ledger' && ids.includes(k.id))
  if (!l) return
  ledgerListeners.forEach((cb) => cb({ active: true, text: `confirm the ${what} on your ledger` }))
  await wait(null, 2500)
  ledgerListeners.forEach((cb) => cb({ active: false, text: '' }))
}
const tx = async (...args: any[]) => {
  const opts = args[args.length - 1]
  await mockLedgerSign([args[0], ...(opts?.signers ?? [])])
  return opts?.signers ? mockMultisig(opts) : plainTx()
}
// ---- ADR 0049: address groups. Transfers touching a group member move mock balances and always succeed ----
const fleetAddrs = new Set<string>()
/** what a member burns for one USDT transfer in the mock (64,895 energy at 100 sun) */
const FLEET_TOKEN_FEE = 6.4895
const FLEET_TOKEN_ENERGY = 64_895
/** ADR 0050: energy per TRX of stake for group lending in the mock (kept high so #1's stake covers a few members) */
const FLEET_ENERGY_PER_TRX = 100
const fleetEnergy: Record<string, number> = {}
/** free daily bandwidth left per member (600 a day, nothing staked): like the chain, a tx the rest can't cover burns
 * its whole size at 1,000 sun a byte, and its size grows with the amount (varint) */
const fleetFreeBw: Record<string, number> = {}
const fleetBytes = (asset: 'trx' | string, amount: number) => (asset === 'trx' ? 263 + varintLen(Math.round(amount * 1e6)) : 345)
/** bandwidth fee of a member's tx right now (TRX) */
const fleetBwFee = (from: string, bytes: number) => ((fleetFreeBw[from] ?? 600) >= bytes ? 0 : bytes / 1000)
const fleetUseBw = (from: string, bytes: number) => {
  if ((fleetFreeBw[from] ?? 600) >= bytes) fleetFreeBw[from] = (fleetFreeBw[from] ?? 600) - bytes
}
const okTx = (c = 'e') => wait({ txid: Math.random().toString(16).slice(2).padEnd(64, c), ok: true }, 250)
const failTx = (message: string) => wait({ txid: Math.random().toString(16).slice(2).padEnd(64, '0'), ok: false, message }, 250)
/** delegate / undelegate / activate toward a group member move mock state; anything else is the generic tx */
const fleetResource = (kind: 'delegate' | 'undelegate' | 'activate', id: number, to: string, amount = 0, resource = 'ENERGY'): Promise<any> | undefined => {
  if (!fleetAddrs.has(to)) return undefined
  const b = balances[to] ?? bal(to, 0, 0, false)
  if (kind === 'activate') {
    if (b.activated) return failTx('CONTRACT_VALIDATE_ERROR: Account has existed')
    const p = balances[addrOf(id)]
    if (p) balances[addrOf(id)] = bal(p.address, Math.round((p.trx - 1) * 1e6) / 1e6, p.usdt ?? 0, true)
    balances[to] = bal(to, b.trx, b.usdt ?? 0, true)
    return okTx('d')
  }
  if (!b.activated) return failTx('CONTRACT_VALIDATE_ERROR: Account does not exist')
  if (resource === 'ENERGY') fleetEnergy[to] = Math.max(0, (fleetEnergy[to] ?? 0) + (kind === 'delegate' ? 1 : -1) * amount * FLEET_ENERGY_PER_TRX)
  return okTx('d')
}
const addrOf = (id: number) => keys().find((k) => k.id === id)?.address ?? ''
const setBal = (a: string, trx: number, usdt: number) => (balances[a] = bal(a, Math.round(trx * 1e6) / 1e6, Math.round(usdt * 1e6) / 1e6, true))
const fleetTx = (id: number, to: string, asset: 'trx' | string, amount: number): Promise<any> | undefined => {
  const from = addrOf(id)
  if (!fleetAddrs.has(from) && !fleetAddrs.has(to)) return undefined
  const a = balances[from] ?? bal(from, 0, 0, false)
  const b = balances[to] ?? bal(to, 0, 0, false)
  const isUsdt = asset !== 'trx' && !!tokenState.tokens.find((t) => t.id === asset && t.builtin)
  const member = fleetAddrs.has(from)
  const bytes = fleetBytes(asset, amount)
  const bwFee = member ? fleetBwFee(from, bytes) : 0
  if (asset === 'trx') {
    if (amount + bwFee > a.trx + 1e-9) return wait({ txid: Math.random().toString(16).slice(2).padEnd(64, 'b'), ok: false, message: 'CONTRACT_VALIDATE_ERROR: balance is not sufficient' }, 300)
    if (member) fleetUseBw(from, bytes)
    setBal(from, a.trx - amount - bwFee - (b.activated ? 0 : 1.1), a.usdt ?? 0)
    setBal(to, b.trx + amount, b.usdt ?? 0)
  } else if (isUsdt) {
    // lent energy (ADR 0050) pays first; otherwise the member burns TRX
    const lent = (fleetEnergy[from] ?? 0) >= FLEET_TOKEN_ENERGY
    if (amount > (a.usdt ?? 0) || (member && a.trx < (lent ? 0 : FLEET_TOKEN_FEE) + bwFee)) return wait({ txid: Math.random().toString(16).slice(2).padEnd(64, 'c'), ok: false, message: 'Out of energy: not enough trx for the fee' }, 300)
    if (lent) fleetEnergy[from] -= FLEET_TOKEN_ENERGY
    if (member) fleetUseBw(from, bytes)
    setBal(from, a.trx - (member && !lent ? FLEET_TOKEN_FEE : 0) - bwFee, (a.usdt ?? 0) - amount)
    balances[to] = bal(to, b.trx, (b.usdt ?? 0) + amount, b.activated)
  }
  return wait({ txid: Math.random().toString(16).slice(2).padEnd(64, 'f'), ok: true }, 250)
}
const plainTx = () => wait({ txid: Math.random().toString(16).slice(2).padEnd(64, 'a'), ok: Math.random() > 0.3, message: 'CONTRACT_VALIDATE_ERROR: balance is not sufficient' }, 400)


// ---- W32: spending policies (same pure rules as main; account #1 has a 100 TRX per day limit) ----
const mockPolicies: Record<string, PolicyState> = {
  [fileKeys[0].address]: { current: { ...emptyPolicy(), dailyMax: { TRX: '100' }, confirmAbove: { TRX: '50' } } }
}
const mockSpent: Record<string, SpendRecord[]> = {}
const mockPolicyUnits = () => [
  { unit: 'TRX', symbol: 'TRX', decimals: 6 },
  ...tokenState.tokens.filter((t) => t.network === network).map((t) => ({ unit: `${t.type}:${t.address}`, symbol: t.symbol, decimals: t.decimals }))
]
// ---- W37: energy rental (mainnet only, like main; same pure prepayment formula) ----
const mockRentalRates: RentalRates = {
  rentalRate: '4575020255', stableRate: '4960544818', feeRatio: '80000000000000', minFee: '20000000', liquidateThreshold: '0', paused: false
}
const MOCK_ENERGY_PER_TRX = 9.52
let mockRentalOrders: RentalOrder[] = []
const mockRentValueSun = (args: any[]) => prepay(BigInt(args[1]), Number(args[2]) * 86400, mockRentalRates).callValue
const mockPolicyIntent = (action: string, args: any[]): Intent => {
  if (action === 'rentEnergy') {
    return { moves: [{ kind: 'call', unit: 'TRX', symbol: 'TRX', decimals: 6, raw: mockRentValueSun(args), to: RENTAL_CONTRACTS.mainnet }] }
  }
  if (action === 'sendTrx') return { moves: [{ kind: 'trx', unit: 'TRX', symbol: 'TRX', decimals: 6, raw: toRawUnits(args[1], 6), to: args[0] }] }
  if (action === 'sendToken') {
    const t = tokenState.tokens.find((x) => x.id === args[0])
    if (t) return { moves: [{ kind: t.type, unit: `${t.type}:${t.address}`, symbol: t.symbol, decimals: t.decimals, raw: toRawUnits(args[2], t.decimals), to: args[1] }] }
  }
  return { moves: [] }
}
const mockPolicyVerdict = (id: number, action: string, args: any[]) => {
  const owner = [...fileKeys, ...vaultKeys].find((k) => k.id === id)?.address ?? ''
  const intent = mockPolicyIntent(action, args)
  const st = mockPolicies[owner] && settle(mockPolicies[owner], Date.now())
  if (st) mockPolicies[owner] = st
  if (!st || !intent.moves.length) return { owner, intent, active: false, block: [], confirm: [] }
  const own = [...fileKeys, ...vaultKeys].filter((k) => k.canSign).map((k) => k.address)
  const contacts = mockContactsFor().map((c) => ({ address: c.address, addedAt: Date.now() - 1000 * 3_600_000 }))
  const v = evaluate(st.current, intent, { now: Date.now(), spent: mockSpent[owner] ?? [], own, contacts })
  return { owner, intent, active: true, ...v }
}
/** reject like main does, record the spend when the tx went through */
const policyGated = <T extends { ok?: boolean }>(action: string, id: number, args: any[], run: () => Promise<T>): Promise<T> => {
  const v = mockPolicyVerdict(id, action, args)
  if (v.block.length) return Promise.reject(new Error(`Spending policy blocks this transaction: ${v.block.map((r) => r.message).join('; ')}`))
  return run().then((r) => {
    if (r.ok) {
      for (const m of v.intent.moves) if (m.raw !== null) (mockSpent[v.owner] ??= []).push({ unit: m.unit, raw: m.raw.toString(), at: Date.now() })
    }
    return r
  })
}
const mockPolicyStatus = (address: string) => {
  const units = mockPolicyUnits()
  const state = (mockPolicies[address] = settle(mockPolicies[address] ?? { current: emptyPolicy() }, Date.now()))
  const totals = new Map<string, bigint>()
  for (const r of mockSpent[address] ?? []) if (r.at > Date.now() - DAY_MS) totals.set(r.unit, (totals.get(r.unit) ?? 0n) + BigInt(r.raw))
  const spent24h = [...totals].map(([unit, raw]) => ({ unit, symbol: units.find((u) => u.unit === unit)?.symbol ?? unit, decimals: units.find((u) => u.unit === unit)?.decimals ?? 0, raw: raw.toString() }))
  return { address, network, locked: !vault.unlocked, vaultExists: vault.exists, state, spent24h, units }
}

// ---- mock history: ~140 txs over ~100 days, deterministic ----
const ME = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const USDT = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
let seed = 7
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
const base = (over: Record<string, unknown>) => ({
  txid: Math.floor(rnd() * 1e16).toString(16).padStart(16, '0').repeat(4),
  direction: 'out', sign: 0, result: 'SUCCESS', paidByMe: true,
  feeTrx: 0, energy: 0, bandwidth: 267, ...over,
  fees: { bandwidth: 0, energy: 0, activation: 0, memo: 0, multisig: 0, permission: 0, other: 0, ...((over.fees as object) ?? {}) }
})
const others = ['TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA', 'TT2RHcg9JRU3LFx8sPukc9UizBYF8D44U2', 'TGNzrfuE14gMxBNwNVdzwFaMLHbm16rrKd']
const mockAll: any[] = []
const mockTrc20: any[] = []
for (let i = 0; i < 140; i++) {
  const time = Date.now() - Math.floor(rnd() * 100 * 864e5)
  const r = rnd()
  const cp = others[Math.floor(rnd() * 3)]
  if (r < 0.35) {
    const out = rnd() < 0.55
    const v = Math.round(rnd() * 400 * 100) / 100
    const burn = out && rnd() < 0.3 ? 0.267 : 0
    const activate = out && rnd() < 0.15
    const memo = out && rnd() < 0.12
    const fee = burn + (activate ? 1.1 : 0) + (memo ? 1 : 0)
    mockAll.push(base({ time, type: 'Transfer', kind: activate ? 'account-create' : 'transfer', createdAccount: activate, direction: out ? 'out' : 'in', sign: out ? -1 : 1, value: v, unit: 'trx', amount: v + ' trx', counterparty: cp, paidByMe: out, feeTrx: fee, note: memo ? 'invoice ' + i : undefined, fees: { bandwidth: activate ? 0 : burn, activation: activate ? 1.1 : 0, memo: memo ? 1 : 0 } }))
  } else if (r < 0.6) {
    const out = rnd() < 0.5
    const v = Math.round(rnd() * 120 * 100) / 100
    const txid = Math.floor(rnd() * 1e16).toString(16).padStart(16, '0').repeat(4)
    const t20 = base({ txid, time, type: 'USDT transfer', kind: 'trc20', direction: out ? 'out' : 'in', sign: out ? -1 : 1, value: v, unit: 'usdt', amount: v + ' usdt', counterparty: cp, paidByMe: out, isUsdt: true, tokenContract: USDT, bandwidth: 0 })
    mockTrc20.push(t20)
    if (out) {
      const fail = rnd() < 0.06
      const ef = Math.round((fail ? 6.2 : rnd() < 0.5 ? 1.3 + rnd() * 2 : 0) * 1e4) / 1e4
      mockAll.push(base({ txid, time, type: 'TriggerSmart', kind: 'contract-call', counterparty: USDT, amount: 'token transfer', feeTrx: ef, fees: { energy: ef }, energy: fail ? 62000 : 13045 + Math.floor(rnd() * 20000), bandwidth: 345, result: fail ? 'OUT_OF_ENERGY' : 'SUCCESS' }))
      if (fail) mockTrc20.pop()
    }
  } else if (r < 0.7) {
    mockAll.push(base({ time, type: rnd() < 0.7 ? 'FreezeBalanceV2' : 'UnfreezeBalanceV2', kind: 'stake', value: 100 * Math.ceil(rnd() * 10), unit: 'trx', amount: 'stake' }))
  } else if (r < 0.78) {
    mockAll.push(base({ time, type: 'VoteWitness', kind: 'vote', value: 1500, unit: 'votes', amount: '1500 votes' }))
  } else if (r < 0.84) {
    const v = 100 * Math.ceil(rnd() * 5)
    const un = rnd() < 0.35
    mockAll.push(base({ time, type: un ? 'UnDelegateResource' : 'DelegateResource', kind: un ? 'undelegate' : 'delegate', value: v, unit: 'trx', amount: v + ' trx energy', counterparty: cp }))
  } else if (r < 0.88) {
    mockAll.push(base({ time, type: 'WithdrawBalance', kind: 'claim', amount: 'claim' }))
  } else if (r < 0.9) {
    mockAll.push(base({ time, type: 'AccountPermissionUpdate', kind: 'permission', feeTrx: 101, signature: 2, fees: { permission: 100, multisig: 1 }, bandwidth: 366 }))
  } else if (r < 0.93) {
    mockTrc20.push(base({ time, type: 'USDT transfer', kind: 'trc20', direction: 'in', sign: 1, value: 0.001, unit: 'usdt', amount: '0.001 usdt', counterparty: 'TPhishy1111111111111111111111111bb', paidByMe: false, isUsdt: false, tokenContract: 'TFakeUSDTcontract111111111111111aa', bandwidth: 0 }))
  } else {
    mockAll.push(base({ time, type: 'VoteWitness', kind: 'vote', direction: 'in', counterparty: cp, paidByMe: false, value: 20, unit: 'votes', amount: '20 votes' }))
  }
}
// a second listed token (KKUSDT, 10 decimals): ~25 transfers, sends paired with their contract call (fees)
const KKUSDT = 'TE6doBoThGLMmdQzRXLQaYvikbD5FZ2hti'
for (let i = 0; i < 25; i++) {
  const time = Date.now() - Math.floor(rnd() * 95 * 864e5)
  const out = rnd() < 0.45
  const v = Math.round(rnd() * 900 * 1e4) / 1e4
  const cp = others[Math.floor(rnd() * 3)]
  const txid = Math.floor(rnd() * 1e16).toString(16).padStart(16, '0').repeat(4)
  mockTrc20.push(base({ txid, time, type: 'KKUSDT transfer', kind: 'trc20', direction: out ? 'out' : 'in', sign: out ? -1 : 1, value: v, unit: 'kkusdt', amount: v + ' kkusdt', counterparty: cp, paidByMe: out, isUsdt: false, tokenContract: KKUSDT, bandwidth: 0 }))
  if (out) mockAll.push(base({ txid, time, type: 'TriggerSmart', kind: 'contract-call', counterparty: KKUSDT, amount: 'token transfer', feeTrx: 0, energy: 14650, bandwidth: 345 }))
}
for (const x of mockAll) if (x.type === 'UnfreezeBalanceV2') x.kind = 'unstake'
// anomaly showcase: a lookalike of others[0] (poisoning), a sweep right after an arrival, an unlimited approval,
// incoming USDT transfers whose sender fees are known (receipt)
{
  const t = Date.now() - 3 * 864e5
  const fake = others[0].slice(0, 4) + 'Zz9QxWv8Rk2Lm5Np7Bt3Hj6Cde' + others[0].slice(-4)
  mockAll.push(base({ time: t, type: 'Transfer', kind: 'transfer', direction: 'in', sign: 1, value: 0.000001, unit: 'trx', amount: '0.000001 trx', counterparty: fake, paidByMe: false, feeTrx: 0.268, fees: { bandwidth: 0.268 } }))
  mockAll.push(base({ time: t + 3600e3, type: 'Transfer', kind: 'transfer', direction: 'out', sign: -1, value: 250, unit: 'trx', amount: '250 trx', counterparty: fake }))
  mockAll.push(base({ time: t - 864e5, type: 'Transfer', kind: 'transfer', direction: 'in', sign: 1, value: 500, unit: 'trx', amount: '500 trx', counterparty: others[2], paidByMe: false }))
  mockAll.push(base({ time: t - 864e5 + 40e3, type: 'Transfer', kind: 'transfer', direction: 'out', sign: -1, value: 499, unit: 'trx', amount: '499 trx', counterparty: 'TSweepBotXXXXXXXXXXXXXXXXXXXXXXXXx' }))
  mockAll.push(base({ time: t - 2 * 864e5, type: 'TriggerSmart', kind: 'contract-call', counterparty: USDT, amount: 'approve unlimited', method: '095ea7b3', tokenContract: USDT, approval: { spender: 'TSpenderUnknown1111111111111111111x', unlimited: true, amount: '115792089237316195423570985008687907853269984665640564039457584007913129639935' }, feeTrx: 0, energy: 22000, bandwidth: 313 }))
  // W18: incoming USDT from a blacklisted sender (same address as MOCK_BLACKLISTED, defined further down)
  mockTrc20.push(base({ time: t - 3600e3, type: 'USDT transfer', kind: 'trc20', direction: 'in', sign: 1, value: 75, unit: 'usdt', amount: '75 usdt', counterparty: 'TBad' + 'B'.repeat(30), paidByMe: false, isUsdt: true, tokenContract: USDT, bandwidth: 0 }))
  for (const x of mockTrc20) if (x.direction === 'in' && rnd() < 0.7) Object.assign(x, { receipt: true, feeTrx: 13.39, fees: { ...x.fees, energy: 13.0455, bandwidth: 0.345 }, energy: 64285, bandwidth: 345 })
  // deposit fee summary: USDT deposits from many senders (more than the top list), some paid with staked energy
  // (nothing burned), a few to-a-new-holder sized, some without a receipt yet; TRX deposits burning bandwidth
  const payers = Array.from({ length: 19 }, (_, i) => `TDep${String(i).padStart(2, '0')}${'d'.repeat(28)}`)
  for (let i = 0; i < 46; i++) {
    const time = Date.now() - Math.floor(rnd() * 80 * 864e5)
    const from = payers[Math.floor(rnd() * rnd() * payers.length)]
    const v = Math.round(rnd() * 400 * 100) / 100 + 5
    const r = rnd()
    const known = r < 0.85
    const fee = r < 0.2 ? 0 : r < 0.3 ? 27.3285 : 13.39
    mockTrc20.push(base({
      time, type: 'USDT transfer', kind: 'trc20', direction: 'in', sign: 1, value: v, unit: 'usdt', amount: `${v} usdt`,
      counterparty: from, paidByMe: false, isUsdt: true, tokenContract: USDT, bandwidth: 0,
      ...(known ? { receipt: true, feeTrx: fee, fees: { ...ZERO_FEES, energy: Math.max(0, fee - 0.345), bandwidth: fee ? 0.345 : 0 }, energy: fee > 20 ? 130285 : 64285, bandwidth: 345 } : {})
    }))
  }
  for (let i = 0; i < 12; i++) {
    const time = Date.now() - Math.floor(rnd() * 60 * 864e5)
    const v = Math.round(rnd() * 300) + 10
    const burn = rnd() < 0.6
    mockAll.push(base({ time, type: 'Transfer', kind: 'transfer', direction: 'in', sign: 1, value: v, unit: 'trx', amount: `${v} trx`, counterparty: payers[i % 5], paidByMe: false, feeTrx: burn ? 0.268 : 0, fees: { ...ZERO_FEES, bandwidth: burn ? 0.268 : 0 }, bandwidth: 268 }))
  }
}
mockAll.sort((a, b) => b.time - a.time)
const mockAnomalies = (params?: any) =>
  detectAnomalies(
    mergeFeeds(mockAll, mockTrc20),
    { own: [...fileKeys, ...vaultKeys].map((k) => k.address), listed: [{ contract: USDT, symbol: 'USDT' }], blacklisted: [MOCK_BLACKLISTED] },
    { ...DEFAULT_ANOMALY_PARAMS, ...params }
  )
mockTrc20.sort((a, b) => b.time - a.time)
// daily TRX balance for ~1000 days ending at the current mock balance
const mockDaily: { day: string; trx: number }[] = []
{
  let bal = 4821.553
  for (let i = 0; i < 1000; i++) {
    mockDaily.unshift({ day: new Date(Date.now() - i * 864e5).toISOString().slice(0, 10), trx: Math.round(bal * 1e6) / 1e6 })
    bal = Math.max(0, bal - (rnd() - 0.45) * 60)
  }
}
void ME

let liveTimer: any
let liveOn = false
let liveBlock = 70490000
const liveListeners = { status: new Set<(s: any) => void>(), activity: new Set<(h: any[]) => void>() }
function liveTick() {
  if (!liveOn) return
  liveBlock++
  liveListeners.status.forEach((cb) => cb({ enabled: true, ok: true, block: liveBlock, network }))
  if (liveBlock % 3 === 0) {
    const inbound = liveBlock % 2 === 0
    const usdt = liveBlock % 9 === 0
    const hit = {
      network, block: liveBlock, time: Date.now(), txid: Math.random().toString(16).slice(2).padEnd(64, 'c'),
      type: usdt ? 'TriggerSmart' : 'Transfer', address: fileKeys[inbound ? 1 : 0].address, direction: inbound ? 'in' : 'out',
      counterparty: inbound ? fileKeys[0].address : 'TGNzrfuE14gMxBNwNVdzwFaMLHbm16rrKd', amount: usdt ? 25 : 12.5, unit: usdt ? 'usdt' : 'trx', result: 'SUCCESS'
    }
    liveListeners.activity.forEach((cb) => cb([hit]))
  }
  // W6: every 4th block a simulated alert (the real ones come from main/alerts.ts)
  if (liveBlock % 4 === 0) mockAlert(liveBlock)
}

// ---- W6: live alerts + prices ----
let alertSettings: any = { rules: {}, quiet: false }
const alertListeners = { alert: new Set<(a: any[]) => void>(), open: new Set<(a: any) => void>() }
const ALERT_SAMPLES = [
  { rule: 'poisoning', severity: 'high', message: 'TNPeXXXXXXXXXXXXXXXXXXXXXXXXYqeL imitates TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL (same first 3 / last 4 characters)' },
  { rule: 'external-out', severity: 'high', message: '2,500 usdt sent to TGNzrfuE14gMxBNwNVdzwFaMLHbm16rrKd; this app did not send it (another wallet, a bot, or a leaked key)' },
  { rule: 'dust', severity: 'low', message: '0.000001 trx from TPhishy1111111111111111111111111bb, an address you never sent to' }
]
function mockAlert(block: number) {
  const sample = ALERT_SAMPLES[(block / 4) % ALERT_SAMPLES.length | 0]
  if (alertSettings.rules[sample.rule] === false) return
  const a = { ...sample, key: `mock${block}:${sample.rule}`, network, txid: `${block}`.padEnd(64, 'e'), address: fileKeys[0].address, time: Date.now() }
  alertListeners.alert.forEach((cb) => cb([a]))
}
const MOCK_PRICES: Record<string, number> = { _: 0.2691, [USDT_BY_NET.mainnet]: 0.9993 }

// ---- W4: contacts + recipient check (mirrors main/safety.ts with fake chain facts) ----
let contactState: ContactState = {
  path: '/Users/you/projects/tron_wallet/contacts.json',
  contacts: [{ id: 'c_demo', label: 'exchange', address: 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL', network: 'any', note: 'deposit address', tags: ['exchange'] }]
}
// governance tab (W27): a small chain parameter list and proposals in every state
const MOCK_CHAIN_PARAMS: { key: string; value?: number }[] = [
  { key: 'getMaintenanceTimeInterval', value: 21_600_000 },
  { key: 'getCreateAccountFee', value: 100_000 },
  { key: 'getTransactionFee', value: 1000 },
  { key: 'getCreateNewAccountFeeInSystemContract', value: 1_000_000 },
  { key: 'getEnergyFee', value: 100 },
  { key: 'getAllowMultiSign', value: 1 },
  { key: 'getUpdateAccountPermissionFee', value: 100_000_000 },
  { key: 'getMultiSignFee', value: 1_000_000 },
  { key: 'getTotalEnergyLimit', value: 180_000_000_000 },
  { key: 'getTotalEnergyAverageUsage', value: 34_641 },
  { key: 'getMaxFeeLimit', value: 15_000_000_000 },
  { key: 'getFreeNetLimit', value: 600 },
  { key: 'getTotalNetLimit', value: 43_200_000_000 },
  { key: 'getMemoFee', value: 1_000_000 },
  { key: 'getUnfreezeDelayDays', value: 14 },
  { key: 'getAllowDynamicEnergy', value: 1 },
  { key: 'getMaxDelegateLockPeriod', value: 864_000 },
  { key: 'getProposalExpireTime', value: 259_200_000 },
  { key: 'getAllowTvmOsaka' },
  { key: 'getFutureParameter', value: 7 }
]
const mockGovernance = () => {
  const now = Date.now()
  const day = 86_400_000
  const sr = (i: number) => `TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCs${String(i).padStart(3, '0')}`
  const names = ['Poloniex', 'Binance Staking', 'JustLend DAO', 'TRONLink']
  const mk = (id: number, ageDays: number, state: string, nApprovals: number, changes: { id: number; value: number }[], by = id % 4) => ({
    id,
    proposer: sr(by),
    proposerLabel: names[by],
    createTime: now - ageDays * day,
    expiration: now - ageDays * day + 3 * day,
    state,
    approvals: Array.from({ length: nApprovals }, (_, i) => sr(i)),
    changes
  })
  const proposals = [
    mk(60, 1, 'PENDING', 11, [{ id: 3, value: 1100 }]),
    mk(59, 2.5, 'PENDING', 4, [{ id: 68, value: 500_000 }, { id: 200, value: 1 }]),
    mk(58, 5, 'PENDING', 6, [{ id: 11, value: 210 }]),
    mk(57, 9, 'APPROVED', 21, [{ id: 3, value: 1000 }, { id: 61, value: 600 }]),
    mk(56, 20, 'APPROVED', 20, [{ id: 78, value: 864_000 }]),
    mk(55, 30, 'DISAPPROVED', 0, [{ id: 22, value: 50_000_000 }]),
    mk(54, 45, 'APPROVED', 23, [{ id: 11, value: 100 }, { id: 23, value: 1_000_000 }]),
    mk(53, 80, 'CANCELED', 3, [{ id: 70, value: 7 }]),
    mk(52, 6, 'PENDING', 9, [{ id: 22, value: 120_000_000 }])
  ]
  return { params: MOCK_CHAIN_PARAMS, proposals, isSr: false, readAt: now }
}
// open allowances of the mock account (W8 approvals tab)
const MAX_UINT = (2n ** 256n - 1n).toString()
const mockApprovals = [
  { token: 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs', symbol: 'USDT', spender: 'TKcEU8ekq2ZoFzLSGFYCUY6aocJBX9X31b', isContract: true, allowance: MAX_UINT, lastTime: Date.now() - 12 * 86_400_000 },
  { token: 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs', symbol: 'USDT', spender: 'TWd4WrZ9wn84f5x1hZhL4DHvk738ns5jwb', isContract: false, allowance: '250000000', lastTime: Date.now() - 40 * 86_400_000 },
  { token: 'TE6doBoThGLMmdQzRXLQaYvikbD5FZ2hti', symbol: 'KKUSDT', spender: 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL', isContract: true, allowance: '1500000', lastTime: Date.now() - 150 * 86_400_000 },
  { token: 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs', symbol: 'USDT', spender: 'TMuA6YqfCeX8EhbfYEg5y7S4DqzSJireY9', isContract: true, allowance: '0', lastTime: Date.now() - 200 * 86_400_000 }
]
/** addresses "paid before" in the mock history */
const MOCK_PAST = ['TWd4WrZ9wn84f5x1hZhL4DHvk738ns5jwb']
const mockContactsFor = () => contactState.contacts.filter((c) => c.network === 'any' || c.network === network)
/** W15 mock addresses (type one of them in a send form): blacklisted USDT recipient, scam-tagged, exchange-labelled */
export const MOCK_BLACKLISTED = 'TBad' + 'B'.repeat(30)
export const MOCK_SCAM = 'TScam' + 'C'.repeat(29)
export const MOCK_EXCHANGE = 'TExch' + 'E'.repeat(29)
let mockPublicLabels = false
const mockIntel = (to: string, kind: string, token: string | undefined): RecipientIntel => {
  const intel: RecipientIntel = {}
  if (kind === 'token' && token) intel.blacklisted = to === MOCK_BLACKLISTED
  if (kind === 'token' && token) intel.symbol = 'USDT'
  if (mockPublicLabels && network === 'mainnet') {
    const none = { redTag: '', greyTag: '', blueTag: '', publicTag: '' }
    intel.tags = to === MOCK_SCAM ? { ...none, redTag: 'Fake_Phishing123' } : to === MOCK_EXCHANGE ? { ...none, publicTag: 'Binance-Cold 1' } : null
  }
  return intel
}
// ---- W29: NFTs ----
const MOCK_NFT_CONTRACTS = [
  { address: 'TMstXVToe3fNVbPGr9Ep2Mx99x5aU83aan', name: 'AI NFT', symbol: 'AINFT' },
  { address: 'TKzZo7c3i8AE2FE9NJcPhHVFb5Jy6e6zkR', name: 'Bored Ape Club', symbol: 'BAC' }
]
let mockNftList: { network: NetworkId; address: string; name: string; symbol: string; ids?: string[] }[] = []
let mockNftSettings = { loadImages: false, indexer: false, ipfsGateway: 'https://ipfs.io/ipfs/' }
const MOCK_NFT_META: Record<string, any> = {
  '1': { name: 'AI NFT #1', description: 'A generated picture.', image: 'ipfs://bafyexample/1.svg', attributes: [{ trait_type: 'Background', value: 'Blue' }, { trait_type: 'Level', value: 3 }] },
  '7': { name: 'AI NFT #7', description: 'Seventh of the series.', image: 'https://nft.example.com/img/7.svg', attributes: [{ trait_type: 'Background', value: 'Red' }] }
}
const mockNftOwner = () => fileKeys[0]?.address
const mockHoldings = (owner: string) => ({
  address: owner,
  network,
  collections: mockNftList.filter((c) => c.network === network).map((c) => {
    const mine = owner === mockNftOwner()
    const first = c.address === MOCK_NFT_CONTRACTS[0].address
    const ids = !mine ? [] : first ? ['1', '7', '42'] : ['2188', '2189']
    const manual = (c.ids ?? []).filter((i) => !ids.includes(i) && mine && !first)
    return {
      collection: c,
      balance: !mine ? 0 : first ? 3 : 3 + manual.length,
      ids: [...ids, ...manual],
      source: !mine ? 'none' : first ? 'indexer' : manual.length ? 'manual' : 'indexer',
      missing: !mine || first ? 0 : 1
    }
  })
})
const mockNftState = () => ({ collections: mockNftList.filter((c) => c.network === network), path: '/mock/nfts.json' })
const mockRecipientCheck = (from: string, toIn: string, kind: 'trx' | 'token' | 'call' | 'delegate' | 'nft', token?: string) => {
  const to = toIn.trim()
  const all = [...fileKeys, ...vaultKeys]
  const own = all.filter((k) => k.canSign).map((k) => ({ address: k.address, label: `#${k.id}` }))
  const watched = all.filter((k) => !k.canSign).map((k) => ({ address: k.address, label: k.label ?? `#${k.id}` }))
  const isContract = Object.values(USDT_BY_NET).includes(to) || to === MOCK_NFT_CONTRACTS[0].address
  // pretend every address we know nothing about is not activated yet, except those ending in "A"
  const known = all.some((o) => o.address === to) || mockContactsFor().some((c) => c.address === to) || MOCK_PAST.includes(to)
  const facts = looksLikeAddress(to) ? { activated: isContract || known || to.endsWith('A'), isContract } : { activated: null, isContract: null }
  const intel = looksLikeAddress(to) ? mockIntel(to, kind, token) : undefined
  const findings = assessRecipient({
    to, from, kind, own, watched, contacts: mockContactsFor(), past: MOCK_PAST, historyKnown: true, facts, intel
  })
  return { to, facts, findings, historyKnown: true, ...(intel ? { intel } : {}) }
}
// ADR 0032: a fixed sample file (new, changed, identical, invalid, lookalike of 'exchange') run through the real diff
const MOCK_LOOKALIKE = 'TNPe' + 'x'.repeat(26) + 'YqeL' // same start and end as the saved 'exchange' address
const MOCK_IMPORT_CSV = [
  'address,name,note,tags',
  'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy,genesis,"shasta test account",test;shasta',
  'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL,exchange,deposit address,exchange;cex',
  'TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA,landlord,rent,family',
  `${MOCK_LOOKALIKE},exchange 2,,`,
  'not-an-address,broken,,'
].join('\r\n')
const mockAddr = (a: string) => (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a) ? a : undefined)
const mockImportRows = (): ImportRow[] => diffContacts(parseContactsFile(MOCK_IMPORT_CSV), contactState.contacts, { normalizeAddress: mockAddr })
// ---- W33: recurring payments (mirrors main/recurring.ts; one overdue rent, one coming up in 2 days) ----
const mockToday = localYmd(Date.now())
let recurringState: RecurringState = {
  path: '/Users/you/projects/tron_wallet/recurring.json',
  templates: EMPTY ? [] : [
    {
      id: 'r_rent', label: 'rent', network: 'shasta', from: fileKeys[0].address, to: 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL', token: 'trx', amount: '250',
      memo: 'rent', schedule: { type: 'every', days: 30, anchor: addDays(mockToday, -2) }, startDate: addDays(mockToday, -2), createdAt: Date.now(), settled: {}
    },
    {
      id: 'r_vps', label: 'server', network: 'shasta', from: fileKeys[0].address, to: 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp', token: USDT_BY_NET.shasta, amount: '12.5',
      memo: '', schedule: { type: 'every', days: 30, anchor: addDays(mockToday, 2) }, startDate: addDays(mockToday, -1), createdAt: Date.now(),
      settled: {}
    }
  ]
}
const recurringMockSave = (input: RecurringInput): RecurringState => {
  const err = validateInput(input)
  if (err) throw new Error(err)
  if (!fileKeys.concat(vaultKeys).some((k) => k.address === input.from && k.canSign)) throw new Error('The payer is not a key this wallet can sign with (watch-only accounts cannot pay)')
  const prev = input.id ? recurringState.templates.find((t) => t.id === input.id) : undefined
  const t: RecurringTemplate = { ...input, id: prev?.id ?? `r_${Math.random().toString(36).slice(2, 8)}`, createdAt: prev?.createdAt ?? Date.now(), settled: prev?.settled ?? {} }
  const list = prev ? recurringState.templates.map((x) => (x.id === prev.id ? t : x)) : [...recurringState.templates, t]
  return (recurringState = { ...recurringState, templates: list })
}
const recurringMockDue = (addresses: string[]) =>
  recurringReminders(network, recurringState.templates.filter((t) => addresses.includes(t.from)), Date.now(), (tok) => (tok.toLowerCase() === 'trx' ? 'TRX' : (tokenState.tokens.find((x) => x.address === tok)?.symbol ?? tok)))

// ---- W39: invoices (mirrors main/invoices.ts; `window.__mockInvoicePay(address, amount, memo?)` simulates an arriving payment) ----
const mockInvoices: Invoice[] = EMPTY ? [] : [
  { id: 'inv_a', label: 'order 17', network: 'shasta', address: fileKeys[0].address, token: 'trx', decimals: 6, symbol: 'TRX', amount: '40', memo: '', createdAt: Date.now() - 3600e3, expiresAt: Date.now() + 23 * 3600e3, attached: [] },
  { id: 'inv_b', label: 'old consulting', network: 'shasta', address: fileKeys[0].address, token: 'trx', decimals: 6, symbol: 'TRX', amount: '5', memo: 'C-3', createdAt: Date.now() - 48 * 3600e3, expiresAt: Date.now() - 24 * 3600e3, attached: [] }
]
let mockInvoicePayments: Payment[] = EMPTY ? [] : [
  { txid: 'c1'.repeat(32), time: Date.now() - 1800e3, network: 'shasta', address: fileKeys[0].address, token: 'trx', amount: '15', ok: true }
]
const invoiceMockViews = (): InvoiceView[] => {
  const ev = evaluateAll(mockInvoices, mockInvoicePayments.filter((p) => p.network === network), Date.now())
  return mockInvoices.map((i) => ({ ...i, eval: ev[i.id] }))
}
const invoiceMockFind = (id: string) => {
  const i = mockInvoices.find((x) => x.id === id)
  if (!i) throw new Error('Invoice not found')
  return i
}
const invoiceMockSave = (input: InvoiceInput): InvoiceView[] => {
  const k = fileKeys.concat(vaultKeys).find((x) => x.address === input.address)
  if (!k) throw new Error("The receiving address is not one of this wallet's accounts")
  const tk = input.token === 'trx' ? undefined : tokenState.tokens.find((t) => t.network === input.network && t.address === input.token)
  if (input.token !== 'trx' && !tk) throw new Error(`Token ${input.token} is not listed on ${input.network}: add it in the tokens dialog first`)
  const decimals = tk?.decimals ?? 6
  const err = validateInvoice(input, decimals)
  if (err) throw new Error(err)
  const now = Date.now()
  mockInvoices.push({
    id: `inv_${Math.random().toString(36).slice(2, 8)}`, label: input.label.trim(), network: input.network, address: input.address, token: input.token, decimals,
    symbol: tk?.symbol ?? 'TRX', amount: input.amount, memo: input.memo, createdAt: now, expiresAt: input.expireMinutes > 0 ? now + input.expireMinutes * 60_000 : 0, attached: []
  })
  return invoiceMockViews()
}
if (typeof window !== 'undefined') {
  ;(window as any).__mockInvoicePay = (address: string, amount: string, memo?: string, token = 'trx') => {
    const p: Payment = { txid: Math.random().toString(16).slice(2).padEnd(64, 'd'), time: Date.now(), network, address, token, amount, ...(memo ? { memo } : {}), ok: true }
    const before = evaluateAll(mockInvoices, mockInvoicePayments, Date.now())
    mockInvoicePayments = [...mockInvoicePayments, p]
    const after = evaluateAll(mockInvoices, mockInvoicePayments, Date.now())
    const alerts = changedStates(before, after).flatMap((id) => {
      const inv = mockInvoices.find((i) => i.id === id)!
      return inv.address === address ? [{ key: `${p.txid}:${id}`, rule: 'invoice', severity: 'low', message: `invoice "${inv.label}": ${describeEval(after[id], inv)}`, network, txid: p.txid, address, time: Date.now() }] : []
    })
    if (alerts.length) alertListeners.alert.forEach((cb) => cb(alerts))
    return p.txid
  }
}

const saveMockContact = (c: ContactInput): ContactState => {
  const label = c.label.trim()
  if (!label) throw new Error('A contact needs a label')
  if (!looksLikeAddress(c.address)) throw new Error(`Not a valid TRON address: ${c.address || '(empty)'}`)
  const clash = contactState.contacts.find((x) => x.id !== c.id && x.address === c.address && (x.network === c.network || x.network === 'any' || c.network === 'any'))
  if (clash) throw new Error(`${c.address} is already saved as "${clash.label}"`)
  const next: Contact = { id: c.id ?? `c_${Math.random().toString(36).slice(2, 8)}`, label, address: c.address, network: c.network, note: c.note.trim(), tags: normalizeTags(c.tags) }
  const list = contactState.contacts.some((x) => x.id === next.id) ? contactState.contacts.map((x) => (x.id === next.id ? next : x)) : [...contactState.contacts, next]
  return (contactState = { ...contactState, contacts: list })
}

// ---------- auto sweeper (ADR 0052): profiles in memory, armed members get a canned state ----------
let autoProfiles: AutoProfile[] = []
const autoArmed = new Set<string>()
const autoListeners = new Set<(s: AutoSweepState) => void>()
function autoState(): AutoSweepState {
  const now = Date.now()
  const profiles: AutoProfileView[] = autoProfiles.map((p) => {
    const id = profileId(p)
    const on = autoArmed.has(id)
    const members = keys().filter((k) => k.group === p.group)
    return {
      id,
      profile: p,
      status: !on ? 'off' : p.network !== network ? 'paused' : 'armed',
      reason: on && p.network !== network ? `network is ${network}, profile is for ${p.network}` : undefined,
      usage: on ? { ...emptyUsage(now), topupTrx: 32.1, activations: 1, swept: { [p.assets.find((a) => a !== 'trx') ?? 'trx']: 125 }, feesTrx: 1.6 } : emptyUsage(now),
      lastScan: on ? now - 60_000 : undefined,
      nextScan: on ? now + p.scanMin * 60_000 : undefined,
      members: on
        ? members.map((k, i) => {
            const st = (['swept', 'idle', p.gas === 'zero-trx' ? 'wait' : 'settle', 'failed', 'idle'] as const)[i % 5]
            return {
              id: k.id,
              address: k.address,
              label: k.label,
              state: st,
              reason: st === 'wait' ? 'waiting for energy' : st === 'settle' ? 'deposit seen, settling' : st === 'failed' ? 'send USDT: not in a block yet' : undefined,
              nextCheck: st === 'idle' || st === 'swept' ? undefined : now + 90_000,
              lastAt: st === 'swept' || st === 'failed' ? now - 300_000 : undefined,
              lastText: st === 'swept' ? 'swept 25 USDT, 1.2 TRX' : st === 'failed' ? 'send USDT: not in a block yet' : undefined
            }
          })
        : []
    }
  })
  return {
    profiles,
    log: profiles.filter((p) => p.status !== 'off').map((p) => ({ at: now - 300_000, profile: p.id, text: `armed: ${p.members.length} addresses → ${p.profile.destination}`, level: 'info' as const }))
  }
}
const autoEmit = () => {
  const st = autoState()
  autoListeners.forEach((l) => l(st))
  return st
}

export function installMockApi() {
  const api: Record<string, any> = {
    listKeys: () => wait({ keys: keys(), path: '/Users/you/projects/tron_wallet/keys.json' }),
    onVaultChanged: (cb: () => void) => (listeners.add(cb), () => listeners.delete(cb)),
    vaultStatus: () => wait(vault),
    vaultCreate: () => wait((vault = { ...vault, exists: true, unlocked: true }), 300).then((v) => (changed(), v)),
    vaultUnlock: (pw: string) =>
      pw === 'wrong' ? Promise.reject(new Error('Wrong password')) : wait((vault = { ...vault, unlocked: true }), 300).then((v) => (changed(), v)),
    vaultLock: () => wait((vault = { ...vault, unlocked: false })).then((v) => (changed(), v)),
    vaultSetAutoLock: (minutes: number) => wait((vault = { ...vault, autoLockMinutes: minutes })).then((v) => (changed(), v)),
    vaultChangePassword: () => wait(vault),
    listMnemonics: () => wait(seedView()),
    createMnemonic: (name: string, words: number) => {
      const id = 'm' + Date.now()
      seeds = [...seeds, { id, name: name || 'seed', words, hasPassphrase: false, nextIndex: 0, derived: 0, indexes: [], createdAt: Date.now() }]
      return wait({ id, phrase: words === 24 ? `${PHRASE} ${PHRASE}` : PHRASE })
    },
    createGroupKeys: (id: string, n: number, group: string, prefix: string) => {
      const s = seeds.find((x) => x.id === id)
      if (!s) return Promise.reject(new Error('Mnemonic not found'))
      const labels = numberedLabels(prefix, n, nextLabelNumber(keys().map((k) => k.label), prefix))
      const out = labels.map((label) => {
        const i = s.nextIndex++
        const address = randAddr()
        fleetAddrs.add(address)
        balances[address] = bal(address, 0, 0, false)
        return { ...addVaultKey({ address, source: 'hd', canSign: true, label, group: group.trim(), hd: { mnemonicId: id, index: i, path: `m/44'/195'/0'/0/${i}` } }) }
      })
      seeds = [...seeds]
      return wait(out, 400)
    },
    renameKeys: (changes: { id: number; label: string }[]) =>
      wait((vaultKeys = vaultKeys.map((k) => ({ ...k, label: changes.find((c) => c.id === k.id)?.label ?? k.label })), changed())),
    setKeysGroup: (ids: number[], group: string) => wait(mockRegroup((k) => ids.includes(k.id), group.trim())),
    approveTxSet: (req: { items: unknown[] }) =>
      network === 'mainnet' ? wait({ id: 'mock-approval', prompted: true, expiresAt: Date.now() + 30 * 60e3 }, 300) : wait({ id: '', prompted: false, expiresAt: 0 }, 50 + 0 * req.items.length),
    revokeTxSet: () => wait(undefined),
    autoSweepState: () => wait(autoState()),
    autoSweepSave: (p: AutoProfile) => {
      const e = profileError(p)
      if (e) return Promise.reject(new Error(e))
      if (!keys().some((k) => k.group === p.group)) return Promise.reject(new Error(`Group ${p.group} has no addresses (is the vault unlocked?)`))
      const id = profileId(p)
      autoProfiles = [...autoProfiles.filter((x) => profileId(x) !== id), p]
      autoArmed.delete(id)
      return wait(autoEmit())
    },
    autoSweepDelete: (id: string) => ((autoProfiles = autoProfiles.filter((x) => profileId(x) !== id)), autoArmed.delete(id), wait(autoEmit())),
    autoSweepArm: (id: string) => (autoArmed.add(id), wait(autoEmit(), network === 'mainnet' ? 400 : 150)),
    autoSweepDisarm: (id: string) => (autoArmed.delete(id), wait(autoEmit())),
    autoSweepScan: () => wait(autoEmit()),
    autoSweepReclaim: () => wait(autoEmit(), 300),
    onAutoSweep: (cb: (s: AutoSweepState) => void) => (autoListeners.add(cb), () => autoListeners.delete(cb)),
    importMnemonic: () => wait(seedView()),
    deriveAt: (id: string, index: number, label?: string) => {
      const s = seeds.find((x) => x.id === id)!
      const dup = vaultKeys.find((k) => k.hd?.mnemonicId === id && k.hd.index === index)
      if (dup) return Promise.reject(new Error(`Index ${index} is already in the vault as #${dup.id}`))
      if (!Number.isInteger(index) || index < 0 || index > 2 ** 31 - 1) return Promise.reject(new Error(`Index must be between 0 and ${2 ** 31 - 1}`))
      s.nextIndex = Math.max(s.nextIndex, index + 1)
      seeds = [...seeds]
      return wait(addVaultKey({ address: randAddr(), source: 'hd', canSign: true, label: label || `${s.name}/${index}`, hd: { mnemonicId: id, index, path: `m/44'/195'/0'/0/${index}` } }))
    },
    deriveNext: (id: string, n: number) => {
      const s = seeds.find((x) => x.id === id)!
      const out = Array.from({ length: n }, () => {
        const i = s.nextIndex++
        return addVaultKey({ address: randAddr(), source: 'hd', canSign: true, label: `${s.name}/${i}`, hd: { mnemonicId: id, index: i, path: `m/44'/195'/0'/0/${i}` } })
      })
      seeds = [...seeds]
      return wait(out)
    },
    createRandomKey: (label: string) => wait(addVaultKey({ address: randAddr(), source: 'random', canSign: true, label: label || 'random' })),
    importPrivateKey: (label: string) => wait(addVaultKey({ address: randAddr(), source: 'imported', canSign: true, label: label || 'imported' })),
    addWatchOnly: (label: string, address: string) => wait(addVaultKey({ address, source: 'watch', canSign: false, label: label || 'watch' })),
    ledgerStatus: () => wait({ connected: true, config: { version: '0.5.2', allowData: false, allowContract: true, signByHash: false, truncateAddress: false } }, 600),
    ledgerList: (from: number, count: number) =>
      wait(
        Array.from({ length: count }, (_, j) => {
          const index = from + j
          const address = MOCK_LEDGER[index % MOCK_LEDGER.length]
          return { index, path: `44'/195'/0'/0/${index}`, address, keyId: vaultKeys.find((k) => k.address === address)?.id }
        }),
        500
      ),
    ledgerAdd: (index: number, label: string) => {
      const address = MOCK_LEDGER[index % MOCK_LEDGER.length]
      if (vaultKeys.some((k) => k.address === address)) return Promise.reject(new Error(`Address already in vault`))
      return wait(addVaultKey({ address, source: 'ledger', canSign: true, label: label || `ledger ${index}`, ledger: { path: `44'/195'/0'/0/${index}`, index } }), 1200)
    },
    onLedgerPrompt: (cb: any) => (ledgerListeners.add(cb), () => ledgerListeners.delete(cb)),
    importKeysFile: () => wait({ added: 0, skipped: 2 }),
    renameKey: (id: number, label: string) => wait((vaultKeys = vaultKeys.map((k) => (k.id === id ? { ...k, label } : k)), changed())),
    setKeyGroup: (id: number, group: string) => wait(mockRegroup((k) => k.id === id, group.trim())),
    renameGroup: (from: string, to: string) => wait(mockRegroup((k) => k.group === from, to.trim())),
    deleteGroup: (name: string) => wait(mockRegroup((k) => k.group === name, '')),
    deleteKey: (id: number) => wait((vaultKeys = vaultKeys.filter((k) => k.id !== id), changed())),
    revealPrivateKey: (_id: number, pw: string) => (pw === 'wrong' ? Promise.reject(new Error('Wrong password')) : wait('9f1c'.repeat(16), 300)),
    revealMnemonic: () => wait({ phrase: PHRASE }, 300),
    backupExport: (sel: BackupSelection, vpw: string, bpw: string) => {
      if (vpw === 'wrong') return Promise.reject(new Error('Wrong password'))
      if (bpw.length < 12) return Promise.reject(new Error('Backup password must be at least 12 characters'))
      if (bpw === vpw) return Promise.reject(new Error('Use a backup password that differs from the vault password'))
      const sections: Partial<Record<BackupSectionId, number>> = {}
      for (const id of BACKUP_SECTIONS) if (sel[id]) sections[id] = MOCK_BACKUP_COUNTS[id]
      if (!sel.mnemonicIds.length && !sel.keyIds.length && !sel.contacts && !Object.keys(sections).length) return Promise.reject(new Error('Nothing selected to back up'))
      mockLastBackup = Date.now()
      return wait({ path: '/Users/you/Documents/tron-wallet-backup-2026-12-09.json', seeds: sel.mnemonicIds.length, keys: sel.keyIds.length, contacts: sel.contacts ? 2 : 0, sections }, 500)
    },
    backupCounts: () => wait({ ...MOCK_BACKUP_COUNTS, nodeKeys: 1 }),
    backupPick: () => wait({ name: 'tron-wallet-backup-2026-12-09.json' }),
    backupPreview: (bpw: string) =>
      bpw === 'wrong backup pw'
        ? Promise.reject(new Error('Wrong password'))
        : wait<BackupPreview>({
            createdAt: Date.now() - 86400000,
            seeds: [
              { name: 'multisig', words: 12, hasPassphrase: false, hdKeys: 2, exists: true },
              { name: 'cold seed', words: 24, hasPassphrase: true, hdKeys: 3, exists: false }
            ],
            keys: [
              { label: 'multisig/0', address: 'TT2RHcg9JRU3LFx8sPukc9UizBYF8D44U2', source: 'hd', exists: true },
              { label: 'cold seed/0', address: 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7', source: 'hd', exists: false },
              { label: 'old savings', address: 'TJRabPrwbZy45sbavfcjinPJC18kjpRTv8', source: 'imported', exists: false },
              { label: 'co-signer', address: 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp', source: 'watch', exists: true }
            ],
            contacts: { total: 3, existing: 1 },
            sections: {
              recurring: { total: 2, existing: 1 },
              invoices: { total: 3, existing: 0 },
              nfts: { total: 1, existing: 0 },
              tokens: { total: 2, existing: 2 },
              nodes: { total: 2, existing: 0, secrets: 1 },
              policies: { total: 2, existing: 0, scheduled: 1 },
              groups: { total: 3, existing: 1 }
            }
          }, 400),
    backupRestore: (_b: string, _v: string, sel?: RestoreSelection) => {
      const sections: Partial<Record<BackupSectionId, number>> = {}
      const left: Record<BackupSectionId, number> = { recurring: 1, invoices: 3, nfts: 1, tokens: 0, nodes: 2, policies: 2, groups: 3 }
      for (const id of BACKUP_SECTIONS) if (sel?.[id] ?? true) sections[id] = left[id]
      return wait({ seeds: sel?.wallet === false ? 0 : 1, keys: sel?.wallet === false ? 0 : 2, contacts: sel?.contacts === false ? 0 : 2, skipped: 3, sections }, 600)
    },
    listNodes: () => wait(nodes),
    saveNode: (n: NodeConfig) => {
      const c = mockCheck(n)
      if (c.status === 'mismatch')
        return Promise.reject(new Error(`This node is on ${LABEL[c.actual!]}, not ${LABEL[n.network]} (genesis block differs). Add it under ${LABEL[c.actual!]}.`))
      nodes = { ...nodes, nodes: [...nodes.nodes.filter((x) => x.id !== n.id), { ...n, id: n.id || String(Date.now()) }] }
      return wait({ ...nodes, warning: c.status === 'unknown' ? `Saved, but the network could not be verified: ${c.error}` : undefined }, 400)
    },
    deleteNode: (id: string) => wait((nodes = { ...nodes, nodes: nodes.nodes.filter((x) => x.id !== id) })),
    selectNode: (net: NetworkId, id: string) => wait((nodes = { ...nodes, selected: { ...nodes.selected, [net]: id } })),
    testNode: (n: NodeConfig) => wait(n.fullHost.includes('127.0.0.1') ? { ok: false, latencyMs: 4, error: 'fetch failed (ECONNREFUSED)' } : { ok: true, latencyMs: 284, block: 70484606, network: mockCheck(n) }, 500),
    checkNode: (id: string) => {
      const n = nodes.nodes.find((x) => x.id === id)
      return n ? wait(mockCheck(n), 300) : Promise.reject(new Error('Node not found'))
    },
    getNetwork: () => wait(network),
    setNetwork: (n: NetworkId) => wait((network = n)),
    balances: (a: string, _fresh?: boolean, _priority?: string) =>
      network === 'mainnet' && a === fileKeys[1].address
        ? Promise.reject(new Error('Rate limited by api.trongrid.io (HTTP 429). Add an API key for this node (nodes) or wait a moment.'))
        : wait(balances[a] ?? bal(a, 0, 0, false), CACHED ? 1500 : 150),
    // `?mock=cached`: a saved copy from 5 minutes ago (TRX 1 lower) while the real reads take 1.5 s (ADR 0048)
    stateCache: () =>
      wait(
        {
          network,
          balances: CACHED
            ? Object.fromEntries(Object.entries(balances).map(([a, b]) => [a, { at: Date.now() - 5 * 60_000, value: { ...b, trx: Math.max(0, b.trx - 1) } }]))
            : {}
        },
        20
      ),
    listSRs: () => wait(mockSrs().map(({ address, name, votes }) => ({ address, name, votes }))),
    srRewards: () => wait({ srs: mockSrs(), params: paramsFromChain(MOCK_REWARD_PARAMS), fetchedAt: Date.now() }, 600),
    getPermissions: (address: string) =>
      wait({
        // #1's owner was moved to #2 (the scenario: owner = another keys.json address)
        owner: {
          type: 0, id: 0, permission_name: 'owner', threshold: 1,
          keys: [{ address: address === fileKeys[0].address ? fileKeys[1].address : address, weight: 1 }]
        },
        witness: null,
        actives: [{ type: 2, id: 2, permission_name: 'active0', threshold: 1, operations: DEFAULT_OPS, keys: [{ address, weight: 1 }] }]
      }),
    delegationInfo: (a: string) =>
      wait({
        out: a === fileKeys[0].address
          ? [
              { address: vaultKeys[0].address, resource: 'ENERGY', amount: 400, lockedUntil: 0 },
              { address: 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp', resource: 'ENERGY', amount: 100, lockedUntil: Date.now() + 86400e3 * 2 }
            ]
          : [],
        in: a === vaultKeys[0].address ? [{ address: fileKeys[0].address, resource: 'ENERGY', amount: 400, lockedUntil: 0 }] : [],
        maxDelegatable: a === fileKeys[0].address ? { energy: 1500, bandwidth: 500 } : { energy: 0, bandwidth: 0 },
        maxLockPeriodBlocks: 864000
      }),
    delegate: (id: number, to: string, amount: number, resource: string, lock: number, opts?: any) => fleetResource('delegate', id, to, amount, resource) ?? tx(id, to, amount, resource, lock, opts),
    undelegate: (id: number, to: string, amount: number, resource: string, opts?: any) => fleetResource('undelegate', id, to, amount, resource) ?? tx(id, to, amount, resource, opts),
    stakeRatios: () => wait({ energyPerTrx: FLEET_ENERGY_PER_TRX, netPerTrx: 1.2 }, 150),
    cancelUnstakes: tx,
    rentalInfo: (address: string, extra: string[] = []): Promise<RentalInfo> => {
      if (network !== 'mainnet') return wait({ network, energyPerTrx: MOCK_ENERGY_PER_TRX, orders: [] })
      const mine = new Set([address, ...keys().map((k: any) => k.address), ...extra])
      return wait({
        network, contract: RENTAL_CONTRACTS.mainnet, rates: mockRentalRates, energyPerTrx: MOCK_ENERGY_PER_TRX, badDebtTrx: 481,
        orders: mockRentalOrders.filter((o) => o.renter === address && mine.has(o.receiver))
      }, 300)
    },
    rentEnergy: (id: number, receiver: string, amountSun: string, days: number, opts?: any) => {
      if (network !== 'mainnet') return Promise.reject(new Error(`energy rental is not available on ${network} (JustLend DAO runs it on mainnet only)`))
      const owner = [...fileKeys, ...vaultKeys].find((k) => k.id === id)?.address ?? ''
      return policyGated('rentEnergy', id, [receiver, amountSun, days], () => tx(id, receiver, amountSun, days, opts)).then((r: any) => {
        if (r.ok) {
          const prev = mockRentalOrders.find((o) => o.renter === owner && o.receiver === receiver)
          const total = BigInt(amountSun) + BigInt(prev?.amountSun ?? 0)
          mockRentalOrders = mockRentalOrders.filter((o) => o !== prev)
          mockRentalOrders.push({
            renter: owner, receiver, amountSun: total.toString(), amountTrx: Number(total) / 1e6, energy: (Number(total) / 1e6) * MOCK_ENERGY_PER_TRX,
            depositTrx: Number(mockRentValueSun([0, amountSun, days])) / 1e6 - 20, liquidatable: false
          })
        }
        return r
      })
    },
    returnEnergy: (id: number, receiver: string, amountSun: string, opts?: any) =>
      tx(id, receiver, amountSun, opts).then((r: any) => {
        if (r.ok) mockRentalOrders = mockRentalOrders.filter((o) => !(o.receiver === receiver && o.amountSun === amountSun))
        return r
      }),
    getMemoFee: () => wait(1),
    estimateTx: (action: string, id: number, args: any[], opts?: any) => {
      const fees: { label: string; trx: number }[] = []
      if (action === 'sendTrx' && args[0] === vaultKeys[1].address) fees.push({ label: 'activate new account', trx: 1 })
      if (opts?.note) fees.push({ label: 'note (memo)', trx: 1 })
      if ((opts?.signers?.length ?? 0) > 1) fees.push({ label: 'multi-signature', trx: 1 })
      if (action === 'updatePermissions') fees.push({ label: 'permission update', trx: 100 })
      if (action === 'activateAccount') fees.push({ label: 'activate new account', trx: 1 })
      const trc20 = (action === 'sendToken' && tokenState.tokens.find((t) => t.id === args[0])?.type === 'trc20') || action === 'contractCall' || action === 'sendNft' || action === 'rentEnergy' || action === 'returnEnergy'
      // group members (ADR 0049) have no staked energy: a token transfer burns all of it (same price, 100 sun)
      const member = fleetAddrs.has(addrOf(id))
      const energy = trc20
        ? member ? { required: 64895, available: 0, burnTrx: FLEET_TOKEN_FEE } : { required: 64895, available: 50800, burnTrx: 1.4095 }
        : { required: 0, available: member ? 0 : 50800, burnTrx: 0 }
      // members: no staked bandwidth, the free 600 a day shrinks with every tx (see fleetFreeBw)
      const bytes = action === 'sendTrx' ? fleetBytes('trx', Number(args[1]) || 0) : trc20 ? 345 : 267
      const bwBurn = member ? fleetBwFee(addrOf(id), bytes) : 0
      const bandwidth = member
        ? { source: bwBurn ? 'burn' : 'free', available: { staked: 0, free: fleetFreeBw[addrOf(id)] ?? 600 }, burnTrx: bwBurn }
        : { source: 'staked', available: { staked: 390, free: 600 }, burnTrx: 0 }
      const total = energy.burnTrx + bwBurn + fees.reduce((x, f) => x + f.trx, 0)
      const createsAccount = fees.some((f) => f.label === 'activate new account')
      return wait({ bytes, bandwidth, energy, fees, totalTrx: total, warnings: [], createsAccount, prices: { bandwidthSun: 1000, energySun: 100, createAccountBandwidthSun: 100_000 } }, 250)
    },
    rewardInfo: () => wait({ claimable: 12.483921, lastClaim: Date.now() - 3 * 86400e3, nextClaim: Date.now() - 2 * 86400e3 }),
    claimRewards: plainTx,
    lookupTx: (input: string) => {
      const txid = parseTxRef(input)
      if (!txid) return Promise.reject(new Error('Not a transaction id: paste 64 hex characters or a Tronscan transaction link'))
      const net = network
      if (txid.startsWith('0')) return Promise.reject(new Error(`Transaction not found on ${net}. Check the network (shasta / nile / mainnet) in the header; a very new tx may need a few seconds.`))
      const me = fileKeys[0].address
      const stranger = 'TQpzvGQ9Xzn2UfVTn9uvBRV9riqSjvZ1U7'
      const fake = me.slice(0, 4) + 'XXXXXXXXXXXXXXXXXXXXXXXXXXXX' + me.slice(-4)
      const usdt = USDT_BY_NET[net]
      const base = (over: Partial<TxLookup>): TxLookup => ({
        txid, network: net, type: 'TriggerSmart', typeLabel: 'contract call', result: 'SUCCESS', block: 70485123, time: Date.now() - 3600e3, confirmations: 412, pending: false,
        owner: me, to: usdt, labels: { [me]: { kind: 'own', text: '#1' }, [usdt]: { kind: 'token', text: 'USDT token' } }, facts: [], movements: [], events: [], internal: [], findings: [], notes: [],
        permissionId: 0, signatures: 1,
        fees: { totalTrx: 0.345, parts: [{ key: 'bandwidth', label: 'bandwidth shortage', trx: 0.345 }], bandwidthUsed: 0, bandwidthBurnedTrx: 0.345, energyUsed: 13045, energyTotal: 13045, energyBurnedTrx: 0, originEnergy: 0 },
        raw: { tx: { txID: txid }, info: { id: txid } },
        ...over
      })
      const transfer = (from: string, to: string, raw: string): TxLookup['movements'][number] => ({ kind: 'trc20', from, to, token: usdt, symbol: 'USDT', decimals: 6, raw, amount: formatUnits(raw, 6), source: 'event' })
      if (txid.startsWith('e')) {
        // unlimited approval to an unknown spender
        return wait(base({
          call: { selector: '095ea7b3', signature: 'approve(address,uint256)', name: 'approve', source: 'abi', params: [{ name: 'spender', type: 'address', value: stranger, address: true }, { name: 'amount', type: 'uint256', value: (2n ** 256n - 1n).toString() }] },
          movements: [{ kind: 'approval', from: me, to: stranger, token: usdt, symbol: 'USDT', raw: (2n ** 256n - 1n).toString(), unlimited: true, source: 'event' }],
          events: [{ index: 0, address: usdt, name: 'Approval', source: 'table', params: [{ name: 'owner', type: 'address', value: me, address: true }, { name: 'spender', type: 'address', value: stranger, address: true }, { name: 'value', type: 'uint256', value: (2n ** 256n - 1n).toString() }] }],
          findings: [{ rule: 'approve', severity: 'high', message: `unlimited approval for ${stranger} on ${usdt}`, address: stranger }]
        }), 250)
      }
      if (txid.startsWith('d')) {
        // reverted call
        return wait(base({
          result: 'REVERT', revertReason: 'BEP20: transfer amount exceeds balance',
          call: { selector: 'a9059cbb', signature: 'transfer(address,uint256)', name: 'transfer', source: 'table', params: [{ name: 'to', type: 'address', value: stranger, address: true }, { name: 'amount', type: 'uint256', value: '900000000' }] },
          movements: [{ ...transfer(me, stranger, '900000000'), source: 'call', failed: true }],
          fees: { totalTrx: 14.2, parts: [{ key: 'bandwidth', label: 'bandwidth shortage', trx: 0.345 }, { key: 'energy', label: 'energy shortage', trx: 13.855 }], bandwidthUsed: 0, bandwidthBurnedTrx: 0.345, energyUsed: 0, energyTotal: 138550, energyBurnedTrx: 13.855, originEnergy: 0 },
          findings: [{ rule: 'failed-fee', severity: 'low', message: 'failed, 14.2 trx burned for nothing' }]
        }), 250)
      }
      // default: an incoming USDT transfer from a lookalike of our address (poisoning), tiny amount
      return wait(base({
        owner: fake, labels: { [me]: { kind: 'own', text: '#1' }, [usdt]: { kind: 'token', text: 'USDT token' } },
        call: { selector: 'a9059cbb', signature: 'transfer(address,uint256)', name: 'transfer', source: 'abi', params: [{ name: 'to', type: 'address', value: me, address: true }, { name: 'amount', type: 'uint256', value: '10' }] },
        movements: [transfer(fake, me, '10')],
        events: [{ index: 0, address: usdt, name: 'Transfer', source: 'table', params: [{ name: 'from', type: 'address', value: fake, address: true }, { name: 'to', type: 'address', value: me, address: true }, { name: 'value', type: 'uint256', value: '10' }] }],
        memo: 'thanks',
        findings: [
          { rule: 'poisoning', severity: 'high', message: `${fake} is a lookalike of ${me} (same first 3 / last 4 characters) but a different address`, address: fake },
          { rule: 'dust', severity: 'low', message: `0.00001 usdt from ${fake}, an address you never sent to`, address: fake }
        ],
        notes: ['no synced history for your accounts: the dust check was skipped and "paid before" is empty']
      }), 250)
    },
    txReceipt: () => wait({ found: true, result: 'SUCCESS', feeTrx: 0.345, energy: 13045, bandwidth: 345, block: 70485000 }),
    historyQuery: (_a: string, q: any) => {
      const merged = mergeFeeds(mockAll, mockTrc20)
      const ranged = inRange(merged, q.days)
      const listed = new Set(tokenState.tokens.filter((t) => t.network === network).map((t) => t.address))
      const filtered = applyFilters(ranged, q.filters, new Map(), listed)
      const days = dayList(q.days)
      const pages = Math.max(1, Math.ceil(filtered.length / q.pageSize))
      const page = Math.min(q.page, pages - 1)
      const status = (feed: string, list: any[]) => ({
        feed, count: list.length, complete: feed !== 'usdt', syncedAt: Date.now() - 60e3,
        newest: list[0]?.time, oldest: feed === 'usdt' ? Date.now() - 40 * 864e5 : list[list.length - 1]?.time
      })
      const feeds = [status('all', mockAll), status('trc20', mockTrc20), status('usdt', mockTrc20.filter((x) => x.isUsdt))]
      // the USDT feed is "loaded back 40 days" so its series shows the cut note; other tokens use the complete trc20 feed
      const series = (q.tokens ?? []).filter((t: any) => t.balance != null).map((t: any) => {
        const feed = feeds.find((f) => f.feed === (t.contract === USDT_BY_NET[network] ? 'usdt' : /^\d+$/.test(t.contract) ? 'all' : 'trc20'))!
        const items = /^\d+$/.test(t.contract) ? mockAll : mockTrc20
        const cut = cutSeries(tokenSeries(items, t.contract, t.balance, days), feed, days)
        return { contract: t.contract, ...cut, count: items.filter((x) => x.tokenContract === t.contract).length }
      })
      return wait({
        rows: filtered.slice(page * q.pageSize, (page + 1) * q.pageSize),
        flags: Object.fromEntries(
          Object.entries(
            mockAnomalies(q.anomaly).reduce((m: Record<string, any[]>, x) => ((m[x.txid] ??= []).push(x), m), {})
          )
        ),
        anomalyCounts: severityCounts(mockAnomalies(q.anomaly).filter((x) => x.time >= Date.now() - q.days * 864e5)),
        page, pageSize: q.pageSize, total: filtered.length, rangeTotal: ranged.length, cachedTotal: merged.length, firstDay: merged.length ? Math.floor(Math.min(...merged.map((x: any) => x.time)) / 864e5) * 864e5 : undefined,
        counts: [...kindCounts(ranged)], totals: totals(filtered), buckets: feeBuckets(filtered, days), weekly: days.length > 120,
        tokens: series,
        status: feeds,
        syncing: false, source: { host: 'api.shasta.trongrid.io', fallback: false }, path: '/Users/you/projects/tron_wallet/cache.sqlite'
      }, 80)
    },
    // the mock answers queries quickly: no stored day summaries to show first
    historySummary: () => wait(undefined, 10),
    historyAnomalies: (_a: string, days: number, params: any) =>
      wait(capAnomalies(mockAnomalies(params).filter((a) => a.time >= Date.now() - days * 864e5)), 120),
    counterparties: (a: string, q: { days: number; by: any; limit: number }) => {
      const cols = new HistoryColumns()
      for (const x of mockAll) cols.set('all', x.txid, structuredClone(x))
      mockTrc20.forEach((x, i) => cols.set('trc20', `${x.txid}:${i}`, structuredClone(x)))
      const view = runSync(buildMergedSteps(cols))
      const r = runSync(counterpartiesSteps(cols, view, { from: q.days > 0 ? Date.now() - q.days * 864e5 : 0, self: a, by: q.by, limit: q.limit }))
      return wait({ ...r, known: true }, 90)
    },
    advice: (a: string) => {
      const b: Balances = balances[a] ?? bal(a, 0, 0, false)
      const window = totals(inRange(mergeFeeds(mockAll, mockTrc20), 30))
      const prices = { energySun: 100, bandwidthSun: 1000, energyPerTrx: 9.52, bandwidthPerTrx: 1.36 }
      const rewards = { claimable: 12.483921, lastClaim: Date.now() - 3 * 86400e3, nextClaim: Date.now() - 2 * 86400e3 }
      const suggestions = advise({ balances: b, rewards, window, windowDays: 30, prices })
      // W9: permission health findings (same mapping as src/main/insights.ts)
      const perms = { owner: { type: 0, permission_name: 'owner', threshold: 1, keys: [{ address: a === fileKeys[0].address ? fileKeys[1].address : a, weight: 1 }] }, witness: null, actives: [{ type: 2, permission_name: 'active0', threshold: 1, operations: DEFAULT_OPS, keys: [{ address: a, weight: 1 }] }] }
      for (const f of permissionHealth(perms as any, a, [...fileKeys, ...vaultKeys] as any).filter((x) => x.severity !== 'info')) {
        suggestions.push({ id: `perm-${f.id}`, kind: f.severity === 'low' ? 'info' : 'warn', title: f.title, detail: f.detail, tab: 'permissions' })
      }
      return wait({ suggestions, windowDays: 30, window, prices }, 300)
    },
    checkup: async (_fresh?: boolean): Promise<CheckupResult> => {
      // same pipeline as src/main/checkup.ts: facts from the other mock calls, then the pure rules
      const all = keys()
      const signable = all.filter((k) => k.canSign)
      const facts: AccountFacts[] = []
      for (const k of signable) {
        const f: AccountFacts = { id: k.id, address: k.address, label: k.label, source: k.source, trx: 0, usdt: 0, unread: [] }
        try {
          const b: Balances = await api.balances(k.address)
          f.trx = b.trx
          f.usdt = b.usdt ?? 0
        } catch {
          f.unread!.push('balances')
        }
        f.perms = await api.getPermissions(k.address)
        f.approvals = (await api.approvals(k.address)).rows
        f.selfBlacklisted = false
        f.blacklistedCounterparties = k.id === fileKeys[0].id ? [MOCK_BLACKLISTED] : []
        facts.push(f)
      }
      const secrets = seeds.length + vaultKeys.filter((k) => k.source !== 'hd' && k.source !== 'watch' && k.source !== 'ledger').length
      const report = runCheckup(facts, {
        network,
        held: signable,
        vault: {
          exists: vault.exists,
          unlocked: vault.unlocked,
          lastBackupAt: vault.exists ? mockLastBackup : null,
          secrets: vault.unlocked ? secrets : null,
          seedsWithoutPassphrase: vault.unlocked ? seeds.filter((s) => !s.hasPassphrase).length : null,
          autoLockMinutes: vault.autoLockMinutes
        },
        plaintextKeys: EMPTY ? 0 : fileKeys.length,
        node: { hasApiKey: network !== 'mainnet' },
        now: Date.now()
      })
      const watched = all.filter((k) => !k.canSign).map((k) => ({ id: k.id, address: k.address, label: k.label }))
      return wait({ ...report, watched }, 900)
    },
    historyExport: (_a: string, q: any) =>
      wait(historyCsv(applyFilters(inRange(mergeFeeds(mockAll, mockTrc20), q.days), q.filters, new Map()))),
    accountingPreview: (address: string, r: { from: string; to: string }) => {
      if (network !== 'mainnet') return Promise.reject(new Error('The accounting export needs mainnet: testnet tokens have no market value'))
      const items = mergeFeeds(mockAll, mockTrc20)
      const to = dayStart(r.to) + 86_400_000
      // fake daily closes: TRX wiggles around 0.2, a few days stay unpriced
      const prices: Record<string, Record<string, number>> = {}
      for (const [key, days] of neededDays(items, to)) {
        prices[key] = {}
        days.forEach((d, i) => {
          if (i % 9 !== 4) prices[key][d] = key === 'trx' ? 0.2 + 0.03 * Math.sin(i / 3) : 1
        })
      }
      const res = buildAccounting(items, prices, { from: dayStart(r.from), to })
      return wait({
        address, from: r.from, to: r.to, rows: res.rows.length, summary: res.summary, missingPrices: res.missingPrices,
        unknownGains: res.unknownGains, unmatchedAmount: res.unmatchedAmount, historyComplete: false,
        warnings: ['The history cache is not complete (older transactions not loaded): cost basis may be wrong. Use "load older" in the history tab'],
        requests: 3
      }, 700)
    },
    portfolioHistory: (range: '30d' | '90d' | '1y', includeWatch: boolean) => {
      if (network !== 'mainnet') return Promise.reject(new Error('The portfolio history needs mainnet: testnet tokens have no market value'))
      const n = range === '30d' ? 30 : range === '90d' ? 90 : 365
      const days = lastDays(n)
      const daily = new Map(mockDaily.map((p) => [p.day, p.trx]))
      const usdt = USDT_BY_NET.mainnet
      const trxAmt: Record<string, number> = {}
      const usdtAmt: Record<string, number> = {}
      const prices: DayPrices = { trx: {}, [usdt]: {} }
      days.forEach((d, i) => {
        const t = daily.get(d)
        if (t !== undefined) trxAmt[d] = t * (includeWatch ? 1.6 : 1)
        usdtAmt[d] = 120 + 40 * Math.sin(i / 11) + (includeWatch ? 300 : 0)
        if (i % 17 !== 9) prices.trx[d] = 0.2 + 0.04 * Math.sin(i / 23)
        prices[usdt][d] = 0.9995
      })
      const series = buildPortfolioSeries(days, [
        { key: 'trx', unit: 'TRX', amounts: trxAmt },
        { key: usdt, unit: 'USDT', amounts: usdtAmt, approxUntil: days[Math.floor(n / 5)] }
      ], prices, { liveDay: days[n - 1] })
      return wait({
        range, accounts: includeWatch ? 3 : 2, includeWatch, watchOnlyCount: 1, series, time: Date.now(),
        warnings: ['TRC20 prices older than 365 days are not available from the public source']
      }, 700)
    },
    accountingExport: (_a: string, r: { from: string; to: string }) =>
      wait({ path: `/Users/you/Documents/tron-wallet-accounting-${r.from}-${r.to}.csv`, summaryPath: `/Users/you/Documents/tron-wallet-accounting-${r.from}-${r.to}-summary.csv`, rows: 42 }),
    historySync: (_a: string, opts?: { allReceipts?: boolean }) => {
      // "load all receipts": every incoming token transfer gets its sender fee
      if (opts?.allReceipts)
        for (const x of mockTrc20)
          if (x.direction === 'in' && !x.receipt) Object.assign(x, { receipt: true, feeTrx: 13.39, fees: { ...ZERO_FEES, energy: 13.045, bandwidth: 0.345 }, energy: 64285, bandwidth: 345 })
      return wait([], opts?.allReceipts ? 2000 : 1200)
    },
    // ADR 0054: Tronscan daily totals (older days than the cache has)
    chainDays: (_a: string, days: number) =>
      wait({
        days: Array.from({ length: Math.min(days, 365) }, (_, i) => {
          const day = new Date(Date.now() - (Math.min(days, 365) - 1 - i) * 864e5).toISOString().slice(0, 10)
          return { day, txs: 40 + (i % 7) * 5, energy: 130_000 + (i % 5) * 64_000, energyBurn: (i % 3) * 64_285, bandwidth: 14_000, bandwidthBurn: (i % 4) * 345 }
        }),
        source: network === 'mainnet' ? 'apilist.tronscanapi.com' : 'shastapi.tronscan.org',
        energySun: 100,
        bandwidthSun: 1000
      }, 300),
    historyStop: () => wait(undefined),
    historyClear: () => wait(undefined),
    onHistoryProgress: () => () => {},
    onHistoryEngine: () => () => {},
    // live mode mock: a block every 3 s, sometimes a tx for one of the keys
    liveSet: (on: boolean) => {
      clearInterval(liveTimer)
      liveOn = on
      if (on) liveTimer = setInterval(liveTick, 3000)
      return wait({ enabled: on, ok: true, block: liveBlock })
    },
    onLiveStatus: (cb: any) => (liveListeners.status.add(cb), () => liveListeners.status.delete(cb)),
    onLiveActivity: (cb: any) => (liveListeners.activity.add(cb), () => liveListeners.activity.delete(cb)),
    onLiveGap: () => () => {},
    alertsConfigure: (st: any) => wait((alertSettings = st), 0),
    onLiveAlert: (cb: any) => (alertListeners.alert.add(cb), () => alertListeners.alert.delete(cb)),
    onLiveAlertOpen: (cb: any) => (alertListeners.open.add(cb), () => alertListeners.open.delete(cb)),
    prices: () =>
      wait(network === 'mainnet' ? { network, prices: MOCK_PRICES, time: Date.now() } : { network, prices: {}, unsupported: true }, 250),
    balanceHistory: (_a: string, days: number) =>
      wait({ points: mockDaily.slice(-Math.min(days, mockDaily.length)), source: 'shastapi.tronscan.org' }, 400),
    inspectTx: (json: string) => { try { return wait(summarize(json)) } catch (e) { return Promise.reject(e) } },
    signTx: async (json: string, ids: number[]) => {
      await mockLedgerSign(ids) // ledger keys sign on the device, also offline
      const m = unwrapMock(json)
      if (m.exp <= Date.now()) throw new Error('Transaction has expired')
      const all = [...fileKeys, ...vaultKeys]
      const add = ids.map((id) => all.find((k) => k.id === id)!.address).filter((a) => !m.signed.includes(a))
      m.signed = [...m.signed, ...add]
      const j = JSON.stringify(m)
      const inb = inboxSeed().find((e) => e.tx.txID === m.txID)
      if (inb) inb.tx = m
      return wait({ json: j, summary: summarize(j) }, 300)
    },
    // W48: diagnostics (fake numbers; the real collector lives in src/main/diagnostics.ts)
    diagnostics: () => {
      const t = Date.now()
      diagTick++
      return wait(
        {
          takenAt: t,
          uptimeSec: 3600 + diagTick * 2,
          env: { app: '0.0.0-mock', electron: '0.0.0', node: '0.0.0', chrome: '0.0.0', platform: 'mock', release: '0', arch: 'x64', cpus: 8 },
          lag: { samples: 590, max: 38 + diagTick, p95: 4.2, over: 0, windowMs: 60_000 },
          memory: { heapUsed: 31e6, heapTotal: 48e6, rss: 190e6, arrayBuffers: 9e6 },
          ipc: [
            { channel: 'historyQuery', count: 14, max: 212.4, p95: 150.2, total: 1630 },
            { channel: 'balances', count: 40, max: 96.1, p95: 61.5, total: 1980 },
            { channel: 'listKeys', count: 3, max: 2.1, p95: 2.1, total: 5 }
          ],
          slow: [{ channel: 'historyQuery', ms: 212.4, at: t - 20_000 }],
          requests: [
            { name: 'api.shasta.trongrid.io wallet/getaccount', count: 12, saved: 0 },
            { name: 'cache wallet/getaccount', count: 0, saved: 9 }
          ],
          index: [{ account: '#1', rows: 100000, bytes: 9.4e6 }],
          engine: {
            state: 'ready',
            restarts: 0,
            lag: { samples: 590, max: 24, p95: 6.1, over: 0, windowMs: 60_000 },
            memory: { heapUsed: 52e6, heapTotal: 80e6, rss: 240e6, arrayBuffers: 22e6 },
            uptimeSec: 3600
          }
        },
        50
      )
    },
    resetDiagnostics: () => {
      diagTick = 0
      return wait(undefined, 20)
    },
    // W11 cold signing mocks
    getOffline: () => wait({ offline: offlineOn, path: '/Users/you/projects/tron_wallet/offline.json' }, 50),
    setOffline: (on: boolean) => wait({ offline: (offlineOn = on), path: '/Users/you/projects/tron_wallet/offline.json' }, 50),
    buildUnsigned: (action: string, id: number, args: any[], opts: any, label: string) => {
      const owner = [...fileKeys, ...vaultKeys].find((k) => k.id === id)?.address ?? fileKeys[0].address
      const txid = Array.from({ length: 64 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('')
      const exp = Date.now() + Math.min(opts?.expireMinutes ?? 1, 1439) * 60_000
      const amount = action === 'sendTrx' ? `${args[1]} trx` : `${args[2]} (token ${args[0]})`
      const tx = { mock: true, txID: txid, txid, raw_data: { mock: true }, raw_data_hex: '0a02' + txid, owner, to: args[action === 'sendTrx' ? 0 : 1], amount, note: opts?.note, exp, signed: [] as string[] }
      const env = { type: 'tron-wallet-tx', version: 1, stage: 'unsigned', network, createdAt: Date.now(), label, tx }
      return wait({ json: JSON.stringify(env), txid, expiration: exp, label }, 300)
    },
    saveTxFile: (name: string, text: string) => {
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
      a.download = name
      a.click()
      return wait({ path: `~/Downloads/${name}` }, 50)
    },
    openTxFile: () =>
      new Promise((resolve) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.onchange = async () => {
          const f = input.files?.[0]
          resolve(f ? { path: f.name, text: await f.text() } : undefined)
        }
        input.click()
      }),
    broadcastTx: (json: string) => {
      const id = unwrapMock(json).txID
      inboxTxs = inboxSeed().filter((e) => e.tx.txID !== id)
      return wait({ txid: 'f'.repeat(64), ok: true }, 400)
    },
    inboxList: () => wait(EMPTY ? [] : inboxSeed().map(inboxItem), 120),
    // W19: one reminder of each kind for the first file key (inbox item b2 expires in 40 min)
    remindersFor: (addresses: string[]) => {
      const a = fileKeys[0].address
      const now = Date.now()
      const accounts = addresses.includes(a)
        ? [{
            address: a,
            unfreezing: [{ amount: 50, expireAt: now - 2 * 3600e3 }],
            claimable: 12.483921,
            lastClaim: now - 3 * 86400e3,
            delegationsOut: [{ address: 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp', resource: 'ENERGY' as const, amount: 100, lockedUntil: now + 5 * 3600e3 }]
          }]
        : []
      const inbox = (EMPTY ? [] : inboxSeed()).map(inboxItem).map((i: any) => ({ txid: i.txid, owner: i.owner, label: i.label, expiration: i.expiration, state: i.state }))
      return wait(sortReminders([...computeReminders({ network, now, accounts, inbox }), ...recurringMockDue(addresses)]), 200)
    },
    inboxAdd: (json: string, source: string, label?: string) => {
      const m = unwrapMock(json)
      if (!m.mock) return Promise.reject(new Error('Not a TRON transaction (needs txID, raw_data and raw_data_hex)'))
      const old = inboxSeed().find((e) => e.tx.txID === m.txID)
      if (old) old.tx = { ...old.tx, signed: [...new Set([...old.tx.signed, ...m.signed])] }
      else inboxSeed().unshift({ tx: m, created: Date.now(), source, label })
      return wait(inboxItem(inboxSeed().find((e) => e.tx.txID === m.txID)!), 100)
    },
    inboxRemove: (txid: string) => wait((inboxTxs = inboxSeed().filter((e) => e.tx.txID !== txid), undefined), 50),
    listTokens: () => wait(tokenState),
    addToken: (net: NetworkId, ref: string) => {
      const found = MOCK_CHAIN[ref.trim()]
      if (!found) return wait(null, 600).then(() => Promise.reject(new Error(/^\d+$/.test(ref) ? `No TRC10 token with id ${ref} on ${net}` : `${ref} is not a contract on ${net}`)))
      const id = `${net}:${found.type}:${found.address}`
      if (tokenState.tokens.some((t) => t.id === id)) return Promise.reject(new Error(`${found.symbol} is already listed`))
      return wait((tokenState = { ...tokenState, tokens: [...tokenState.tokens, { ...found, id, network: net }] }), 600)
    },
    removeToken: (id: string) => wait((tokenState = { ...tokenState, tokens: tokenState.tokens.filter((t) => t.id !== id) })),
    contractRead: (call: any, _caller: string, outputs?: string, outputAbi?: any[]) => {
      const sig = String(call.signature).replace(/\s+/g, '')
      if (sig.startsWith('transfer(') && /^9{6,}/.test(call.values?.[1] ?? '')) {
        return wait({ ok: false, energyUsed: 821, raw: '08c379a0', error: 'SafeMath: subtraction overflow' }, 300)
      }
      const known: Record<string, [string, string]> = {
        'balanceOf(address)': ['0000000000000000000000000000000000000000000000000000000001ba8140', '29000000'],
        'decimals()': ['0000000000000000000000000000000000000000000000000000000000000006', '6'],
        'totalSupply()': ['00000000000000000000000000000000000000000000000000038d7ea4c68000', '1000000000000000'],
        'name()': ['0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000b546574686572546f6b656e000000000000000000000000000000000000000000', 'TetherToken'],
        'symbol()': ['000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000045553445400000000000000000000000000000000000000000000000000000000', 'USDT']
      }
      if (sig === 'getInfo()') {
        const info = '{"owner":"' + USDT + '","fee":"30","limits":["1","100"]}'
        return wait({ ok: true, energyUsed: 1204, raw: '00', decoded: [{ name: 'info', type: '(address,uint256,uint256[2])', value: info }] }, 300)
      }
      const [raw, value] = known[sig] ?? ['0000000000000000000000000000000000000000000000000000000000000001', '1']
      const types = (outputs ?? '').split(',').map((x) => x.trim()).filter(Boolean)
      const out0: any = outputAbi?.[0]
      return wait({ ok: true, energyUsed: 541, raw, decoded: types.length ? [{ ...(out0?.name ? { name: out0.name } : {}), type: types[0], value }] : undefined }, 300)
    },
    contractAbi: (address: string, fresh?: boolean) => {
      const fn = (name: string, mut: string, inputs: any[] = [], outputs: any[] = []) => ({ type: 'function', name, stateMutability: mut, inputs, outputs })
      if (address === USDT || address === KKUSDT) {
        const entries = [
          fn('name', 'view', [], [{ name: '', type: 'string' }]),
          fn('symbol', 'view', [], [{ name: '', type: 'string' }]),
          fn('decimals', 'view', [], [{ name: '', type: 'uint8' }]),
          fn('totalSupply', 'view', [], [{ name: '', type: 'uint256' }]),
          fn('balanceOf', 'view', [{ name: 'owner', type: 'address' }], [{ name: 'balance', type: 'uint256' }]),
          fn('allowance', 'view', [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }], [{ name: '', type: 'uint256' }]),
          fn('getInfo', 'view', [], [{ name: 'info', type: 'tuple', components: [{ name: 'owner', type: 'address' }, { name: 'fee', type: 'uint256' }, { name: 'limits', type: 'uint256[2]' }] }]),
          fn('transfer', 'nonpayable', [{ name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }], [{ name: '', type: 'bool' }]),
          fn('approve', 'nonpayable', [{ name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }], [{ name: '', type: 'bool' }]),
          fn('batchTransfer', 'nonpayable', [{ name: 'items', type: 'tuple[]', components: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }] }], []),
          fn('deposit', 'payable'),
          { type: 'event', name: 'Transfer', inputs: [{ name: 'from', type: 'address', indexed: true }], outputs: [] },
          { type: 'constructor', inputs: [], outputs: [], stateMutability: 'nonpayable' }
        ]
        const cached = !fresh && abiLoaded.has(address)
        abiLoaded.add(address)
        return wait({ address, name: address === USDT ? 'TetherToken' : 'KKUSDT', entries: normalizeAbi(entries), cached }, 400)
      }
      if (address === 'TProxy1111111111111111111111111aaa') {
        return wait({ address, entries: normalizeAbi([fn('implementation', 'view', [], [{ type: 'address' }]), fn('upgradeTo', 'nonpayable', [{ type: 'address' }]), { type: 'fallback', stateMutability: 'payable' }]), proxy: { reason: 'the ABI only has proxy functions (implementation, upgradeTo)', implementation: USDT }, cached: false }, 400)
      }
      return Promise.reject(new Error('No ABI published for this contract: paste the ABI JSON, or use the manual form'))
    },
    contractCall: (id: number, call: any, opts?: any) => {
      // revoke = approve(spender, 0): always succeeds in the mock and zeroes the row
      if (/^approve\(/.test(String(call?.signature).replace(/\s+/g, '')) && call.values?.[1] === '0') {
        mockApprovals.forEach((a) => a.token === call.contract && a.spender === call.values[0] && (a.allowance = '0'))
        return wait({ txid: Math.random().toString(16).slice(2).padEnd(64, 'b'), ok: true }, 500)
      }
      return tx(id, call, opts)
    },
    // W22: fake TIP-191 (deterministic, not real crypto): the signature encodes a hash of address + message
    signMessage: async (id: number, message: string) => {
      const k = keys().find((x) => x.id === id)
      if (!k) throw new Error(`Key with id ${id} not found`)
      if (!k.canSign) throw new Error(`#${id} is watch-only and cannot sign`)
      await mockLedgerSign([id], 'message') // ledger key: device prompt bar, like the real device
      return wait({ address: k.address, message, signature: mockSignature(k.address, message), standard: 'TIP-191' as const }, 200)
    },
    verifyMessage: (message: string, signature: string, expected?: string) => {
      const sig = signature.trim().toLowerCase().replace(/^0x/, '')
      if (!message || !/^[0-9a-f]{130}$/.test(sig)) return wait({ verdict: 'invalid' as const, error: 'signature cannot be recovered' }, 150)
      const all = [...fileKeys, ...vaultKeys].map((k) => k.address)
      const recovered = all.find((a) => mockSignature(a, message) === '0x' + sig)
      if (!recovered) return wait({ verdict: 'invalid' as const, error: 'signature cannot be recovered (mock: not made by a known key)' }, 150)
      const e = expected?.trim()
      return wait({ verdict: !e ? ('unchecked' as const) : e === recovered ? ('match' as const) : ('mismatch' as const), recovered, ...(e ? { expected: e } : {}) }, 150)
    },
    accountInfo: (address: string) => {
      const known = [...fileKeys, ...vaultKeys].some((k) => k.address === address) || others.includes(address)
      return wait({ address, activated: known, name: address === fileKeys[1].address ? 'treasury' : '' }, 250)
    },
    setAccountName: tx,
    activateAccount: (id: number, address: string, opts?: any) => fleetResource('activate', id, address) ?? tx(id, address, opts),
    approvals: (_address: string, extra: { token: string; spender: string }[] = [], _fresh?: boolean) => {
      const now = Date.now()
      const rows = mockApprovals.map((a) => {
        const unlimited = BigInt(a.allowance) >= 2n ** 128n
        const label = a.spender === 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL' ? 'exchange' : undefined
        const old = a.lastTime > 0 && now - a.lastTime > 90 * 86_400_000
        const flags = a.allowance === '0' ? [] : ([
          ...(unlimited ? ['unlimited'] : []), ...(a.isContract ? [] : ['not-contract']), ...(label ? [] : ['unknown-spender']), ...(old ? ['stale'] : [])
        ] as any[])
        const risk = a.allowance === '0' ? 'ok' : flags.includes('not-contract') || (unlimited && !label) ? 'high' : flags.length ? 'medium' : 'ok'
        return { token: a.token, symbol: a.symbol, decimals: 6, spender: a.spender, label, spenderIsContract: a.isContract, allowance: a.allowance, unlimited, lastTime: a.lastTime, lastTxid: 'a'.repeat(64), flags, risk }
      })
      const added = extra.map((e) => ({ token: e.token, symbol: 'TKN', decimals: 6, spender: e.spender, spenderIsContract: true, allowance: '5000000', unlimited: false, lastTime: 0, lastTxid: '', flags: ['unknown-spender'], risk: 'medium' }))
      return wait({ rows: [...rows, ...added], skipped: 0, historyKnown: true, readAt: now }, 700)
    },
    governance: (address: string, _fresh?: boolean) => wait({ ...mockGovernance(), isSr: address === 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCs000' }, 500),
    listContacts: () => wait(contactState),
    saveContact: (c: ContactInput) => { try { return wait(saveMockContact(c)) } catch (e) { return Promise.reject(e) } },
    deleteContact: (id: string) => wait((contactState = { ...contactState, contacts: contactState.contacts.filter((c) => c.id !== id) })),
    contactsExport: (format: 'csv' | 'json') => wait({ path: `/Users/you/Documents/tron-wallet-contacts-2026-12-09.${format}`, count: contactState.contacts.length }),
    contactsImportPick: () => wait({ name: 'contacts.csv', rows: mockImportRows() }, 300),
    contactsImportApply: (indexes: number[]) => {
      const rows = mockImportRows().filter((r) => indexes.includes(r.index) && selectable(r))
      let added = 0
      let updated = 0
      let list = contactState.contacts
      for (const r of rows) {
        if (r.status === 'changed' && r.existing) {
          list = list.map((c) => (c.id === r.existing!.id ? { ...c, label: r.name, note: r.note, tags: r.tags } : c))
          updated++
        } else {
          list = [...list, { id: `c_${Math.random().toString(36).slice(2, 8)}`, label: r.name, address: r.address, network: r.network, note: r.note, tags: r.tags }]
          added++
        }
      }
      contactState = { ...contactState, contacts: list }
      return wait({ state: contactState, result: { added, updated, skipped: indexes.length - added - updated } })
    },
    invoiceList: () => wait(invoiceMockViews()),
    invoiceSave: (input: InvoiceInput) => { try { return wait(invoiceMockSave(input)) } catch (e) { return Promise.reject(e) } },
    invoiceDelete: (id: string) => { mockInvoices.splice(mockInvoices.indexOf(invoiceMockFind(id)), 1); return wait(invoiceMockViews()) },
    invoiceAttach: (id: string, txid: string, on: boolean) => {
      const i = invoiceMockFind(id)
      i.attached = on ? [...new Set([...i.attached, txid])] : i.attached.filter((x) => x !== txid)
      return wait(invoiceMockViews())
    },
    invoiceMarkPaid: (id: string, on: boolean) => {
      const i = invoiceMockFind(id)
      if (on) i.manual = { at: Date.now() }
      else delete i.manual
      return wait(invoiceMockViews())
    },
    invoiceExport: () => wait(invoiceMockViews().length ? { path: '/Users/you/Downloads/tron-wallet-invoices.csv', count: invoiceMockViews().length } : undefined),
    recurringList: () => wait(recurringState),
    recurringSave: (input: RecurringInput) => { try { return wait(recurringMockSave(input)) } catch (e) { return Promise.reject(e) } },
    recurringDelete: (id: string) => wait((recurringState = { ...recurringState, templates: recurringState.templates.filter((t) => t.id !== id) })),
    recurringSettle: (id: string, date: string, kind: 'paid' | 'skipped' | 'open') =>
      wait(
        (recurringState = {
          ...recurringState,
          templates: recurringState.templates.map((t) => {
            if (t.id !== id) return t
            const settled = { ...t.settled }
            if (kind === 'open') delete settled[date]
            else settled[date] = { kind, at: Date.now(), ...(kind === 'paid' ? { manual: true } : {}) }
            return { ...t, settled }
          })
        })
      ),
    checkRecipient: (from: string, to: string, kind: 'trx' | 'token' | 'call' | 'delegate' | 'nft', token?: string) => wait(mockRecipientCheck(from, to, kind, token), 350),
    historyLabels: (addresses: string[]) =>
      wait(
        mockPublicLabels && network === 'mainnet'
          ? Object.fromEntries(
              [...new Set(addresses)].slice(0, 30).flatMap((a): [string, { level: 'scam' | 'label'; label: string }][] =>
                a === others[1] || a === MOCK_EXCHANGE
                  ? [[a, { level: 'label', label: 'Binance-Cold 1' }]]
                  : a === MOCK_SCAM || a === MOCK_BLACKLISTED
                    ? [[a, { level: 'scam', label: 'Fake_Phishing123' }]]
                    : []
              )
            )
          : {},
        400
      ),
    intelConfigure: (s: { publicLabels: boolean }) => wait((mockPublicLabels = !!s.publicLabels), 0).then(() => undefined),
    nftCollections: () => wait(mockNftState(), 200),
    nftAddCollection: (address: string) => {
      const known = MOCK_NFT_CONTRACTS.find((c) => c.address === address)
      if (!known) return wait(null, 500).then(() => Promise.reject(new Error(`${address} is not a contract on ${network}`)))
      if (mockNftList.some((c) => c.network === network && c.address === address)) return Promise.reject(new Error('Collection is already listed'))
      mockNftList = [...mockNftList, { network, ...known }]
      return wait(mockNftState(), 400)
    },
    nftRemoveCollection: (net: NetworkId, address: string) => wait((mockNftList = mockNftList.filter((c) => !(c.network === net && c.address === address)), mockNftState())),
    nftSetIds: (address: string, ids: string[]) => {
      if (ids.some((i) => !/^\d+$/.test(i))) return Promise.reject(new Error(`Not a token id: ${ids.find((i) => !/^\d+$/.test(i))}`))
      mockNftList = mockNftList.map((c) => (c.address === address ? { ...c, ids } : c))
      return wait(mockNftState(), 100)
    },
    nftHoldings: (owner: string) => wait(mockHoldings(owner), 500),
    nftMetadata: (contract: string, tokenId: string, fetch: boolean) => {
      const m = contract === MOCK_NFT_CONTRACTS[0].address ? MOCK_NFT_META[tokenId] : undefined
      const uri = m ? `https://nft.example.com/meta/${tokenId}.json` : ''
      const base = { contract, tokenId, uri, owner: mockNftOwner() ?? null }
      if (!m) return wait({ ...base, error: 'the contract has no tokenURI for this token' }, 200)
      return wait(fetch ? { ...base, metadata: { ...m, attributes: m.attributes.map((a: any) => ({ trait: a.trait_type, value: String(a.value) })) } } : base, fetch ? 600 : 200)
    },
    nftImage: (ref: string) => {
      if (!mockNftSettings.loadImages) return Promise.reject(new Error('Loading nft images is off (settings → privacy)'))
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><rect width="240" height="240" fill="#2a4"/><text x="20" y="130" font-size="22" fill="#fff">${ref.slice(-14)}</text></svg>`
      return wait('data:image/svg+xml;base64,' + btoa(svg), 300)
    },
    nftConfigure: (s: any) => {
      if (!/^https:\/\//.test(s.ipfsGateway)) return Promise.reject(new Error('IPFS gateway must be a plain https URL like https://ipfs.io/ipfs/'))
      mockNftSettings = s
      return wait(undefined, 0)
    },
    sendNft: tx,
    sendTrx: (id: number, to: string, amount: number, opts?: any) => policyGated('sendTrx', id, [to, amount], () => fleetTx(id, to, 'trx', amount) ?? tx(id, to, amount, opts)),
    sendToken: (id: number, tokenId: string, to: string, amount: string, opts?: any) => policyGated('sendToken', id, [tokenId, to, amount], () => fleetTx(id, to, tokenId, Number(amount)) ?? tx(id, tokenId, to, amount, opts)),
    policyStatus: (address: string) => wait(mockPolicyStatus(address)),
    policySave: (address: string, desired: Policy, password: string) => {
      if (password === 'wrong') return Promise.reject(new Error('Wrong password'))
      const policy = sanitizePolicy(desired)
      mockPolicies[address] = requestChange(settle(mockPolicies[address] ?? { current: emptyPolicy() }, Date.now()), policy, Date.now())
      return wait(mockPolicyStatus(address), 300)
    },
    policyCancelPending: (address: string) => {
      if (mockPolicies[address]) mockPolicies[address] = { current: mockPolicies[address].current }
      return wait(mockPolicyStatus(address))
    },
    policyCheck: (action: string, id: number, args: any[]) => {
      const { active, block, confirm } = mockPolicyVerdict(id, action, args)
      return wait({ active, block, confirm }, 100)
    },
    stake: tx, unstake: tx, withdrawUnfrozen: tx, vote: tx, updatePermissions: tx,
    explorerUrl: (id: string) => wait(`https://shasta.tronscan.org/#/transaction/${id}`)
  }
  // offline mode: everything that would reach a node fails like in main (ADR 0011)
  const NEEDS_NETWORK = [
    'balances', 'listSRs', 'getPermissions', 'sendTrx', 'sendToken', 'stake', 'unstake', 'withdrawUnfrozen', 'vote',
    'cancelUnstakes', 'delegate', 'undelegate', 'claimRewards', 'updatePermissions', 'delegationInfo', 'stakeRatios', 'rewardInfo',
    'getMemoFee', 'estimateTx', 'prices', 'historySync', 'balanceHistory', 'chainDays', 'portfolioHistory', 'txReceipt', 'approvals', 'governance', 'advice', 'checkup',
    'checkRecipient', 'historyLabels', 'broadcastTx', 'testNode', 'checkNode', 'contractRead', 'contractCall', 'liveSet', 'setAccountName', 'activateAccount', 'accountInfo',
    'sendNft', 'rentEnergy', 'returnEnergy', 'rentalInfo', 'nftHoldings', 'nftAddCollection', 'nftMetadata', 'nftImage', 'lookupTx'
  ]
  for (const name of NEEDS_NETWORK) {
    const fn = api[name]
    if (fn) api[name] = (...a: any[]) => (offlineOn && !(name === 'liveSet' && a[0] === false) ? Promise.reject(new Error(OFFLINE_MSG)) : fn(...a))
  }
  ;(window as any).api = api
}

