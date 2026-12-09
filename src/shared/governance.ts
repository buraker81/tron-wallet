/**
 * Governance view (pure part, ADR 0025): proposal parameter ids, value formatting, proposal status / filters,
 * "last changed by" derivation and the fee-model marker. Source of the id table: java-tron
 * `ProposalUtil.ProposalType`; `key` is the getter name that `wallet/getchainparameters` returns for it.
 */

export type ParamFormat = 'trx' | 'sunPer' | 'bool' | 'ms' | 'blocks' | 'days' | 'count'

export interface ParamDef {
  id: number
  /** key as returned by getchainparameters */
  key: string
  label: string
  format: ParamFormat
  /** shown after a `count` / `sunPer` value (bandwidth, energy, ...) */
  unit?: string
}

const T: [number, string, string, ParamFormat, string?][] = [
  [0, 'getMaintenanceTimeInterval', 'maintenance interval', 'ms'],
  [1, 'getAccountUpgradeCost', 'account upgrade cost', 'trx'],
  [2, 'getCreateAccountFee', 'create account fee (bandwidth)', 'trx'],
  [3, 'getTransactionFee', 'bandwidth price', 'sunPer', 'sun / byte'],
  [4, 'getAssetIssueFee', 'issue TRC10 token fee', 'trx'],
  [5, 'getWitnessPayPerBlock', 'witness pay per block', 'trx'],
  [6, 'getWitnessStandbyAllowance', 'witness standby allowance', 'trx'],
  [7, 'getCreateNewAccountFeeInSystemContract', 'new account activation fee', 'trx'],
  [8, 'getCreateNewAccountBandwidthRate', 'new account bandwidth rate', 'count'],
  [9, 'getAllowCreationOfContracts', 'allow creating contracts', 'bool'],
  [10, 'getRemoveThePowerOfTheGr', 'remove the power of the genesis reps', 'count'],
  [11, 'getEnergyFee', 'energy price', 'sunPer', 'sun / energy'],
  [12, 'getExchangeCreateFee', 'create exchange fee', 'trx'],
  [13, 'getMaxCpuTimeOfOneTx', 'max cpu time of one tx', 'ms'],
  [14, 'getAllowUpdateAccountName', 'allow updating account name', 'bool'],
  [15, 'getAllowSameTokenName', 'allow same token name', 'bool'],
  [16, 'getAllowDelegateResource', 'allow delegating resources', 'bool'],
  [17, 'getTotalEnergyLimit', 'total energy limit', 'count', 'energy'],
  [18, 'getAllowTvmTransferTrc10', 'allow TVM TRC10 transfer', 'bool'],
  [19, 'getTotalEnergyCurrentLimit', 'total energy current limit', 'count', 'energy'],
  [20, 'getAllowMultiSign', 'allow multi-signature', 'bool'],
  [21, 'getAllowAdaptiveEnergy', 'allow adaptive energy', 'bool'],
  [22, 'getUpdateAccountPermissionFee', 'permission update fee', 'trx'],
  [23, 'getMultiSignFee', 'multi-signature fee', 'trx'],
  [24, 'getAllowProtoFilterNum', 'allow proto filter', 'bool'],
  [25, 'getAllowAccountStateRoot', 'allow account state root', 'bool'],
  [26, 'getAllowTvmConstantinople', 'TVM constantinople', 'bool'],
  [29, 'getAdaptiveResourceLimitMultiplier', 'adaptive resource limit multiplier', 'count'],
  [30, 'getChangeDelegation', 'allow reward delegation changes', 'bool'],
  [31, 'getWitness127PayPerBlock', 'witness 127 pay per block', 'trx'],
  [32, 'getAllowTvmSolidity059', 'TVM solidity 0.5.9', 'bool'],
  [33, 'getAdaptiveResourceLimitTargetRatio', 'adaptive resource limit target ratio', 'count'],
  [35, 'getForbidTransferToContract', 'forbid transfer to contract', 'bool'],
  [39, 'getAllowShieldedTRC20Transaction', 'shielded TRC20 transactions', 'bool'],
  [40, 'getAllowPBFT', 'PBFT', 'bool'],
  [41, 'getAllowTvmIstanbul', 'TVM istanbul', 'bool'],
  [44, 'getAllowMarketTransaction', 'market transactions', 'bool'],
  [45, 'getMarketSellFee', 'market sell fee', 'trx'],
  [46, 'getMarketCancelFee', 'market cancel fee', 'trx'],
  [47, 'getMaxFeeLimit', 'max fee limit', 'trx'],
  [48, 'getAllowTransactionFeePool', 'transaction fee pool', 'bool'],
  [49, 'getAllowOptimizeBlackHole', 'optimized black hole', 'bool'],
  [51, 'getAllowNewResourceModel', 'new resource model (stake 2.0 prerequisite)', 'bool'],
  [52, 'getAllowTvmFreeze', 'TVM freeze', 'bool'],
  [53, 'getAllowAccountAssetOptimization', 'account asset optimization', 'bool'],
  [59, 'getAllowTvmVote', 'TVM vote', 'bool'],
  [60, 'getAllowTvmCompatibleEvm', 'TVM compatible EVM', 'bool'],
  [61, 'getFreeNetLimit', 'free bandwidth per day', 'count', 'bandwidth'],
  [62, 'getTotalNetLimit', 'total bandwidth limit', 'count', 'bandwidth'],
  [63, 'getAllowTvmLondon', 'TVM london', 'bool'],
  [65, 'getAllowHigherLimitForMaxCpuTimeOfOneTx', 'higher cpu time limit', 'bool'],
  [66, 'getAllowAssetOptimization', 'asset optimization', 'bool'],
  [67, 'getAllowNewReward', 'new reward algorithm', 'bool'],
  [68, 'getMemoFee', 'memo fee', 'trx'],
  [69, 'getAllowDelegateOptimization', 'delegate optimization', 'bool'],
  [70, 'getUnfreezeDelayDays', 'unstake delay', 'days'],
  [71, 'getAllowOptimizedReturnValueOfChainId', 'optimized chain id return value', 'bool'],
  [72, 'getAllowDynamicEnergy', 'dynamic energy', 'bool'],
  [73, 'getDynamicEnergyThreshold', 'dynamic energy threshold', 'count', 'energy'],
  [74, 'getDynamicEnergyIncreaseFactor', 'dynamic energy increase factor', 'count', '/ 10000'],
  [75, 'getDynamicEnergyMaxFactor', 'dynamic energy max factor', 'count', '/ 10000'],
  [76, 'getAllowTvmShangHai', 'TVM shanghai', 'bool'],
  [77, 'getAllowCancelAllUnfreezeV2', 'cancel all unstakes', 'bool'],
  [78, 'getMaxDelegateLockPeriod', 'max delegate lock period', 'blocks'],
  [79, 'getAllowOldRewardOpt', 'old reward optimization', 'bool'],
  [81, 'getAllowEnergyAdjustment', 'energy adjustment', 'bool'],
  [82, 'getMaxCreateAccountTxSize', 'max create-account tx size', 'count', 'bytes'],
  [83, 'getAllowTvmCancun', 'TVM cancun', 'bool'],
  [87, 'getAllowStrictMath', 'strict math', 'bool'],
  [88, 'getConsensusLogicOptimization', 'consensus logic optimization', 'bool'],
  [89, 'getAllowTvmBlob', 'TVM blob', 'bool'],
  [92, 'getProposalExpireTime', 'proposal expiry time', 'ms'],
  [94, 'getAllowTvmSelfdestructRestriction', 'TVM selfdestruct restriction', 'bool'],
  [95, 'getAllowTvmPrague', 'TVM prague', 'bool'],
  [96, 'getAllowTvmOsaka', 'TVM osaka', 'bool'],
  [97, 'getAllowHardenResourceCalculation', 'harden resource calculation', 'bool'],
  [98, 'getAllowHardenExchangeCalculation', 'harden exchange calculation', 'bool'],
  [99, 'getAllowOptimizeTvmStorage', 'optimize TVM storage', 'bool'],
  [102, 'getAllowOptimizeTvmStorageKey', 'optimize TVM storage key', 'bool']
]

export const PARAMS: ParamDef[] = T.map(([id, key, label, format, unit]) => ({ id, key, label, format, unit }))
const byId = new Map(PARAMS.map((p) => [p.id, p]))
const byKey = new Map(PARAMS.map((p) => [p.key, p]))

export const paramById = (id: number): ParamDef | undefined => byId.get(id)
export const paramByKey = (key: string): ParamDef | undefined => byKey.get(key)

/** Chain parameters the fee model / delegation / history code reads today (see estimate.ts, tron.ts, history.ts). */
export const FEE_MODEL_KEYS: readonly string[] = [
  'getTransactionFee',
  'getEnergyFee',
  'getCreateAccountFee',
  'getCreateNewAccountFeeInSystemContract',
  'getMemoFee',
  'getMultiSignFee',
  'getUpdateAccountPermissionFee',
  'getMaxDelegateLockPeriod',
  'getFreeNetLimit',
  'getTotalNetLimit',
  'getMaxFeeLimit',
  'getUnfreezeDelayDays'
]
export const usedByFeeModel = (key: string): boolean => FEE_MODEL_KEYS.includes(key)

/** active super representatives on mainnet (a proposal needs 19 of 27 approvals); display only */
export const ACTIVE_SRS = 27
export const APPROVALS_NEEDED = 19

const SUN = 1_000_000
const BLOCK_MS = 3000

/** decimal string with grouping and no float noise: 1234567.5 -> "1,234,567.5" */
function num(n: number, maxDecimals = 6): string {
  if (!Number.isFinite(n)) return String(n)
  const [i, f = ''] = n.toFixed(maxDecimals).split('.')
  const frac = f.replace(/0+$/, '')
  const sign = i.startsWith('-') ? '-' : ''
  const digits = i.replace('-', '').replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return sign + digits + (frac ? '.' + frac : '')
}

/** 90_000 ms -> "1 m 30 s"; at most two units */
export function duration(ms: number): string {
  if (ms <= 0) return '0 s'
  if (ms < 1000) return `${ms} ms`
  const units: [string, number][] = [
    ['d', 86_400_000],
    ['h', 3_600_000],
    ['m', 60_000],
    ['s', 1000]
  ]
  const parts: string[] = []
  let rest = ms
  for (const [u, size] of units) {
    const n = Math.floor(rest / size)
    if (n > 0 && parts.length < 2) parts.push(`${n} ${u}`)
    rest -= n * size
  }
  return parts.join(' ') || `${ms} ms`
}

/** human readable value of a parameter (raw value as the node gives it) */
export function formatParam(format: ParamFormat, value: number, unit?: string): string {
  switch (format) {
    case 'trx':
      return `${num(value / SUN)} trx`
    case 'sunPer':
      return `${num(value, 0)} ${unit ?? 'sun'}`
    case 'bool':
      return value === 1 ? 'on' : value === 0 ? 'off' : `${value}`
    case 'ms':
      return duration(value)
    case 'blocks':
      return `${num(value, 0)} blocks (${duration(value * BLOCK_MS)})`
    case 'days':
      return `${num(value, 0)} days`
    case 'count':
      return unit ? `${num(value, 0)} ${unit}` : num(value, 0)
  }
}

/** format by proposal parameter id, with a visible fallback for ids missing from the table */
export function formatById(id: number, value: number): { label: string; display: string; known: boolean } {
  const def = paramById(id)
  if (!def) return { label: `parameter #${id}`, display: `${num(value, 0)} (raw)`, known: false }
  return { label: def.label, display: formatParam(def.format, value, def.unit), known: true }
}

// ---- proposals ----

export type ProposalState = 'PENDING' | 'APPROVED' | 'DISAPPROVED' | 'CANCELED'
export type ProposalStatus = 'open' | 'approved' | 'expired' | 'rejected'

export interface ProposalLike {
  id: number
  state: string
  createTime: number
  expiration: number
}

/** node state wins; a PENDING proposal past its expiration is expired; disapproved / canceled are rejected */
export function proposalStatus(p: Pick<ProposalLike, 'state' | 'expiration'>, now: number): ProposalStatus {
  switch (p.state) {
    case 'APPROVED':
      return 'approved'
    case 'DISAPPROVED':
    case 'CANCELED':
      return 'rejected'
    default:
      return p.expiration > 0 && p.expiration <= now ? 'expired' : 'open'
  }
}

export type ProposalFilter = 'all' | ProposalStatus

/** newest first (by id), optionally only one status */
export function filterProposals<T extends ProposalLike>(list: T[], filter: ProposalFilter, now: number): T[] {
  const sorted = [...list].sort((a, b) => b.id - a.id)
  return filter === 'all' ? sorted : sorted.filter((p) => proposalStatus(p, now) === filter)
}

export function statusCounts(list: ProposalLike[], now: number): Record<ProposalFilter, number> {
  const c: Record<ProposalFilter, number> = { all: list.length, open: 0, approved: 0, expired: 0, rejected: 0 }
  for (const p of list) c[proposalStatus(p, now)]++
  return c
}

/** time left until an open proposal expires, e.g. "1 d 2 h"; empty when not open */
export function expiresIn(p: Pick<ProposalLike, 'state' | 'expiration'>, now: number): string {
  return proposalStatus(p, now) === 'open' ? duration(p.expiration - now) : ''
}

export interface ChangeRef {
  proposalId: number
  time: number
  value: number
}

/**
 * For every parameter id, the newest APPROVED proposal that sets it (by create time, id as tie break).
 * Parameters never changed by a proposal (genesis values) are absent.
 */
export function lastChanges(
  proposals: (ProposalLike & { changes: { id: number; value: number }[] })[]
): Map<number, ChangeRef> {
  const out = new Map<number, ChangeRef>()
  for (const p of proposals) {
    if (p.state !== 'APPROVED') continue
    for (const c of p.changes) {
      const prev = out.get(c.id)
      if (!prev || p.createTime > prev.time || (p.createTime === prev.time && p.id > prev.proposalId)) {
        out.set(c.id, { proposalId: p.id, time: p.createTime, value: c.value })
      }
    }
  }
  return out
}

export interface ParamRow {
  key: string
  /** proposal id of the parameter; undefined for chain state that proposals cannot change or unknown keys */
  id?: number
  label: string
  value: number
  display: string
  known: boolean
  usedByApp: boolean
  changedBy?: ChangeRef
}

/** chain parameters (getchainparameters list) joined with the table and the proposal history; a missing value is 0 */
export function paramRows(
  chain: { key: string; value?: number }[],
  changes: Map<number, ChangeRef> = new Map()
): ParamRow[] {
  return chain.map((c) => {
    const def = paramByKey(c.key)
    const value = Number(c.value ?? 0)
    if (!def) {
      const label = c.key
        .replace(/^get/, '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
      return { key: c.key, label, value, display: num(value, 0), known: false, usedByApp: usedByFeeModel(c.key) }
    }
    return {
      key: c.key,
      id: def.id,
      label: def.label,
      value,
      display: formatParam(def.format, value, def.unit),
      known: true,
      usedByApp: usedByFeeModel(c.key),
      changedBy: changes.get(def.id)
    }
  })
}
