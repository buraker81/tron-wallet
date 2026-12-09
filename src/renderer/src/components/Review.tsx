import { useContext, useEffect, useState } from 'react'
import type { FeeEstimate, NetworkId, RecipientCheck, SafetyFinding, TxAction, TxOptions } from '../../../shared/types'
import { needsConfirm, SEVERITY_RANK, type SendKind } from '../../../shared/sendSafety'
import { assessAmount } from '../../../shared/review'
import { pickSigners } from '../../../shared/signers'
import { TxContext, fmt, permissionFor, short } from '../ui'

/** What a form tells the review screen about the tx it is about to send. */
export interface TxReview {
  action: TxAction
  /** how a contract recipient is judged; omit when there is no recipient */
  kind?: SendKind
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
}

export const REVIEW_KEY = 'reviewBeforeSign'
export const reviewSetting = () => localStorage.getItem(REVIEW_KEY) !== 'off'

const ACTION_LABEL: Partial<Record<TxAction, string>> = {
  sendTrx: 'send trx',
  sendToken: 'send token'
}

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
  const needsCheck = !!(review.to && review.kind && from)
  const needsEst = !!(review.args && from)

  useEffect(() => {
    if (!from) return
    if (review.to && review.kind) {
      window.api.checkRecipient(from.address, review.to, review.kind).then(setCheck, (e) => setCheckErr(e.message))
    }
    if (review.args) {
      window.api.estimateTx(review.action, from.id, review.args, review.opts).then(setEst, (e) => setEstErr(e.message))
    }
  }, [])

  const findings: SafetyFinding[] = [
    ...(check?.findings ?? []),
    ...(review.amount && review.asset ? assessAmount(Number(review.amount), review.balance ?? null, review.asset) : [])
  ].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
  const loading = (needsCheck && !check && !checkErr) || (needsEst && !est && !estErr)
  const needs = needsConfirm(findings)
  const ok = !loading && (!needs || ticked)

  const toLabel =
    review.to &&
    (keys.find((k) => k.address === review.to)
      ? `own key #${keys.find((k) => k.address === review.to)!.id}`
      : contacts.find((c) => c.address === review.to)?.label)

  // who signs: explicit signers, or the automatic pick from the permission (same rule as the backend)
  const perm = from ? permissionFor(perms, from, review.opts?.permissionId !== undefined ? String(review.opts.permissionId) : '') : undefined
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
  } else if (perm && from) {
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
            {from && row('from', <>#{from.id} <span className="mono-wrap">{from.address}</span></>)}
            {review.to && row('to', <><span className="mono-wrap">{review.to}</span>{toLabel && <span className="ok"> · {toLabel}</span>}</>)}
            {review.amount && row('amount', <b>{review.amount} {review.asset}</b>)}
            {row('permission', review.opts?.permissionId !== undefined ? `id ${review.opts.permissionId}${perm ? ` (${perm.permission_name})` : ''}` : 'owner')}
            {row('signers', signing.warn ? <span className="warn">{signing.text}</span> : signing.text)}
            {review.opts?.note && row('note', `${review.opts.note}${memoFee ? ` (adds ${memoFee} trx fee)` : ''}`)}
            {review.opts?.expireMinutes && row('valid for', `${review.opts.expireMinutes} min`)}
            {!review.to && !review.amount && row('details', label)}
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
            {needs && (
              <label className="guard-confirm">
                <input type="checkbox" checked={ticked} onChange={(e) => setTicked(e.target.checked)} />
                <span>i checked the full address and want to send anyway</span>
              </label>
            )}
          </div>
          <div className="actions">
            <button className="ghost" onClick={() => onDecision(false)}>
              cancel
            </button>
            <button className={mainnet ? 'danger' : 'primary'} disabled={!ok} onClick={() => onDecision(true)}>
              {loading ? 'checking…' : 'confirm and sign'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
