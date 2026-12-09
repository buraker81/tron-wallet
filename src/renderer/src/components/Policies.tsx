import { useEffect, useMemo, useRef, useState } from 'react'
import type { PolicyStatus, PublicKey } from '../../../shared/types'
import {
  COOLDOWN_CHOICES,
  describePolicy,
  emptyPolicy,
  isActive,
  isLoosening,
  sanitizePolicy,
  type Policy
} from '../../../shared/policies'
import { fromRawUnits } from '../../../shared/units'
import { Field, Status, short } from '../ui'

const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ')
const left = (ms: number) => {
  const m = Math.max(0, Math.ceil(ms / 60_000))
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`
}

const RULE_MAPS = [
  { key: 'perTxMax', label: 'max per tx', hint: 'one tx may not move more' },
  { key: 'dailyMax', label: 'max per 24 h', hint: 'rolling total sent from this app' },
  { key: 'confirmAbove', label: 'confirm above', hint: 'needs the typed phrase' }
] as const

/**
 * Spending policies of the selected account (ADR 0030): what the wallet refuses or asks twice before signing.
 * Tightening applies at once, loosening waits the cool-down; every change needs the vault password.
 */
export function Policies({ from, network, vaultKey }: { from: PublicKey; network: string; vaultKey: string }) {
  const [status, setStatus] = useState<PolicyStatus>()
  const [error, setError] = useState('')
  const [draft, setDraft] = useState<Policy>(emptyPolicy())
  const [editing, setEditing] = useState(false)
  const [pw, setPw] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [now, setNow] = useState(Date.now())
  const address = from.address
  const editingRef = useRef(false)
  editingRef.current = editing

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])

  const apply = (s: PolicyStatus) => {
    setStatus(s)
    setDraft(JSON.parse(JSON.stringify(s.state.current)))
  }

  // another account or network: start over
  useEffect(() => {
    setStatus(undefined)
    setError('')
    setEditing(false)
    setNote('')
    if (!from.canSign) return
    window.api.policyStatus(address).then(apply, (e) => setError(e.message))
  }, [address, network])

  // the vault locked / unlocked or keys changed: refresh, but never throw away a form being edited
  const first = useRef(true)
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    if (!from.canSign) return
    window.api.policyStatus(address).then(
      (s) => (editingRef.current ? setStatus(s) : apply(s)),
      (e) => setError(e.message)
    )
  }, [vaultKey])

  const name = (unit: string) => status?.units.find((u) => u.unit === unit)?.symbol ?? (unit.startsWith('trc20:') ? short(unit.slice(6)) : unit)

  const cur = status?.state.current
  const pending = status?.state.pending
  // what the form would do: nothing, tighten now, or schedule a loosening
  const preview = useMemo(() => {
    if (!cur) return undefined
    try {
      const d = sanitizePolicy(draft)
      if (JSON.stringify(d) === JSON.stringify(sanitizePolicy(cur))) return { kind: 'same' as const }
      return isLoosening(cur, d) ? { kind: 'loosen' as const } : { kind: 'tighten' as const }
    } catch (e: any) {
      return { kind: 'invalid' as const, message: e.message as string }
    }
  }, [draft, cur])

  const setLimit = (map: (typeof RULE_MAPS)[number]['key'], unit: string, value: string) =>
    setDraft((d) => {
      const m = { ...d[map] }
      if (value.trim()) m[unit] = value
      else delete m[unit]
      return { ...d, [map]: m }
    })

  const save = async () => {
    setBusy(true)
    setError('')
    setNote('')
    try {
      const s = await window.api.policySave(address, sanitizePolicy(draft), pw)
      setPw('')
      apply(s)
      setEditing(false)
      setNote(s.state.pending ? `saved. the looser parts apply ${when(s.state.pending.effectiveAt)} utc` : 'saved, applies now')
    } catch (e: any) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  const cancel = async () => {
    setBusy(true)
    setError('')
    try {
      apply(await window.api.policyCancelPending(address))
      setNote('scheduled change cancelled')
    } catch (e: any) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  if (!from.canSign) return <Status kind="empty">policies are set for accounts this wallet can sign for, not watch-only ones</Status>
  if (error && !status) return <Status kind="error">{error}</Status>
  if (!status || !cur) return <Status kind="loading">loading policy…</Status>
  if (status.locked) return <Status kind="empty">unlock the vault to see and change spending policies (they are stored encrypted in it)</Status>
  if (!status.vaultExists) return <Status kind="empty">spending policies are stored in the vault: create one first (keys menu)</Status>

  const lines = describePolicy(cur, name)
  const active = isActive(cur)

  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-head">
          <span className="panel-title">spending policy</span>
          <span className="muted small">
            #{from.id} {short(address)} on {network}
          </span>
          <span className={active ? 'ok' : 'muted'}>{active ? 'active' : 'no rules'}</span>
        </div>
        <p className="muted small">
          a local safety net checked in this app before every signature (also offline signing and broadcasting a pasted tx). it does not
          stop another tool that holds the same key, and anyone with the vault password can change it after the cool-down.
        </p>
        {active ? (
          <ul className="policy-lines">
            {lines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        ) : (
          <div className="muted">no limits set: everything this wallet can sign is allowed</div>
        )}
        <div className="muted small" data-testid="policy-spent">
          sent from this app in the last 24 h:{' '}
          {status.spent24h.length ? status.spent24h.map((s) => `${fromRawUnits(s.raw, s.decimals)} ${s.symbol}`).join(', ') : 'nothing'}
        </div>
        {note && <div className="ok small">{note}</div>}
        {error && <div className="error">{error}</div>}
      </div>

      {pending && (
        <div className="panel" data-testid="policy-pending">
          <div className="panel-head">
            <span className="panel-title">scheduled loosening</span>
            <span className="warn">applies in {left(pending.effectiveAt - now)}</span>
          </div>
          <div className="muted small">
            requested {when(pending.requestedAt)} utc, applies {when(pending.effectiveAt)} utc. until then the stricter rules above stay in force.
          </div>
          <ul className="policy-lines">
            {describePolicy(pending.next, name).map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          <div className="actions">
            <button onClick={cancel} disabled={busy}>
              cancel scheduled change
            </button>
          </div>
        </div>
      )}

      {!editing ? (
        <div className="actions" style={{ justifyContent: 'flex-start' }}>
          <button className="primary" onClick={() => setEditing(true)}>
            edit rules
          </button>
        </div>
      ) : (
        <form className="card form" onSubmit={(e) => (e.preventDefault(), void save())}>
          <b>edit rules</b>
          <p className="muted small">leave a field empty for no limit. amounts are in the asset itself; assets are never added together or converted.</p>
          <table className="policy-table">
            <thead>
              <tr>
                <th>asset</th>
                {RULE_MAPS.map((r) => (
                  <th key={r.key} title={r.hint}>
                    {r.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {status.units.map((u) => (
                <tr key={u.unit}>
                  <td>{u.symbol}</td>
                  {RULE_MAPS.map((r) => (
                    <td key={r.key}>
                      <input
                        inputMode="decimal"
                        aria-label={`${r.label} ${u.symbol}`}
                        placeholder="none"
                        value={draft[r.key][u.unit] ?? ''}
                        onChange={(e) => setLimit(r.key, u.unit, e.target.value)}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <label className="check">
            <input type="checkbox" checked={draft.allowlistOnly} onChange={(e) => setDraft({ ...draft, allowlistOnly: e.target.checked })} />
            <span>allowlist only: recipients must be your own keys or contacts</span>
          </label>
          <div className="row">
            <Field label="new contacts wait (hours, 0 = off)">
              <input
                inputMode="numeric"
                value={draft.newRecipientHours}
                onChange={(e) => setDraft({ ...draft, newRecipientHours: Number(e.target.value.replace(/\D/g, '') || 0) })}
              />
            </Field>
            <Field label="loosening waits (hours)">
              <select value={draft.coolDownHours} onChange={(e) => setDraft({ ...draft, coolDownHours: Number(e.target.value) })}>
                {COOLDOWN_CHOICES.map((h) => (
                  <option key={h} value={h}>
                    {h}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {preview?.kind === 'invalid' && <div className="warn small">! {preview.message}</div>}
          {preview?.kind === 'tighten' && <div className="ok small">stricter: applies at once</div>}
          {preview?.kind === 'loosen' && (
            <div className="warn small">
              this loosens a rule: the looser parts apply after {cur.coolDownHours} h (stricter parts apply at once)
            </div>
          )}
          <Field label="vault password">
            <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} />
          </Field>
          <div className="actions">
            <button type="button" className="ghost" onClick={() => (setEditing(false), setDraft(JSON.parse(JSON.stringify(cur))))}>
              cancel
            </button>
            <button className="primary" disabled={busy || !pw || preview?.kind === 'same' || preview?.kind === 'invalid'}>
              save
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
