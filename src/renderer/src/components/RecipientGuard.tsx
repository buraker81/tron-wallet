import { useContext, useEffect, useState, type ReactNode } from 'react'
import type { RecipientCheck } from '../../../shared/types'
import { needsConfirm, type SendKind } from '../../../shared/sendSafety'
import { TxContext } from '../ui'
import { setPublicLabels, usePublicLabels } from '../intelSettings'

interface Result {
  to: string
  from: string
  check?: RecipientCheck
  failed?: string
}

/**
 * Send guard for a typed recipient: asks the main process for findings (own keys, contacts, past recipients,
 * activated / contract) and renders them under the field. `ok` is false while the check runs and while a
 * high-risk finding is not confirmed with the tick box; forms AND it into their send button.
 */
export function useRecipientGuard(
  fromAddress: string | undefined,
  to: string,
  kind: SendKind,
  /** token config id / TRC20 contract of a token send (enables the issuer blacklist check) */
  token?: string
): { node: ReactNode; ok: boolean } {
  const { contacts = [], keys, addContact } = useContext(TxContext)
  const labelsOn = usePublicLabels()
  const [res, setRes] = useState<Result>()
  const [confirmed, setConfirmed] = useState(false)
  // contacts / keys changing (saved from this very panel) must re-run the check
  const sig = contacts.map((c) => c.address).join(',') + '|' + keys.length

  useEffect(() => setConfirmed(false), [to, fromAddress])
  useEffect(() => {
    if (!fromAddress || to.length < 34) {
      setRes(undefined)
      return
    }
    let stale = false
    const t = setTimeout(() => {
      window.api
        .checkRecipient(fromAddress, to, kind, token)
        .then((check) => !stale && setRes({ to, from: fromAddress, check }))
        .catch((e) => !stale && setRes({ to, from: fromAddress, failed: e.message }))
    }, 400)
    return () => {
      stale = true
      clearTimeout(t)
    }
  }, [fromAddress, to, kind, token, sig, labelsOn])

  const current = !!res && res.to === to && res.from === fromAddress
  const checking = !!fromAddress && to.length >= 34 && !current
  const check = current ? res!.check : undefined
  const findings = check?.findings ?? []
  const needs = needsConfirm(findings)
  const ok = !checking && (!needs || confirmed)
  const isKnown = findings.some((f) => f.rule === 'known' || f.rule === 'self') || contacts.some((c) => c.address === to)
  const canSave = !!check && !isKnown && !!addContact && !findings.some((f) => f.rule === 'invalid')

  const node = (
    <div className="guard">
      {checking && <div className="muted small">checking recipient…</div>}
      {current && res!.failed && <div className="muted small">could not check the recipient ({res!.failed})</div>}
      {findings.map((f, i) => (
        <div key={i} className={`guard-item ${f.severity}`}>
          <span className="guard-tag">{f.severity === 'info' ? 'ok' : f.severity === 'low' ? 'note' : f.severity === 'medium' ? 'warn' : 'risk'}</span>
          <span>{f.message}</span>
        </div>
      ))}
      {needs && (
        <label className="guard-confirm">
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
          <span>i checked the full address and want to send anyway</span>
        </label>
      )}
      {check && (
        <label className="check small muted" title="sends the recipient address to tronscan (apilist.tronscanapi.com); mainnet only">
          <input type="checkbox" checked={labelsOn} onChange={(e) => setPublicLabels(e.target.checked)} />
          <span>look up public labels and scam tags on tronscan (sends the address there)</span>
        </label>
      )}
      {canSave && (
        <button className="link small" onClick={() => addContact!(to)}>
          save to contacts
        </button>
      )}
    </div>
  )
  return { node, ok }
}
