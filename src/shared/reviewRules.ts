/** Action-specific findings for the pre-sign review screen (pure, W7). Amount / recipient rules: review.ts / sendSafety.ts. */
import type { Permission, SafetyFinding } from './types'
import type { RentQuote } from './rental'

const f = (
  rule: SafetyFinding['rule'],
  severity: SafetyFinding['severity'],
  message: string,
  needsConfirm = false
): SafetyFinding => ({ rule, severity, message, needsConfirm })

/** stake: above the balance fails; leaving less than 1 trx leaves nothing for fees */
export function assessStake(amount: number, balance: number | null): SafetyFinding[] {
  if (balance === null || !(amount > 0)) return []
  if (amount > balance) return [f('amount', 'high', `amount is above the trx balance (${balance}): the tx will fail`)]
  if (balance - amount < 1) return [f('amount', 'medium', 'leaves less than 1 trx liquid: later fees cannot be paid from the balance')]
  return []
}

/** unstake: above the staked amount fails; votes shrink when tron power drops under the votes cast */
export function assessUnstake(amount: number, staked: number | null, power: number, votesCast: number): SafetyFinding[] {
  const out: SafetyFinding[] = []
  if (!(amount > 0)) return out
  if (staked !== null && amount > staked) {
    out.push(f('amount', 'high', `amount is above the staked ${staked} trx for this resource: the tx will fail`))
  }
  if (votesCast > 0 && power - amount < votesCast) {
    out.push(f('resource', 'medium', 'tron power drops below the votes cast: the network reduces your votes'))
  }
  return out
}

/** withdraw unstaked: nothing unlocked yet */
export function assessWithdraw(ready: number): SafetyFinding[] {
  return ready > 0 ? [] : [f('amount', 'low', 'nothing is unlocked yet: this tx withdraws 0 trx')]
}

/** cancel unstakes: no entries */
export function assessCancel(pending: number): SafetyFinding[] {
  return pending > 0 ? [] : [f('amount', 'low', 'no pending unstake: nothing to cancel')]
}

/** delegate: above max fails; a lock cannot be undone before it ends */
export function assessDelegate(amount: number, max: number | null, lockDays: number): SafetyFinding[] {
  const out: SafetyFinding[] = []
  if (max !== null && amount > max) out.push(f('amount', 'high', `amount is above what you can delegate (${max} trx): the tx will fail`))
  if (lockDays > 0) out.push(f('resource', 'medium', `locked for ${lockDays} day(s): you cannot reclaim before the lock ends`))
  return out
}

/** undelegate: above what is delegated to that receiver */
export function assessUndelegate(amount: number, delegated: number | null): SafetyFinding[] {
  if (delegated !== null && amount > delegated) {
    return [f('amount', 'high', `amount is above the delegated ${delegated} trx: the tx will fail`)]
  }
  return []
}

/** vote: above tron power fails, unused power is only a note; a vote replaces all earlier votes */
export function assessVotes(total: number, power: number): SafetyFinding[] {
  const out: SafetyFinding[] = []
  if (total > power) out.push(f('amount', 'high', `votes (${total}) are above your tron power (${power}): the tx will fail`))
  else if (power - total >= 1) out.push(f('amount', 'low', `${power - total} tron power stays unused`))
  out.push(f('resource', 'info', 'this replaces all your previous votes'))
  return out
}

/** claim: only once every 24 h */
export function assessClaim(claimable: number, nextClaim: number, now = Date.now()): SafetyFinding[] {
  if (nextClaim > now) return [f('resource', 'high', 'rewards were claimed less than 24 h ago: the tx will fail')]
  if (!(claimable > 0)) return [f('amount', 'low', 'nothing to claim')]
  return []
}

const UINT256_MAX = (1n << 256n) - 1n
/** contract call: unlimited approvals, value sent with the call */
export function assessCall(signature: string, values: string[], callValueSun: number | bigint): SafetyFinding[] {
  const out: SafetyFinding[] = []
  const name = signature.trim().split('(')[0]
  if (/^(approve|increaseAllowance|setApprovalForAll)$/i.test(name)) {
    const last = (values[values.length - 1] ?? '').trim()
    const big = /^true$/i.test(last) || (/^\d+$/.test(last) && BigInt(last) >= UINT256_MAX / 2n)
    if (big) out.push(f('approval', 'high', 'unlimited approval: the spender can move all of this token, now and later', true))
  }
  if (BigInt(callValueSun) > 0n) out.push(f('amount', 'medium', `sends ${Number(callValueSun) / 1e6} trx with the call`))
  return out
}

/** one line per permission: `thr 2: #1 w1, T... w1` (the caller maps addresses to labels) */
export function describePermission(p: Permission, label: (address: string) => string = (a) => a): string {
  return `thr ${p.threshold}: ${p.keys.map((k) => `${label(k.address)} w${k.weight}`).join(', ') || 'no keys'}`
}

const normPerm = (p: Permission) =>
  JSON.stringify([
    p.permission_name,
    Number(p.threshold),
    p.operations ?? '',
    p.keys.map((k) => `${k.address}:${Number(k.weight)}`).sort()
  ])

/** the permission differs from the current on-chain one (no current = new) */
export function permissionChanged(next: Permission, current?: Permission | null): boolean {
  return !current || normPerm(next) !== normPerm(current)
}

/**
 * Reachability and lock-out rules for a permission set. `own` = addresses of keys in this wallet that can sign.
 * Reachable = the weights of all keys add up to the threshold; wallet-reachable = the own keys alone do.
 */
export function assessPermissionUpdate(owner: Permission, actives: Permission[], own: string[]): SafetyFinding[] {
  const out: SafetyFinding[] = []
  const check = (p: Permission, name: string, isOwner: boolean) => {
    const total = p.keys.reduce((s, k) => s + Number(k.weight), 0)
    const mine = p.keys.filter((k) => own.includes(k.address)).reduce((s, k) => s + Number(k.weight), 0)
    if (p.keys.length === 0) out.push(f('permission', 'high', `${name} has no keys`, true))
    else if (total < p.threshold) {
      out.push(f('permission', 'high', `${name}: threshold ${p.threshold} is above the total weight ${total}: nobody can ever sign`, true))
    } else if (isOwner && mine === 0) {
      out.push(f('permission', 'high', 'owner has no key from this wallet: you may lose control of the account', true))
    } else if (mine < p.threshold) {
      out.push(f('permission', isOwner ? 'medium' : 'low', `${name}: keys in this wallet weigh ${mine} of ${p.threshold}, other signers are needed`))
    }
  }
  check(owner, 'owner', true)
  actives.forEach((a, i) => check(a, a.permission_name || `active ${i + 1}`, false))
  return out
}

/** account name: TRON accepts one name per account, and it cannot be changed afterwards */
export function assessAccountName(existing: string | null): SafetyFinding[] {
  if (existing) return [f('resource', 'high', `the account is already named "${existing}": TRON allows setting a name once, the tx will fail`)]
  return [f('resource', 'medium', 'a name can be set only once: it cannot be changed or removed later', true)]
}

/** activate: the target must not exist yet; the sender pays 1 trx plus bandwidth, the new account starts empty */
export function assessActivate(targetActivated: boolean | null, self: boolean): SafetyFinding[] {
  if (self || targetActivated === true) return [f('inactive', 'high', 'the account is already activated: the tx will fail')]
  if (targetActivated === null) return [f('inactive', 'low', 'could not check whether the account exists')]
  return []
}

/** energy rental (W37, ADR 0035): the prepayment must fit the balance; rent runs until the order is returned */
export function assessRent(q: RentQuote, balanceTrx: number | null, burnPerDayTrx: number): SafetyFinding[] {
  const out: SafetyFinding[] = []
  if (balanceTrx !== null && q.callValueTrx > balanceTrx) {
    out.push(f('amount', 'high', `needs ${q.callValueTrx.toFixed(2)} trx, the account has ${balanceTrx.toFixed(2)}: the tx will fail`))
  } else if (balanceTrx !== null && balanceTrx - q.callValueTrx < 1) {
    out.push(f('amount', 'medium', 'leaves less than 1 trx liquid: later fees cannot be paid from the balance'))
  }
  out.push(f('resource', 'info', 'rent is charged per second while the order is open: return it when you no longer need the energy'))
  if (q.feeTrx > q.rentTrx) {
    out.push(f('amount', 'low', `the ${q.feeTrx.toFixed(2)} trx fee reserve is above the rent of this period: short rentals of small amounts are expensive`))
  }
  if (burnPerDayTrx > 0 && q.rentPerDayTrx >= burnPerDayTrx) {
    out.push(f('amount', 'medium', 'renting costs more per day than burning for this use'))
  }
  return out
}

/** returning a rental: a liquidatable order should be returned at once */
export function assessReturnEnergy(liquidatable: boolean): SafetyFinding[] {
  return liquidatable ? [f('resource', 'medium', 'the order is liquidatable (deposit used up): returning it now keeps what is left')] : []
}
