/**
 * Auto sweeper engine (ADR 0052). Profiles live in autosweep.json next to keys.json (override AUTOSWEEP_FILE); armed
 * state lives in memory only (a restart disarms; arming again asks again on mainnet).
 *
 * Triggers: live-mode hits on member addresses, and a periodic scan per profile. One worker for all profiles (members
 * one after another; the payer's lending budget stays simple, ADR 0050). Decisions come from shared/autoSweep.ts;
 * this file reads the facts and executes the steps. Txs are signed inside `withStanding`, so on mainnet they use the
 * profile's standing approval instead of a dialog; spending policies still run on each.
 */
import { BrowserWindow, dialog } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writePrivate } from './files'
import { keysPath, listKeys } from './key'
import * as vault from './vault'
import * as tron from './tron'
import { getNetwork, onNetworkChange } from './client'
import { tokensFor } from './tokens'
import { contactsFor } from './contacts'
import { estimateTx } from './estimate'
import { txReceipt } from './history'
import { fresh } from './requestCache'
import { withPriority } from './ratelimit'
import { onLiveHits } from './live'
import { hasStanding, revokeStanding, storeStanding, withStanding } from './txApproval'
import { toRawUnits } from '../shared/units'
import { sendAllAmount } from '../shared/feeRun'
import { BANDWIDTH, TRX, balanceString, sweepTrxAmount, type SweepStep } from '../shared/fleet'
import {
  TRX_BYTES,
  addSwept,
  addUsage,
  backoffMs,
  decideMember,
  profileError,
  profileId,
  profileKey,
  usageToday,
  type AutoCosts,
  type AutoDecision,
  type AutoLogEntry,
  type AutoMemberFacts,
  type AutoMemberRow,
  type AutoMemo,
  type AutoPayerFacts,
  type AutoProfile,
  type AutoProfileView,
  type AutoSweepState,
  type AutoUsage
} from '../shared/autoSweep'
import type { Balances, PublicKey, TxResult } from '../shared/types'

export const autoSweepPath = (): string => process.env.AUTOSWEEP_FILE || join(dirname(keysPath()), 'autosweep.json')

interface Stored {
  profile: AutoProfile
  usage?: AutoUsage
}

interface MemberRt {
  memo: AutoMemo
  row: AutoMemberRow
  failures: number
  dirty: boolean
}

interface Runtime {
  id: string
  /** standing approval id ('' on testnets: nothing asks there) */
  approval: string
  /** mainnet: members the approval covers (a member added later would open a dialog per tx) */
  covered?: Set<string>
  key: string
  status: 'armed' | 'running' | 'paused'
  reason?: string
  members: Map<string, MemberRt>
  lastScan?: number
  nextScan: number
  costs?: { at: number; costs: AutoCosts }
}

const MAX_LOG = 500
const TICK_MS = 5_000
const COSTS_TTL_MS = 10 * 60_000
const DEFAULT_COSTS: AutoCosts = { tokenEnergy: 65_000, tokenBytes: 345, tokenFeeTrx: 15, trxFeeTrx: 0.3, trxBytes: TRX_BYTES }

let stored: Stored[] | null = null
const armed = new Map<string, Runtime>()
const log: AutoLogEntry[] = []
let timer: NodeJS.Timeout | undefined
let working = false

// ---------- storage ----------

function load(): Stored[] {
  if (stored) return stored
  try {
    const raw = existsSync(autoSweepPath()) ? JSON.parse(readFileSync(autoSweepPath(), 'utf8')) : {}
    stored = (Array.isArray(raw.profiles) ? raw.profiles : []).filter((s: any) => s?.profile && !profileError(s.profile))
  } catch {
    stored = []
  }
  return stored!
}

function save(): void {
  writePrivate(autoSweepPath(), JSON.stringify({ version: 1, profiles: load() }, null, 2))
}

const find = (id: string): Stored | undefined => load().find((s) => profileId(s.profile) === id)

// ---------- events ----------

function send(): void {
  const st = autoSweepState()
  for (const w of BrowserWindow?.getAllWindows?.() ?? []) w.webContents.send('autosweep-status', st)
}

function note(profile: string, text: string, o: Partial<AutoLogEntry> = {}): void {
  log.push({ at: Date.now(), profile, text, level: 'info', ...o })
  if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG)
  if (o.level === 'error') console.warn(`[autosweep] ${profile}: ${text}`)
}

// ---------- validation ----------

function groupMembers(p: AutoProfile): PublicKey[] {
  return listKeys().filter((k) => k.group === p.group)
}

/** Checks that need this app's keys, contacts and tokens (shape checks are in profileError). */
function checkProfile(p: AutoProfile): void {
  const e = profileError(p)
  if (e) throw new Error(e)
  const keys = listKeys()
  const members = keys.filter((k) => k.group === p.group)
  if (!members.length) throw new Error(`Group ${p.group} has no addresses (is the vault unlocked?)`)
  if (members.some((k) => k.address === p.destination)) throw new Error('The destination is in the group: pick an address outside it')
  const own = keys.find((k) => k.address === p.destination && k.canSign)
  const contact = contactsFor(p.network).some((c) => c.address === p.destination)
  if (!own && !contact) throw new Error('The destination must be one of your signable keys or a saved contact')
  const payer = keys.find((k) => k.id === p.payerId)
  if (!payer || !payer.canSign || payer.ledger) throw new Error('The gas payer must be a signable key here (not watch-only, not Ledger)')
  if (payer.group === p.group) throw new Error('The gas payer is in the group: pick a payer outside it')
  const listed = new Set(tokensFor(p.network).map((t) => t.id))
  for (const a of p.assets) if (a !== TRX && !listed.has(a)) throw new Error(`Unknown token ${a}: add it first`)
}

// ---------- public API (IPC) ----------

export function autoSweepState(): AutoSweepState {
  const profiles: AutoProfileView[] = load().map((s) => {
    const id = profileId(s.profile)
    const rt = armed.get(id)
    return {
      id,
      profile: s.profile,
      status: rt ? rt.status : 'off',
      reason: rt?.reason,
      usage: usageToday(s.usage, Date.now()),
      lastScan: rt?.lastScan,
      nextScan: rt?.nextScan,
      members: rt ? [...rt.members.values()].map((m) => m.row) : []
    }
  })
  return { profiles, log: log.slice(-200) }
}

export function autoSweepSave(p: AutoProfile): AutoSweepState {
  checkProfile(p)
  const id = profileId(p)
  const list = load()
  const i = list.findIndex((s) => profileId(s.profile) === id)
  const clean: AutoProfile = {
    network: p.network, group: p.group, destination: p.destination, assets: [...new Set(p.assets)], min: { ...p.min },
    settleSec: p.settleSec, gas: p.gas, payerId: p.payerId, lend: p.lend, waitTimeoutMin: p.waitTimeoutMin,
    onTimeout: p.onTimeout, caps: { ...p.caps }, scanMin: p.scanMin
  }
  if (i >= 0) list[i] = { ...list[i], profile: clean }
  else list.push({ profile: clean })
  save()
  const rt = armed.get(id)
  if (rt && rt.key !== profileKey(clean)) disarm(id, 'profile changed: arm again')
  else if (rt) rt.nextScan = Date.now()
  send()
  return autoSweepState()
}

export function autoSweepDelete(id: string): AutoSweepState {
  if (armed.has(id)) disarm(id, 'deleted')
  stored = load().filter((s) => profileId(s.profile) !== id)
  save()
  send()
  return autoSweepState()
}

export async function autoSweepArm(id: string): Promise<AutoSweepState> {
  const s = find(id)
  if (!s) throw new Error('No such auto-sweep profile')
  const p = s.profile
  if (p.network !== getNetwork()) throw new Error(`This profile is for ${p.network}: switch the network first`)
  checkProfile(p)
  if (armed.has(id)) return autoSweepState()
  const members = groupMembers(p).filter((k) => k.canSign && !k.ledger)
  const payer = listKeys().find((k) => k.id === p.payerId)!
  let approval = ''
  // what the payer may do at all: zero-trx without lending (and no top-up on timeout) leaves it out entirely
  const lending = p.gas === 'zero-trx' && p.lend
  const topups = p.gas === 'trx' || p.onTimeout === 'topup'
  if (p.network === 'mainnet') {
    const tokens = tokensFor(p.network)
    const sym = (a: string) => (a === TRX ? 'TRX' : tokens.find((t) => t.id === a)?.symbol ?? a)
    const lines = [
      `network: ${p.network}`,
      `group: ${p.group} (${members.length} signable addresses)`,
      `sweep to: ${p.destination}`,
      `assets: ${p.assets.map(sym).join(', ')}`,
      `gas: ${p.gas === 'trx' ? 'TRX top-ups from the payer' : p.lend ? 'resources only; the payer activates members and lends its staked energy (reclaimed after use)' : 'resources only; nothing is sent, activated or delegated to members: they wait for their own energy and bandwidth'}`,
      `gas payer: ${payer.address} (#${payer.id}${payer.label ? ` ${payer.label}` : ''})`,
      ...(topups ? [`top-ups per day at most: ${p.caps.topupTrx} TRX`] : []),
      ...(lending ? [`activations per day at most: ${p.caps.activations} (1 TRX each)`, `per delegation at most: ${p.caps.lendTrx} TRX of stake, no lock`] : []),
      ...(!topups && !lending ? ['the gas payer signs nothing'] : []),
      '',
      'Until you disarm it, lock the vault, switch the network or quit, these transactions are signed',
      'without asking again. Spending policies still apply. Any other transaction still asks.'
    ]
    const opts = {
      type: 'warning' as const,
      title: 'Arm auto sweep',
      message: `Sweep group ${p.group} automatically?`,
      detail: lines.join('\n'),
      buttons: ['Cancel', 'Arm'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    }
    const win = BrowserWindow.getFocusedWindow()
    const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
    if (r.response !== 1) throw new Error('Cancelled in the confirmation dialog')
    approval = storeStanding({
      network: p.network,
      members: new Set(members.map((k) => k.address)),
      destination: p.destination,
      payer: payer.address,
      assets: new Set(p.assets),
      lendMax: lending ? toRawUnits(String(p.caps.lendTrx), 6) : 0n,
      topupPerDay: topups ? toRawUnits(String(p.caps.topupTrx), 6) : 0n,
      activationsPerDay: lending ? p.caps.activations : 0
    })
  }
  const rt: Runtime = {
    id, approval, key: profileKey(p), status: 'armed', members: new Map(), nextScan: Date.now(),
    covered: approval ? new Set(members.map((k) => k.address)) : undefined
  }
  armed.set(id, rt)
  note(id, `armed: ${members.length} addresses → ${p.destination}`)
  await recover(rt, p).catch((e) => note(id, `reclaiming earlier delegations failed: ${e.message}`, { level: 'error' }))
  start()
  send()
  return autoSweepState()
}

export function autoSweepDisarm(id: string): AutoSweepState {
  disarm(id, 'disarmed')
  send()
  return autoSweepState()
}

export function autoSweepScan(id: string): AutoSweepState {
  const rt = armed.get(id)
  if (!rt) throw new Error('Not armed')
  rt.nextScan = Date.now()
  kick()
  return autoSweepState()
}

/** Reclaim delegations from the payer to this group still out (also when not armed: then each tx asks on mainnet). */
export async function autoSweepReclaim(id: string): Promise<AutoSweepState> {
  const s = find(id)
  if (!s) throw new Error('No such auto-sweep profile')
  if (s.profile.network !== getNetwork()) throw new Error(`This profile is for ${s.profile.network}: switch the network first`)
  await recover(armed.get(id) ?? { id, approval: '' }, s.profile)
  send()
  return autoSweepState()
}

function disarm(id: string, why: string): void {
  const rt = armed.get(id)
  if (!rt) return
  if (rt.approval) revokeStanding(rt.approval)
  armed.delete(id)
  note(id, why)
  if (!armed.size && timer) {
    clearInterval(timer)
    timer = undefined
  }
}

// ---------- loop ----------

function start(): void {
  if (!timer) timer = setInterval(kick, TICK_MS)
  kick()
}

function kick(): void {
  if (working) return
  working = true
  work()
    .catch((e) => console.warn('[autosweep] loop failed', e))
    .finally(() => {
      working = false
      send()
    })
}

async function work(): Promise<void> {
  for (const rt of [...armed.values()]) {
    if (!armed.has(rt.id)) continue
    const s = find(rt.id)
    if (!s) {
      disarm(rt.id, 'profile removed')
      continue
    }
    const p = s.profile
    if (p.network !== getNetwork()) {
      pause(rt, `network is ${getNetwork()}, profile is for ${p.network}`)
      continue
    }
    if (vault.status().exists && !vault.isUnlocked()) {
      pause(rt, 'vault locked')
      continue
    }
    if (rt.approval && !hasStanding(rt.approval)) {
      disarm(rt.id, 'approval cleared (vault lock or network change): arm again')
      continue
    }
    const now = Date.now()
    const scan = now >= rt.nextScan
    if (scan) {
      rt.lastScan = now
      rt.nextScan = now + p.scanMin * 60_000
    }
    const keys = groupMembers(p)
    for (const k of keys) if (!rt.members.has(k.address)) rt.members.set(k.address, newMember(k))
    for (const a of [...rt.members.keys()]) if (!keys.some((k) => k.address === a)) rt.members.delete(a)
    const due = keys.filter((k) => {
      const m = rt.members.get(k.address)!
      return scan || m.dirty || (m.row.nextCheck !== undefined && m.row.nextCheck <= now)
    })
    if (!due.length) {
      if (rt.status === 'paused' || rt.status === 'running') rt.status = 'armed', rt.reason = undefined
      continue
    }
    rt.status = 'running'
    rt.reason = undefined
    send()
    try {
      await runProfile(rt, s, due)
    } catch (e: any) {
      note(rt.id, `scan failed: ${e.message}`, { level: 'error' })
      rt.nextScan = Math.min(rt.nextScan, Date.now() + 60_000)
    }
    if (armed.has(rt.id) && rt.status === 'running') rt.status = 'armed'
  }
}

function pause(rt: Runtime, why: string): void {
  if (rt.status !== 'paused' || rt.reason !== why) note(rt.id, `paused: ${why}`)
  rt.status = 'paused'
  rt.reason = why
}

function newMember(k: PublicKey): MemberRt {
  return { memo: {}, failures: 0, dirty: true, row: { id: k.id, address: k.address, label: k.label, state: 'idle' } }
}

/** Live hits: an incoming transfer or delegation to a member makes it due now. */
onLiveHits((hits) => {
  let any = false
  for (const rt of armed.values()) {
    for (const h of hits) {
      const m = rt.members.get(h.address)
      if (m && h.direction === 'in') {
        m.dirty = true
        any = true
      }
    }
  }
  if (any) setTimeout(kick, 3000) // the balance read must see the block
})

onNetworkChange(() => {
  for (const rt of armed.values()) if (rt.approval) disarm(rt.id, 'network changed: arm again')
  send()
})

// ---------- one profile ----------

const read = (address: string): Promise<Balances> => withPriority('low', () => fresh(() => tron.balances(address)))

async function payerFacts(p: AutoProfile, needStake: boolean): Promise<AutoPayerFacts | undefined> {
  const k = listKeys().find((x) => x.id === p.payerId)
  if (!k) return undefined
  const [b, r, d] = await Promise.all([
    read(k.address),
    needStake ? withPriority('low', () => tron.stakeRatios(k.address)) : Promise.resolve(undefined),
    needStake ? withPriority('low', () => fresh(() => tron.delegationInfo(k.address))) : Promise.resolve(undefined)
  ])
  return {
    id: k.id,
    address: k.address,
    trx: b.trx,
    energyPerTrx: r?.energyPerTrx ?? 0,
    netPerTrx: r?.netPerTrx ?? 0,
    maxEnergyTrx: d?.maxDelegatable.energy ?? 0,
    maxBandwidthTrx: d?.maxDelegatable.bandwidth ?? 0
  }
}

function facts(k: PublicKey, b: Balances, p: AutoProfile): AutoMemberFacts {
  const tokens = tokensFor(p.network)
  return {
    id: k.id,
    address: k.address,
    label: k.label,
    canSign: k.canSign,
    ledger: !!k.ledger,
    activated: b.activated,
    trx: b.trx,
    tokens: b.tokens
      .filter((t) => t.balance !== null && p.assets.includes(t.id))
      .map((t) => ({ id: t.id, symbol: t.symbol, decimals: tokens.find((x) => x.id === t.id)?.decimals ?? 6, balance: t.balance! })),
    energyLeft: Math.max(0, b.energy.limit - b.energy.used),
    bandwidthLeft: Math.max(0, b.bandwidth.limit - b.bandwidth.used)
  }
}

/** Fee of one token transfer to the destination, estimated on a member that holds the token. */
async function costsFor(rt: Runtime, p: AutoProfile, sample?: AutoMemberFacts): Promise<AutoCosts> {
  if (rt.costs && Date.now() - rt.costs.at < COSTS_TTL_MS) return rt.costs.costs
  const tok = sample?.tokens.find((t) => t.balance > 0)
  if (!sample || !sample.activated || !tok) return rt.costs?.costs ?? DEFAULT_COSTS
  try {
    const e = await withPriority('low', () => estimateTx('sendToken', sample.id, [tok.id, p.destination, balanceString(tok.balance, tok.decimals)]))
    const short = e.energy.required - e.energy.available
    const fee = short > 0 ? (e.energy.burnTrx / short) * e.energy.required + e.bandwidth.burnTrx : e.totalTrx
    const costs: AutoCosts = {
      tokenEnergy: e.energy.required > 0 ? e.energy.required : DEFAULT_COSTS.tokenEnergy,
      tokenBytes: e.bytes > 0 ? e.bytes : DEFAULT_COSTS.tokenBytes,
      tokenFeeTrx: fee > 0 ? Math.ceil(fee * 100) / 100 : DEFAULT_COSTS.tokenFeeTrx,
      trxFeeTrx: DEFAULT_COSTS.trxFeeTrx,
      trxBytes: TRX_BYTES
    }
    rt.costs = { at: Date.now(), costs }
    return costs
  } catch (e: any) {
    note(rt.id, `fee estimate failed (${e.message}): using defaults`, { level: 'error' })
    return rt.costs?.costs ?? DEFAULT_COSTS
  }
}

async function runProfile(rt: Runtime, s: Stored, due: PublicKey[]): Promise<void> {
  const p = s.profile
  const payer = await payerFacts(p, p.gas === 'zero-trx' && p.lend)
  for (const k of due) {
    if (!armed.has(rt.id) || getNetwork() !== p.network) return
    if (vault.status().exists && !vault.isUnlocked()) return pause(rt, 'vault locked')
    const m = rt.members.get(k.address)!
    m.dirty = false
    if (m.row.state === 'failed' && m.row.nextCheck && m.row.nextCheck > Date.now()) continue
    if (rt.covered && !rt.covered.has(k.address)) {
      m.row = { ...m.row, state: 'skip', reason: 'added after arming: arm again', nextCheck: undefined }
      continue
    }
    let b: Balances
    try {
      b = await read(k.address)
    } catch (e: any) {
      m.row = { ...m.row, reason: `balance read failed: ${e.message}`, nextCheck: Date.now() + 60_000 }
      continue
    }
    const f = facts(k, b, p)
    const costs = await costsFor(rt, p, f)
    const now = Date.now()
    const d = decideMember(f, p, { now, payer, costs, usage: usageToday(s.usage, now), memo: m.memo })
    await apply(rt, s, k, m, f, d)
  }
}

async function apply(rt: Runtime, s: Stored, k: PublicKey, m: MemberRt, f: AutoMemberFacts, d: AutoDecision): Promise<void> {
  const now = Date.now()
  const p = s.profile
  const label = k.label ?? k.address
  switch (d.kind) {
    case 'idle':
      m.memo = {}
      m.row = { ...m.row, state: m.row.state === 'swept' ? 'swept' : 'idle', reason: undefined, nextCheck: undefined }
      return
    case 'skip':
      m.row = { ...m.row, state: 'skip', reason: d.reason, nextCheck: undefined }
      return
    case 'settle':
      m.memo.firstSeen ??= now
      m.row = { ...m.row, state: 'settle', reason: 'deposit seen, settling', nextCheck: d.until }
      return
    case 'wait':
      m.memo.firstSeen ??= now
      if (!d.until) m.memo.waitingSince ??= now
      if (d.stuck && m.row.state !== 'stuck') note(rt.id, `${label}: ${d.reason}`, { level: 'error', address: k.address })
      m.row = { ...m.row, state: d.stuck ? 'stuck' : 'wait', reason: d.reason, nextCheck: d.until ?? now + p.scanMin * 60_000 }
      return
  }
  m.row = { ...m.row, state: d.kind === 'activate' ? 'activating' : 'sweeping', reason: undefined }
  send()
  const r = await withStanding(rt.approval, () => execute(rt, p, f, d.steps))
  const after = Date.now()
  // count what went out, not what was planned (a failed top-up is not spent)
  const sent: AutoDecision = d.kind === 'sweep' ? { ...d, topUp: r.paid.topup ? d.topUp : 0, activate: r.paid.activate } : d
  if (d.kind === 'sweep' || r.paid.activate) s.usage = addUsage(usageToday(s.usage, after), sent, after)
  for (const x of r.swept) s.usage = addSwept(usageToday(s.usage, after), x.asset, x.amount, after)
  save()
  if (r.error) {
    m.failures++
    m.row = { ...m.row, state: 'failed', reason: r.error, lastAt: after, lastText: r.error, nextCheck: after + backoffMs(m.failures) }
    note(rt.id, `${label}: ${r.error}`, { level: 'error', address: k.address })
    return
  }
  m.failures = 0
  if (d.kind === 'activate') {
    // activated: now it waits for resources
    m.memo.waitingSince ??= after
    m.row = { ...m.row, state: 'wait', reason: 'activated, waiting for energy', lastAt: after, lastText: 'activated', nextCheck: after + p.scanMin * 60_000 }
    return
  }
  m.memo = {}
  const text = r.swept.map((x) => `${x.amount} ${x.symbol}`).join(', ') || 'nothing left to move'
  m.row = { ...m.row, state: 'swept', reason: undefined, lastAt: after, lastText: `swept ${text}`, nextCheck: undefined }
}

// ---------- executing steps ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitReceipt(txid: string, timeoutMs = 90_000): Promise<string | undefined> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    await sleep(3000)
    const r = await txReceipt(txid).catch(() => undefined)
    if (r?.found) return r.result ?? 'SUCCESS'
  }
  return undefined
}

async function waitBalance(address: string, ok: (b: Balances) => boolean, timeoutMs = 30_000): Promise<Balances | undefined> {
  const end = Date.now() + timeoutMs
  let last: Balances | undefined
  for (;;) {
    last = await withPriority('high', () => fresh(() => tron.balances(address))).catch(() => last)
    if ((last && ok(last)) || Date.now() >= end) return last
    await sleep(3000)
  }
}

const resourceOf = (asset: string) => (asset === BANDWIDTH ? 'BANDWIDTH' : 'ENERGY') as 'ENERGY' | 'BANDWIDTH'

interface ExecResult {
  error?: string
  swept: { asset: string; symbol: string; amount: number }[]
  /** payer steps that went out */
  paid: { topup: boolean; activate: boolean }
}

/**
 * One member's steps, in order: gas (top-up, or activate + lend), token transfers (each waits for its block), the TRX
 * left, and always the reclaims of what was lent in this attempt, also after a failure.
 */
async function execute(rt: Runtime, p: AutoProfile, f: AutoMemberFacts, steps: SweepStep[]): Promise<ExecResult> {
  const swept: ExecResult['swept'] = []
  const paid = { topup: false, activate: false }
  const lent = new Set<string>()
  const label = f.label ?? f.address
  const sign = (fn: () => Promise<TxResult>) => withPriority('high', fn)
  const check = (s: SweepStep, r: TxResult): string | undefined => {
    if (r.pending) return 'needs more signatures (sign-tx tab)'
    if (!r.ok) return r.message ?? 'broadcast failed'
    note(rt.id, `${label}: ${s.kind} ${s.amount} ${s.symbol}`, { address: f.address, txid: r.txid })
    return undefined
  }
  const confirmed = async (r: TxResult): Promise<string | undefined> => {
    const got = await waitReceipt(r.txid)
    return got === 'SUCCESS' ? undefined : got ? `failed on chain: ${got.toLowerCase()}` : 'not in a block yet'
  }
  const reclaimAll = async () => {
    for (const s of steps.filter((x) => x.kind === 'reclaim')) {
      if (!lent.has(s.asset)) continue
      try {
        const r = await sign(() => tron.undelegate(s.signerId, f.address, Number(s.amount), resourceOf(s.asset)))
        const e = check(s, r)
        if (e) note(rt.id, `${label}: reclaim ${s.asset} failed: ${e} (use reclaim all)`, { level: 'error', address: f.address })
      } catch (e: any) {
        note(rt.id, `${label}: reclaim ${s.asset} failed: ${e.message} (use reclaim all)`, { level: 'error', address: f.address })
      }
    }
  }
  try {
    for (const s of steps) {
      if (s.kind === 'reclaim') continue // done in reclaimAll
      if (s.kind === 'activate') {
        const r = await sign(() => tron.activateAccount(s.signerId, f.address))
        if (r.ok) paid.activate = true
        const e = check(s, r) ?? (await confirmed(r))
        if (e) return { error: `activate: ${e}`, swept, paid }
        await waitBalance(f.address, (b) => b.activated)
        continue
      }
      if (s.kind === 'lend') {
        const r = await sign(() => tron.delegate(s.signerId, f.address, Number(s.amount), resourceOf(s.asset), 0))
        const e = check(s, r)
        if (e) return { error: `lend ${s.asset}: ${e}`, swept, paid }
        lent.add(s.asset)
        const c = await confirmed(r)
        if (c) return { error: `lend ${s.asset}: ${c}`, swept, paid }
        continue
      }
      if (s.kind === 'topup') {
        const before = (await waitBalance(f.address, () => true, 0))?.trx ?? 0
        const amt = Number(s.amount)
        const r = await sign(() => tron.sendTrx(s.signerId, f.address, amt))
        if (r.ok) paid.topup = true
        const e = check(s, r)
        if (e) return { error: `top-up: ${e}`, swept, paid }
        const b = await waitBalance(f.address, (x) => x.trx >= before + amt - 1e-6)
        if (!b || b.trx < before + amt - 1e-6) return { error: 'top-up not visible on chain yet', swept, paid }
        continue
      }
      const b = await waitBalance(f.address, () => true, 0)
      if (!b) return { error: 'could not read the balance', swept, paid }
      if (s.kind === 'token') {
        const have = b.tokens.find((t) => t.id === s.asset)?.balance ?? 0
        if (!(have > 0)) continue
        const amount = balanceString(have, s.decimals)
        const r = await sign(() => tron.sendToken(f.id, s.asset, p.destination, amount))
        const e = check({ ...s, amount }, r) ?? (await confirmed(r))
        if (e) return { error: `send ${s.symbol}: ${e}`, swept, paid }
        swept.push({ asset: s.asset, symbol: s.symbol, amount: Number(amount) })
        continue
      }
      // TRX last: what is there now minus the fee of this very transfer (shared/feeRun.ts)
      const probe = Math.max(0.000001, Math.floor((b.trx - 1.2) * 1e6) / 1e6)
      const est = await withPriority('high', () => estimateTx('sendTrx', f.id, [p.destination, probe])).catch(() => undefined)
      // zero-trx burns nothing: leave the TRX for a later scan when the transfer would burn bandwidth
      if (p.gas === 'zero-trx' && (!est || est.totalTrx > 0)) {
        note(rt.id, `${label}: TRX left for later (no bandwidth to send it without a fee)`, { address: f.address })
        continue
      }
      const amount = est ? sendAllAmount(b.trx, est, probe) : sweepTrxAmount(b.trx, DEFAULT_COSTS.trxFeeTrx)
      if (!(amount > 0)) continue
      const r = await sign(() => tron.sendTrx(f.id, p.destination, amount))
      const e = check({ ...s, amount: String(amount) }, r)
      if (e) return { error: `send TRX: ${e}`, swept, paid }
      swept.push({ asset: TRX, symbol: 'TRX', amount })
    }
    return { swept, paid }
  } catch (e: any) {
    return { error: e?.message ?? String(e), swept, paid }
  } finally {
    if (lent.size) await reclaimAll()
  }
}

/** Delegations from the payer to members still out (a crash, a stopped run): reclaim them first (ADR 0050). */
async function recover(rt: Pick<Runtime, 'id' | 'approval'>, p: AutoProfile): Promise<void> {
  const payer = listKeys().find((k) => k.id === p.payerId)
  if (!payer) return
  const members = new Set(groupMembers(p).map((k) => k.address))
  const d = await withPriority('high', () => fresh(() => tron.delegationInfo(payer.address)))
  const out = d.out.filter((x) => members.has(x.address) && !x.lockedUntil)
  for (const x of out) {
    const r = await withStanding(rt.approval, () => withPriority('high', () => tron.undelegate(payer.id, x.address, x.amount, x.resource)))
    note(rt.id, r.ok ? `reclaimed ${x.amount} TRX of ${x.resource.toLowerCase()} from ${x.address}` : `reclaim from ${x.address} failed: ${r.message}`, {
      level: r.ok ? 'info' : 'error',
      address: x.address,
      txid: r.txid
    })
  }
}
