/**
 * IPC argument validation (W35, ADR 0033). The renderer is untrusted: an XSS in any rendered string could call
 * `window.api.*` with arbitrary arguments, so main validates every argument of every channel before a handler runs.
 *
 * Pure (no electron import), no dependency. A schema is a function `(value, path) => cleanValue` that throws
 * `IpcValidationError` on a mismatch. Objects are rebuilt from their known keys only (unknown keys reject), so the
 * handler never sees a key the schema did not name. Messages carry the path and the kind of problem, never the
 * value (arguments can be passwords or keys).
 */

export class IpcValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IpcValidationError'
  }
}

export type Schema<T = unknown> = (v: unknown, path: string) => T
type Infer<S> = S extends Schema<infer T> ? T : never

const fail = (path: string, what: string): never => {
  throw new IpcValidationError(`${path}: ${what}`)
}

// ---------- limits ----------

export const MAX_DEPTH = 12
export const MAX_NODES = 50_000
/** total characters of all strings in one call (a 2 MiB tx file / backup path is the largest legitimate payload) */
export const MAX_TOTAL_CHARS = 8_000_000
export const FORBIDDEN_KEYS = ['__proto__', 'constructor', 'prototype']

/** Shape guard run on the raw argument list before any schema: depth, size, prototype-pollution keys, odd objects. */
export function guardArgs(args: unknown[]): void {
  let nodes = 0
  let chars = 0
  const walk = (v: unknown, depth: number, path: string): void => {
    if (++nodes > MAX_NODES) fail(path, 'too many values')
    if (depth > MAX_DEPTH) fail(path, 'nested too deeply')
    if (typeof v === 'string') {
      chars += v.length
      if (chars > MAX_TOTAL_CHARS) fail(path, 'payload too large')
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, depth + 1, `${path}[${i}]`))
    } else if (v !== null && typeof v === 'object') {
      const proto = Object.getPrototypeOf(v)
      if (proto !== Object.prototype && proto !== null) fail(path, 'not a plain object')
      for (const k of Reflect.ownKeys(v)) {
        if (typeof k !== 'string' || FORBIDDEN_KEYS.includes(k)) return fail(path, 'forbidden key')
        walk((v as Record<string, unknown>)[k], depth + 1, `${path}.${k}`)
      }
    } else if (typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') {
      fail(path, `unsupported ${typeof v}`)
    }
  }
  args.forEach((a, i) => walk(a, 0, `arg${i}`))
}

// ---------- primitives ----------

export const str = (o: { min?: number; max?: number; pattern?: RegExp } = {}): Schema<string> => {
  const max = o.max ?? 1000
  return (v, p) => {
    if (typeof v !== 'string') return fail(p, 'expected a string')
    if (v.length > max) return fail(p, `longer than ${max} characters`)
    if (v.length < (o.min ?? 0)) return fail(p, 'too short')
    if (o.pattern && !o.pattern.test(v)) return fail(p, 'wrong format')
    return v
  }
}

export const num = (o: { min?: number; max?: number; int?: boolean } = {}): Schema<number> => (v, p) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fail(p, 'expected a finite number')
  if (o.int && !Number.isInteger(v)) return fail(p, 'expected an integer')
  if (o.min !== undefined && v < o.min) return fail(p, `below ${o.min}`)
  if (o.max !== undefined && v > o.max) return fail(p, `above ${o.max}`)
  return v
}

export const bool: Schema<boolean> = (v, p) => (typeof v === 'boolean' ? v : fail(p, 'expected a boolean'))

export const oneOf = <T extends string | number>(...values: T[]): Schema<T> => (v, p) =>
  (values as unknown[]).includes(v) ? (v as T) : fail(p, 'not an allowed value')

export const lit = <T extends string | number | boolean>(value: T): Schema<T> => (v, p) => (v === value ? value : fail(p, 'unexpected value'))

/** undefined or null → undefined (a missing optional argument / field) */
export const optional = <T>(s: Schema<T>): Schema<T | undefined> => (v, p) => (v === undefined || v === null ? undefined : s(v, p))
/** null stays null */
export const nullable = <T>(s: Schema<T>): Schema<T | null> => (v, p) => (v === null ? null : s(v, p))

export const arr = <T>(of: Schema<T>, o: { max?: number; min?: number } = {}): Schema<T[]> => (v, p) => {
  if (!Array.isArray(v)) return fail(p, 'expected a list')
  if (v.length > (o.max ?? 1000)) return fail(p, `more than ${o.max ?? 1000} items`)
  if (v.length < (o.min ?? 0)) return fail(p, 'too few items')
  return v.map((x, i) => of(x, `${p}[${i}]`))
}

type Shape = Record<string, Schema<any>>
type OptKeys<S extends Shape> = { [K in keyof S]: undefined extends Infer<S[K]> ? K : never }[keyof S]
type ObjOut<S extends Shape> = { [K in Exclude<keyof S, OptKeys<S>>]: Infer<S[K]> } & { [K in OptKeys<S>]?: Infer<S[K]> }

/** A plain object with exactly the named keys (missing keys are fine when their schema is `optional`). */
export const obj = <S extends Shape>(shape: S, o: { strip?: boolean } = {}): Schema<ObjOut<S>> => (v, p) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return fail(p, 'expected an object')
  const src = v as Record<string, unknown>
  // `strip` drops unknown keys instead of rejecting: only for objects the renderer restores from localStorage
  if (!o.strip) for (const k of Object.keys(src)) if (!Object.prototype.hasOwnProperty.call(shape, k)) return fail(`${p}.${k}`, 'unknown field')
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(shape)) {
    const val = shape[k](src[k], `${p}.${k}`)
    if (val !== undefined) out[k] = val
  }
  return out as ObjOut<S>
}

/** An object with arbitrary keys (checked by `key`) and values of one schema. */
export const record = <T>(key: Schema<string>, value: Schema<T>, o: { max?: number } = {}): Schema<Record<string, T>> => (v, p) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return fail(p, 'expected an object')
  const keys = Object.keys(v)
  if (keys.length > (o.max ?? 200)) return fail(p, `more than ${o.max ?? 200} entries`)
  const out: Record<string, T> = {}
  for (const k of keys) {
    key(k, `${p}.{key}`)
    out[k] = value((v as Record<string, unknown>)[k], `${p}.${k}`)
  }
  return out
}

/** Fixed positional arguments: missing trailing ones go through their schema as `undefined`, extra ones reject. */
export type ArgsSchema = Schema<unknown>[]

export function validateArgs(schemas: ArgsSchema, args: unknown[]): unknown[] {
  if (args.length > schemas.length) fail('args', `expected at most ${schemas.length} arguments, got ${args.length}`)
  guardArgs(args)
  return schemas.map((s, i) => s(args[i], `arg${i}`))
}

// ---------- domain formats ----------

const B58 = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
const HEX41 = /^41[0-9a-fA-F]{40}$/
/** base58 TRON address (T…, 34 chars) or its 41-prefixed hex form; TronWeb does the checksum in the handler */
export const address: Schema<string> = (v, p) => {
  if (typeof v !== 'string') return fail(p, 'expected an address')
  return B58.test(v) || HEX41.test(v) ? v : fail(p, 'not a TRON address')
}
/** user-typed recipient: any short string, the handler reports an invalid address as a finding */
export const typedAddress = str({ max: 128 })
export const txid = str({ min: 64, max: 64, pattern: /^[0-9a-fA-F]{64}$/ })
/** decimal string in token units, no sign / exponent */
export const decimalAmount = str({ min: 1, max: 80, pattern: /^\d{1,40}(\.\d{1,40})?$/ })
export const hexData = (max = 200_000) => str({ max, pattern: /^(0x)?[0-9a-fA-F]*$/ })
/** list id: key id in the vault / file */
export const keyId = num({ int: true, min: 0, max: 1_000_000 })
export const network = oneOf('shasta', 'nile', 'mainnet')
export const resource = oneOf('ENERGY', 'BANDWIDTH')
export const password = str({ min: 1, max: 1024 })
export const label = str({ max: 200 })
const digits = str({ min: 1, max: 80, pattern: /^\d+$/ })
/** internal id (uuid / hex / "network:type:ref" token ids) */
export const id = str({ min: 1, max: 160, pattern: /^[A-Za-z0-9:_.\-]+$/ })
export const jsonText = str({ max: 2_500_000 })
const SUN_MAX = 1e12
const trxAmount = num({ min: 0, max: SUN_MAX })

export const txOptions: Schema<{ permissionId?: number; signers?: number[]; note?: string; expireMinutes?: number } | undefined> = optional(
  obj({
    permissionId: optional(num({ int: true, min: 0, max: 100 })),
    signers: optional(arr(keyId, { max: 20 })),
    note: optional(str({ max: 2000 })),
    expireMinutes: optional(num({ int: true, min: 1, max: 1440 }))
  })
)

export const txAction = oneOf(
  'sendTrx', 'sendToken', 'stake', 'unstake', 'withdrawUnfrozen', 'cancelUnstakes', 'delegate', 'undelegate', 'vote',
  'claimRewards', 'updatePermissions', 'contractCall', 'setAccountName', 'activateAccount', 'sendNft', 'rentEnergy', 'returnEnergy'
)

const permission = obj({
  type: num({ int: true, min: 0, max: 2 }),
  id: optional(num({ int: true, min: 0, max: 100 })),
  permission_name: str({ max: 64 }),
  threshold: num({ int: true, min: 0, max: 1e9 }),
  operations: optional(str({ max: 64, pattern: /^[0-9a-fA-F]{0,64}$/ })),
  keys: arr(obj({ address, weight: num({ int: true, min: 0, max: 1e9 }) }), { max: 5 })
})

const abiParam: Schema<any> = (v, p) =>
  obj({
    name: optional(str({ max: 200 })),
    type: str({ max: 200 }),
    components: optional((c, cp) => arr(abiParam, { max: 100 })(c, cp)),
    indexed: optional(bool)
  })(v, p)

export const contractCallInput = obj({
  contract: typedAddress,
  signature: str({ max: 2000 }),
  values: arr(str({ max: 100_000 }), { max: 100 }),
  callValue: str({ max: 40 }),
  feeLimit: str({ max: 40 }),
  inputs: optional(arr(abiParam, { max: 100 }))
})

const nodeConfig = obj({
  id: str({ max: 100 }),
  name: str({ max: 200 }),
  network,
  fullHost: str({ min: 1, max: 2048 }),
  apiKey: optional(str({ max: 2048 })),
  apiKeyIn: optional(oneOf('header', 'url')),
  apiKeyHeader: optional(str({ max: 200 })),
  builtin: optional(bool)
}, { strip: true }) // the edit form sends back the stored object

const unitKey = str({ min: 1, max: 100, pattern: /^[A-Za-z0-9:_.\-]+$/ })
const unitMap = record(unitKey, str({ max: 80, pattern: /^\d{1,40}(\.\d{1,40})?$/ }), { max: 100 })
const policy = obj({
  perTxMax: unitMap,
  dailyMax: unitMap,
  confirmAbove: unitMap,
  allowlistOnly: bool,
  newRecipientHours: num({ int: true, min: 0, max: 24 * 365 }),
  coolDownHours: num({ int: true, min: 1, max: 24 * 365 })
})

const anomalyKeys = [
  'poisonPrefix', 'poisonSuffix', 'dustTrx', 'dustToken', 'largeFactor', 'largeMin', 'burstCount', 'burstMinutes',
  'sweepSeconds', 'sweepRatio', 'highFeeTrx', 'oddHourShare', 'minHistory'
]
const anomalyParams = optional(
  obj(Object.fromEntries(anomalyKeys.map((k) => [k, optional(num({ min: 0, max: 1e12 }))])) as Record<string, Schema<number | undefined>>, { strip: true })
)

const isoDay = str({ min: 10, max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/ })
const accountingRange = obj({ from: isoDay, to: isoDay })
const filters = obj({
  kinds: arr(str({ max: 60 }), { max: 100 }),
  direction: oneOf('all', 'in', 'out'),
  result: oneOf('all', 'success', 'failed'),
  search: str({ max: 500 }),
  token: optional(str({ max: 100 }))
})

const historyQuery = obj({
  days: num({ int: true, min: 1, max: 36500 }),
  filters,
  page: num({ int: true, min: 0, max: 1_000_000 }),
  pageSize: num({ int: true, min: 1, max: 1000 }),
  tokens: arr(obj({ contract: str({ max: 100 }), balance: nullable(num({ min: 0, max: 1e30 })) }), { max: 500 }),
  anomaly: anomalyParams
})

const liveRule = oneOf('poisoning', 'zero-value', 'fake-token', 'dust', 'large-out', 'sweep', 'external-out')
const alertSettings = obj({
  rules: record(liveRule, bool, { max: 20 }),
  quiet: bool
})

const contactInput = obj({
  id: optional(id),
  label: str({ max: 200 }),
  address: typedAddress,
  network: oneOf('shasta', 'nile', 'mainnet', 'any'),
  note: str({ max: 2000 }),
  tags: optional(arr(str({ max: 100 }), { max: 20 }))
})

const schedule: Schema<any> = (v, p) => {
  const t = v && typeof v === 'object' ? (v as { type?: unknown }).type : undefined
  if (t === 'weekly') return obj({ type: lit('weekly'), weekday: num({ int: true, min: 0, max: 6 }) })(v, p)
  if (t === 'monthly') return obj({ type: lit('monthly'), day: num({ int: true, min: 1, max: 31 }) })(v, p)
  if (t === 'every') return obj({ type: lit('every'), days: num({ int: true, min: 1, max: 3650 }), anchor: date })(v, p)
  return fail(p, 'unknown schedule')
}
const date = str({ min: 10, max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/ })
const recurringInput = obj({
  id: optional(id),
  label: str({ max: 200 }),
  network,
  from: typedAddress,
  to: typedAddress,
  token: str({ max: 100 }),
  amount: str({ max: 80 }),
  memo: str({ max: 2000 }),
  schedule,
  startDate: date
})

// auto sweeper (ADR 0052)
const autoProfile = obj({
  network,
  group: str({ min: 1, max: 200 }),
  destination: typedAddress,
  assets: arr(str({ min: 1, max: 200 }), { min: 1, max: 50 }),
  min: record(str({ max: 200 }), decimalAmount, { max: 50 }),
  settleSec: num({ min: 0, max: 3600 }),
  gas: oneOf('trx', 'zero-trx'),
  payerId: keyId,
  lend: bool,
  waitTimeoutMin: num({ min: 1, max: 10_080 }),
  onTimeout: oneOf('alert', 'topup'),
  caps: obj({ topupTrx: num({ min: 0, max: 1e7 }), activations: num({ int: true, min: 0, max: 10_000 }), lendTrx: num({ min: 0, max: 1e9 }) }),
  scanMin: num({ min: 1, max: 1440 })
})
const autoId = str({ min: 1, max: 220 })

const invoiceInput = obj({
  label: str({ min: 1, max: 200 }),
  network,
  address: typedAddress,
  token: str({ max: 100 }),
  amount: str({ max: 80 }),
  memo: str({ max: 2000 }),
  expireMinutes: num({ min: 0, max: 525_600 })
})

const backupSelection = obj({
  mnemonicIds: arr(id, { max: 200 }),
  keyIds: arr(keyId, { max: 5000 }),
  contacts: bool,
  recurring: optional(bool),
  invoices: optional(bool),
  nfts: optional(bool),
  tokens: optional(bool),
  nodes: optional(bool),
  nodeKeys: optional(bool),
  policies: optional(bool),
  groups: optional(bool)
})

const restoreSelection = optional(
  obj({
    wallet: optional(bool),
    contacts: optional(bool),
    recurring: optional(bool),
    invoices: optional(bool),
    nfts: optional(bool),
    tokens: optional(bool),
    nodes: optional(bool),
    nodeKeys: optional(bool),
    policies: optional(bool),
    groups: optional(bool)
  })
)

const nftSettings = obj({ loadImages: bool, indexer: bool, ipfsGateway: str({ max: 2048 }) })

// ---------- per-action args of the shared tx builders (estimateTx, policyCheck, buildUnsigned) ----------

export const ACTION_ARGS: Record<string, ArgsSchema> = {
  sendTrx: [typedAddress, trxAmount],
  sendToken: [id, typedAddress, decimalAmount],
  stake: [trxAmount, resource],
  unstake: [trxAmount, resource],
  withdrawUnfrozen: [],
  cancelUnstakes: [],
  delegate: [typedAddress, trxAmount, resource, num({ int: true, min: 0, max: 10_000_000 })],
  undelegate: [typedAddress, trxAmount, resource],
  vote: [record(address, num({ int: true, min: 0, max: 2 ** 31 }), { max: 30 })],
  claimRewards: [],
  updatePermissions: [permission, arr(permission, { max: 8 })],
  contractCall: [contractCallInput],
  setAccountName: [str({ max: 200 })],
  activateAccount: [typedAddress],
  sendNft: [address, typedAddress, digits],
  rentEnergy: [typedAddress, digits, num({ int: true, min: 1, max: 365 })],
  returnEnergy: [typedAddress, digits]
}

/** Marks the positional list whose schema depends on the action named in arg0 (see `validateChannel`). */
export const byAction: Schema<unknown> = (_v, p) => fail(p, 'must be validated with its action')

/** args list validated against the action named before it (the schema of arg2 depends on arg0) */
export function validateActionArgs(action: string, args: unknown, path: string): unknown[] {
  const shape = ACTION_ARGS[action]
  if (!shape) return fail(path, 'unknown action')
  if (!Array.isArray(args)) return fail(path, 'expected a list')
  if (args.length > shape.length) return fail(path, 'too many values')
  return shape.map((s, i) => s(args[i], `${path}[${i}]`))
}

// ---------- the channel table ----------

const A = address
const none: ArgsSchema = []
const opt = optional

/** One entry per IPC channel; the unit test checks it against the preload list and the handlers in index.ts. */
export const IPC_SCHEMAS: Record<string, ArgsSchema> = {
  // vault, keys (reveal secrets / change who can sign)
  listKeys: none,
  vaultStatus: none,
  vaultCreate: [password],
  vaultUnlock: [password],
  vaultLock: none,
  vaultSetAutoLock: [num({ int: true, min: 1, max: 10_080 })],
  vaultChangePassword: [password, password],
  listMnemonics: none,
  createMnemonic: [str({ max: 200 }), oneOf(12, 24), opt(str({ max: 512 }))],
  importMnemonic: [str({ max: 200 }), str({ min: 1, max: 1500 }), opt(str({ max: 512 }))],
  deriveNext: [id, num({ int: true, min: 1, max: 50 }), opt(str({ max: 200 }))],
  deriveAt: [id, num({ int: true, min: 0, max: 2 ** 31 - 1 }), opt(str({ max: 200 }))],
  createRandomKey: [str({ max: 200 })],
  importPrivateKey: [str({ max: 200 }), str({ min: 64, max: 66, pattern: /^(0x)?[0-9a-fA-F]{64}$/ })],
  addWatchOnly: [str({ max: 200 }), typedAddress],
  ledgerStatus: none,
  ledgerList: [num({ int: true, min: 0, max: 1000 }), num({ int: true, min: 1, max: 50 })],
  ledgerAdd: [num({ int: true, min: 0, max: 2 ** 31 - 1 }), str({ max: 200 })],
  importKeysFile: none,
  renameKey: [keyId, str({ max: 200 })],
  setKeyGroup: [keyId, str({ max: 200 })],
  renameGroup: [str({ max: 200 }), str({ max: 200 })],
  deleteGroup: [str({ max: 200 })],
  createGroupKeys: [id, num({ int: true, min: 1, max: 200 }), str({ max: 200 }), str({ min: 1, max: 150 })],
  renameKeys: [arr(obj({ id: keyId, label: str({ max: 200 }) }), { max: 2000 })],
  setKeysGroup: [arr(keyId, { min: 1, max: 2000 }), str({ max: 200 })],
  approveTxSet: [
    obj({
      purpose: str({ max: 200 }),
      items: arr(obj({ from: typedAddress, to: typedAddress, asset: str({ max: 200 }), amount: str({ max: 80 }) }), { min: 1, max: 1000 })
    })
  ],
  revokeTxSet: [str({ max: 64 })],
  deleteKey: [keyId],
  revealPrivateKey: [keyId, password],
  revealMnemonic: [id, password],
  // backup / restore (file dialogs live in main; no path is accepted from the renderer)
  backupExport: [backupSelection, password, password],
  backupCounts: none,
  backupPick: none,
  backupPreview: [password],
  backupRestore: [password, password, restoreSelection],
  // nodes and network
  listNodes: none,
  saveNode: [nodeConfig],
  deleteNode: [id],
  selectNode: [network, id],
  testNode: [nodeConfig],
  checkNode: [id],
  getNetwork: none,
  setNetwork: [network],
  // read-only chain reads
  balances: [typedAddress, opt(bool), opt(oneOf('high', 'normal', 'low'))], // also used for a typed recipient (activation check)
  stateCache: none,
  listSRs: none,
  srRewards: [opt(bool)],
  getPermissions: [A],
  delegationInfo: [A],
  stakeRatios: [A],
  getMemoFee: none,
  rewardInfo: [A],
  prices: none,
  txReceipt: [txid],
  lookupTx: [str({ min: 1, max: 600 })],
  explorerUrl: [str({ max: 64, pattern: /^[0-9a-fA-F]*$/ })], // '' = the explorer prefix
  contractRead: [contractCallInput, A, opt(str({ max: 1000 })), opt(arr(abiParam, { max: 100 }))],
  contractAbi: [typedAddress, opt(bool)],
  approvals: [A, opt(arr(obj({ token: typedAddress, spender: typedAddress }), { max: 100 })), opt(bool)],
  governance: [A, opt(bool)],
  accountInfo: [typedAddress],
  checkup: [opt(bool)],
  advice: [A],
  checkRecipient: [A, typedAddress, oneOf('trx', 'token', 'call', 'delegate', 'nft'), opt(str({ max: 160 }))],
  getOffline: none,
  diagnostics: none,
  resetDiagnostics: none,
  // tokens and nft (writes local lists; metadata / images are fetched in main)
  listTokens: none,
  addToken: [network, str({ min: 1, max: 100, pattern: /^[A-Za-z0-9]+$/ })],
  removeToken: [id],
  nftCollections: none,
  nftAddCollection: [typedAddress],
  nftRemoveCollection: [network, typedAddress],
  nftSetIds: [typedAddress, arr(digits, { max: 5000 })],
  nftHoldings: [A, opt(bool)],
  nftMetadata: [A, digits, bool],
  nftImage: [str({ min: 1, max: 3_000_000 })],
  nftConfigure: [nftSettings],
  // history cache
  historyQuery: [A, historyQuery],
  historySummary: [A, num({ int: true, min: 1, max: 36500 })],
  historyAnomalies: [A, num({ int: true, min: 1, max: 36500 }), anomalyParams],
  counterparties: [A, obj({ days: num({ int: true, min: 0, max: 36500 }), by: oneOf('count', 'trx', 'usdt'), limit: num({ int: true, min: 1, max: 100 }) })],
  historyExport: [A, obj({ days: num({ int: true, min: 1, max: 36500 }), filters, anomaly: anomalyParams })],
  portfolioHistory: [oneOf('30d', '90d', '1y'), bool],
  accountingPreview: [A, accountingRange],
  accountingExport: [A, accountingRange],
  historySync: [A, optional(obj({ allReceipts: optional(bool) }))],
  historyStop: [A],
  historyClear: [A],
  balanceHistory: [A, num({ int: true, min: 1, max: 36500 })],
  chainDays: [A, num({ int: true, min: 1, max: 36500 })],
  historyLabels: [arr(str({ max: 128 }), { max: 500 })],
  // live, alerts, reminders, settings pushed from the renderer
  liveSet: [bool, arr(A, { max: 500 })],
  alertsConfigure: [alertSettings],
  remindersFor: [arr(A, { max: 500 }), opt(bool)],
  intelConfigure: [obj({ publicLabels: bool })],
  // spending policies
  policyStatus: [A],
  policySave: [A, policy, password],
  policyCancelPending: [A],
  policyCheck: [txAction, keyId, byAction, txOptions],
  // contacts, recurring
  listContacts: none,
  saveContact: [contactInput],
  deleteContact: [id],
  contactsExport: [oneOf('csv', 'json')],
  contactsImportPick: none,
  contactsImportApply: [arr(num({ int: true, min: 0, max: 1_000_000 }), { max: 100_000 })],
  recurringList: none,
  recurringSave: [recurringInput],
  recurringDelete: [id],
  recurringSettle: [id, date, oneOf('paid', 'skipped', 'open')],
  // auto sweeper (ADR 0052)
  autoSweepState: none,
  autoSweepSave: [autoProfile],
  autoSweepDelete: [autoId],
  autoSweepArm: [autoId],
  autoSweepDisarm: [autoId],
  autoSweepScan: [autoId],
  autoSweepReclaim: [autoId],
  // invoices (W39)
  invoiceList: none,
  invoiceSave: [invoiceInput],
  invoiceDelete: [id],
  invoiceAttach: [id, txid, bool],
  invoiceMarkPaid: [id, bool],
  invoiceExport: none,
  // signs or moves value
  sendTrx: [keyId, typedAddress, trxAmount, txOptions],
  sendToken: [keyId, id, typedAddress, decimalAmount, txOptions],
  stake: [keyId, trxAmount, resource, txOptions],
  unstake: [keyId, trxAmount, resource, txOptions],
  withdrawUnfrozen: [keyId, txOptions],
  cancelUnstakes: [keyId, txOptions],
  claimRewards: [keyId, txOptions],
  delegate: [keyId, typedAddress, trxAmount, resource, num({ int: true, min: 0, max: 10_000_000 }), txOptions],
  undelegate: [keyId, typedAddress, trxAmount, resource, txOptions],
  vote: [keyId, ACTION_ARGS.vote[0], txOptions],
  updatePermissions: [keyId, permission, arr(permission, { max: 8 }), txOptions],
  contractCall: [keyId, contractCallInput, txOptions],
  sendNft: [keyId, typedAddress, typedAddress, digits, txOptions],
  rentEnergy: [keyId, typedAddress, digits, num({ int: true, min: 1, max: 365 }), txOptions],
  returnEnergy: [keyId, typedAddress, digits, txOptions],
  rentalInfo: [A, opt(arr(address, { max: 40 }))],
  setAccountName: [keyId, str({ max: 200 }), txOptions],
  activateAccount: [keyId, typedAddress, txOptions],
  signMessage: [keyId, str({ max: 100_000 })],
  verifyMessage: [str({ max: 100_000 }), str({ max: 400 }), opt(typedAddress)],
  signTx: [jsonText, arr(keyId, { max: 20 })],
  broadcastTx: [jsonText],
  inspectTx: [jsonText],
  estimateTx: [txAction, keyId, byAction, txOptions],
  buildUnsigned: [txAction, keyId, byAction, txOptions, str({ max: 200 })],
  // files (native dialogs in main; the renderer only passes a suggested name and the text)
  saveTxFile: [str({ max: 200 }), jsonText],
  openTxFile: none,
  setOffline: [bool],
  inboxList: [opt(bool)],
  inboxAdd: [jsonText, oneOf('run', 'import', 'envelope'), opt(str({ max: 200 }))],
  inboxRemove: [txid]
}

/** Validates the args of a channel; returns the cleaned list. Throws IpcValidationError. */
export function validateChannel(channel: string, args: unknown[]): unknown[] {
  const schemas = IPC_SCHEMAS[channel]
  if (!schemas) throw new IpcValidationError(`${channel}: no schema`)
  if (args.length > schemas.length) fail('args', `expected at most ${schemas.length} arguments, got ${args.length}`)
  guardArgs(args)
  return schemas.map((s, i) => (s === byAction ? validateActionArgs(String(args[0]), args[i], `arg${i}`) : s(args[i], `arg${i}`)))
}

// ---------- sender check ----------

/**
 * Only the app's own top frame may call a channel: the dev server origin, or the packaged file. Frames of another
 * origin (a navigation that slipped through, an injected iframe) are refused even if the preload was attached.
 */
export function senderAllowed(frameUrl: string | undefined, isMainFrame: boolean, appUrl: string | undefined): boolean {
  if (!isMainFrame || !frameUrl) return false
  try {
    if (appUrl) return new URL(frameUrl).origin === new URL(appUrl).origin
    return new URL(frameUrl).protocol === 'file:'
  } catch {
    return false
  }
}
