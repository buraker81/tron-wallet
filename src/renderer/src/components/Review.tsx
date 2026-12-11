import { Fragment, useContext, useEffect, useState, type ReactNode } from 'react'
import type { FeeEstimate, NetworkId, PolicyCheck, RecipientCheck, SafetyFinding, TxAction, TxOptions } from '../../../shared/types'
import { needsConfirm, SEVERITY_RANK, type SendKind } from '../../../shared/sendSafety'
import { assessAmount } from '../../../shared/review'
import { CONFIRM_PHRASE } from '../../../shared/policies'
import { pickSigners } from '../../../shared/signers'
import { buildLabels } from '../../../shared/labels'
import { Actions, TxContext, fmt, permissionFor, short } from '../ui'

/** What a form tells the review screen about the tx it is about to send. */
export interface ReviewRow {
  label: string
  value: ReactNode
  warn?: boolean
}

export interface TxReview {
  /** 'broadcast' = an already built and signed tx (sign-tx tab) */
  action: TxAction | 'broadcast'
  /** how a contract recipient is judged; omit when there is no recipient */
  kind?: SendKind
  /** token config id (or TRC20 contract) of a token send: enables the blacklist check */
  tokenId?: string
  to?: string
  /** decimal string as typed */
  amount?: string
  /** symbol shown next to the amount */
  asset?: string
  /** sender's balance of that asset, for the amount rules */
  balance?: number | null
  /** builder arguments, so the review can estimate the fee (same as FeeEstimate) */
  args?: unknown[]
  opts?: TxOptions
  /** the caller confirmed already (batch start): no per-tx review */
  preconfirmed?: boolean
  /** refresh only these addresses afterwards instead of every key (runs of many txs, ADR 0049) */
  touch?: string[]
  /** action-specific lines shown after the common ones */
  rows?: ReviewRow[]
  /** findings the form computed itself (src/shared/reviewRules.ts), merged with the recipient / amount ones */
  findings?: SafetyFinding[]
  /** already built and signed: no fee estimate, no signer / permission rows (put them in `rows`) */
  broadcast?: boolean
}

export const REVIEW_KEY = 'reviewBeforeSign'
export const reviewSetting = () => localStorage.getItem(REVIEW_KEY) !== 'off'

const ACTION_LABEL: Record<TxAction | 'broadcast', string> = {
  sendTrx: 'send trx',
  sendToken: 'send token',
  sendNft: 'send nft',
  stake: 'stake trx',
  unstake: 'unstake trx',
  withdrawUnfrozen: 'withdraw unstaked trx',
  cancelUnstakes: 'cancel pending unstakes',
  delegate: 'delegate resource',
  undelegate: 'reclaim delegated resource',
  vote: 'vote for super representatives',
  claimRewards: 'claim voting rewards',
  updatePermissions: 'update account permissions',
  contractCall: 'smart contract call',
  rentEnergy: 'rent energy (justlend dao)',
  returnEnergy: 'return rented energy',
  setAccountName: 'set account name',
  activateAccount: 'activate new account',
  broadcast: 'broadcast signed transaction'
}
const ADDRESS_RULES = new Set(['invalid', 'lookalike', 'contract', 'self', 'inactive', 'first-time', 'watch-only', 'known'])

const TAG: Record<SafetyFinding['severity'], string> = { info: 'ok', low: 'note', medium: 'warn', high: 'risk' }

/**
 * Pre-sign review: decoded summary of the tx, signers, fee and risk findings, explicit confirm.
 * Fee and recipient findings are fetched here; failures show "unavailable" and never block.
 */
export function ReviewModal({
  label,
  review,
  network,
  onDecision
}: {
  label: string
  review: TxReview
  network: NetworkId
  onDecision: (ok: boolean) => void
}) {
  const { keys, from, perms, contacts = [], memoFee } = useContext(TxContext)
  const [check, setCheck] = useState<RecipientCheck>()
  const [checkErr, setCheckErr] = useState<string>()
  const [est, setEst] = useState<FeeEstimate>()
  const [estErr, setEstErr] = useState<string>()
  const [ticked, setTicked] = useState(false)
  const [policy, setPolicy] = useState<PolicyCheck>()
  const [policyErr, setPolicyErr] = useState<string>()
  const [typed, setTyped] = useState('')
  const needsCheck = !!(review.to && review.kind && from)
  const needsEst = !!(review.args && from && !review.broadcast)
  const needsPolicy = needsEst

  useEffect(() => {
    if (!from) return
    if (review.to && review.kind) {
      window.api.checkRecipient(from.address, review.to, review.kind, review.tokenId).then(setCheck, (e) => setCheckErr(e.message))
    }
    if (review.args && !review.broadcast) {
      window.api.policyCheck(review.action as TxAction, from.id, review.args, review.opts).then(setPolicy, (e) => setPolicyErr(e.message))
      window.api.estimateTx(review.action as TxAction, from.id, review.args, review.opts).then(setEst, (e) => setEstErr(e.message))
    }
  }, [])

  const findings: SafetyFinding[] = [
    ...(check?.findings ?? []),
    ...(review.findings ?? []),
    ...(review.amount && review.asset ? assessAmount(Number(review.amount), review.balance ?? null, review.asset) : [])
  ].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
  const loading = (needsCheck && !check && !checkErr) || (needsEst && !est && !estErr) || (needsPolicy && !policy && !policyErr)
  const needs = needsConfirm(findings)
  const addressConfirm = findings.some((f) => f.needsConfirm && ADDRESS_RULES.has(f.rule))
  const blocked = (policy?.block.length ?? 0) > 0
  const needsPhrase = !blocked && (policy?.confirm.length ?? 0) > 0
  const ok = !loading && !blocked && (!needs || ticked) && (!needsPhrase || typed.trim().toLowerCase() === CONFIRM_PHRASE)

  // one precedence for every label (shared/labels.ts): own key > contact > watch-only
  const toKey = review.to ? keys.find((k) => k.address === review.to) : undefined
  const toParty = review.to ? buildLabels({ keys, contacts })[review.to] : undefined
  const toLabel =
    review.to &&
    (toParty?.kind === 'own'
      ? `own key #${toKey?.id}`
      : toParty?.kind === 'watch-only'
        ? `watch-only #${toKey?.id} (no key in this wallet)`
        : toParty?.text)

  // who signs: explicit signers, or the automatic pick from the permission (same rule as the backend)
  const perm = from && !review.broadcast ? permissionFor(perms, from, review.opts?.permissionId !== undefined ? String(review.opts.permissionId) : '') : undefined
  const idList = (ids: number[]) => ids.map((id) => `#${id}`).join(', ')
  let signing: { text: string; warn?: boolean } = { text: 'own key' }
  if (review.opts?.signers?.length) {
    const weights = new Map(perm?.keys.map((k) => [k.address, Number(k.weight)]) ?? [])
    const w = [...new Set(review.opts.signers.map((id) => keys.find((k) => k.id === id)?.address))].reduce(
      (s, a) => s + (a ? (weights.get(a) ?? 0) : 0),
      0
    )
    const enough = !perm || w >= perm.threshold
    signing = { text: `${idList(review.opts.signers)}${perm ? ` (weight ${w}/${perm.threshold}${enough ? '' : ', waits for more signatures'})` : ''}`, warn: !enough }
  } else if (perm && from && !review.broadcast) {
    const auto = pickSigners(perm.keys, perm.threshold, keys, from.id)
    const own = auto.ids.length === 1 && auto.ids[0] === from.id && auto.enough
    if (!own) {
      signing = auto.ids.length
        ? { text: `auto: ${idList(auto.ids)} (${perm.permission_name} ${auto.weight}/${perm.threshold}${auto.enough ? '' : ', waits for more signatures'})`, warn: !auto.enough }
        : { text: `nobody in this app can sign for "${perm.permission_name}"`, warn: true }
    }
  }

  const mainnet = network === 'mainnet'
  const row = (k: string, v: React.ReactNode) => (
    <div className="review-row">
      <span className="muted">{k}</span>
      <span>{v}</span>
    </div>
  )

  return (
    <div className="modal-backdrop">
      <div className="modal review">
        <div className={`modal-head ${mainnet ? 'danger-head' : ''}`}>
          <span>review transaction</span>
          <span>{network}</span>
        </div>
        <div className="modal-body">
          {mainnet && <div className="warn small">mainnet: this broadcasts a real transaction</div>}
          <div className="review-rows">
            {row('action', ACTION_LABEL[review.action] ?? review.action)}
            {from && !review.broadcast && row('from', <>#{from.id} <span className="mono-wrap">{from.address}</span></>)}
            {review.to && row('to', <><span className="mono-wrap">{review.to}</span>{toLabel && <span className={toParty?.kind === 'watch-only' ? 'warn' : 'ok'}> · {toLabel}</span>}</>)}
            {review.amount && row('amount', <b>{review.amount} {review.asset}</b>)}
            {!review.broadcast && row('permission', review.opts?.permissionId !== undefined ? `id ${review.opts.permissionId}${perm ? ` (${perm.permission_name})` : ''}` : 'owner')}
            {!review.broadcast && row('signers', signing.warn ? <span className="warn">{signing.text}</span> : signing.text)}
            {review.rows?.map((r, i) => <Fragment key={i}>{row(r.label, r.warn ? <span className="warn">{r.value}</span> : r.value)}</Fragment>)}
            {review.opts?.note && row('note', `${review.opts.note}${memoFee ? ` (adds ${memoFee} trx fee)` : ''}`)}
            {review.opts?.expireMinutes && row('valid for', `${review.opts.expireMinutes} min`)}
            {!review.to && !review.amount && !review.rows?.length && row('details', label)}
          </div>
          {needsEst && (
            <div className="estimate">
              {estErr ? (
                <span className="muted">fee estimate unavailable: {estErr}</span>
              ) : !est ? (
                <span className="muted">estimating fee…</span>
              ) : (
                <>
                  <div className="estimate-total">
                    <span className="muted">estimated cost</span>
                    <b>{est.totalTrx === 0 ? '0 trx (covered by resources)' : `≈ ${fmt(est.totalTrx, 4)} trx`}</b>
                  </div>
                  <div className="estimate-lines">
                    {est.fees.map((f) => (
                      <span key={f.label}>+ {f.label} {fmt(f.trx, 4)} trx</span>
                    ))}
                    {est.warnings.map((w) => (
                      <span key={w} className="warn">! {w}</span>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
          <div className="guard">
            {needsCheck && !check && !checkErr && <div className="muted small">checking recipient…</div>}
            {checkErr && <div className="muted small">could not check the recipient ({checkErr})</div>}
            {findings.map((f, i) => (
              <div key={i} className={`guard-item ${f.severity}`}>
                <span className="guard-tag">{TAG[f.severity]}</span>
                <span>{f.message}</span>
              </div>
            ))}
            {policyErr && <div className="muted small">spending policy not checked here ({policyErr}); it is still enforced before signing</div>}
            {policy?.block.map((r, i) => (
              <div key={`pb${i}`} className="guard-item high" data-testid="policy-block">
                <span className="guard-tag">policy</span>
                <span>blocked: {r.message}</span>
              </div>
            ))}
            {policy?.confirm.map((r, i) => (
              <div key={`pc${i}`} className="guard-item medium" data-testid="policy-confirm">
                <span className="guard-tag">policy</span>
                <span>{r.message}</span>
              </div>
            ))}
            {needsPhrase && (
              <label className="guard-confirm">
                <span>type "{CONFIRM_PHRASE}" to continue</span>
                <input aria-label="policy confirmation phrase" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
              </label>
            )}
            {needs && (
              <label className="guard-confirm">
                <input type="checkbox" checked={ticked} onChange={(e) => setTicked(e.target.checked)} />
                <span>{addressConfirm ? 'i checked the full address and want to send anyway' : 'i understand and want to continue'}</span>
              </label>
            )}
          </div>
          <Actions>
            <button className="ghost" onClick={() => onDecision(false)}>
              cancel
            </button>
            <button className={mainnet ? 'danger' : 'primary'} disabled={!ok} onClick={() => onDecision(true)}>
              {loading ? 'checking…' : blocked ? 'blocked by policy' : 'confirm and sign'}
            </button>
          </Actions>
        </div>
      </div>
    </div>
  )
}
