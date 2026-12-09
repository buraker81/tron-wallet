import { useCallback, useEffect, useRef, useState } from 'react'
import type { CheckSeverity, CheckupFinding, CheckupFix, CheckupResult } from '../../../shared/checkup'
import type { NetworkId } from '../../../shared/types'
import { Status, short } from '../ui'

const SEVERITIES: CheckSeverity[] = ['high', 'medium', 'low', 'info']
const TITLE: Record<CheckSeverity, string> = { high: 'high', medium: 'medium', low: 'low', info: 'for your information' }
const FORMULA =
  'score = 100 - account part - wallet part. weights: high 20, medium 8, low 3, info 0. account part = worst account ' +
  '(capped 60) + 25 % of the other accounts, max 70. wallet part max 40.'

const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ')

export function Checkup({
  network,
  vaultKey,
  onFix
}: {
  network: NetworkId
  /** changes when keys / vault change, so the page re-reads */
  vaultKey: string
  onFix: (fix: CheckupFix, account?: number) => void
}) {
  const [result, setResult] = useState<CheckupResult>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const run = useRef(0)

  const load = useCallback(
    (fresh: boolean) => {
      const mine = ++run.current
      setLoading(true)
      setError('')
      window.api
        .checkup(fresh)
        .then((r) => mine === run.current && setResult(r))
        .catch((e) => mine === run.current && setError(String(e?.message ?? e)))
        .finally(() => mine === run.current && setLoading(false))
    },
    []
  )
  useEffect(() => {
    setResult(undefined)
    load(false)
    return () => {
      run.current++
    }
  }, [network, vaultKey, load])

  const label = (id?: number) => {
    const a = result?.accounts.find((x) => x.id === id)
    return a ? `#${a.id}${a.label ? ` ${a.label}` : ''} ${short(a.address)}` : ''
  }

  const finding = (f: CheckupFinding) => (
    <div key={`${f.account ?? 'w'}-${f.id}`} className="suggestion">
      <span className={`tag ${f.severity}`}>{f.severity}</span>
      <div className="suggestion-body">
        <b>{f.title}</b>
        <div className="muted small">{f.detail}</div>
        {f.account !== undefined && <div className="muted small">account {label(f.account)}</div>}
      </div>
      <span />
      {f.fix ? (
        <button className="link" onClick={() => onFix(f.fix!, f.account)}>
          {f.fix.label ?? f.fix.tab} →
        </button>
      ) : (
        <span />
      )}
    </div>
  )

  return (
    <div className="insights">
      <div className="panel">
        <div className="panel-head">
          <span className="panel-title">security checkup</span>
          {result && (
            <span className={`big score ${result.band}`} title={FORMULA}>
              {result.score} / 100
            </span>
          )}
          {result && <span className="muted small">{result.band}</span>}
          <span className="spacer" />
          {result && <span className="muted small">last run {when(result.at)}</span>}
          <button className="ghost" onClick={() => load(true)} disabled={loading}>
            {loading ? 'checking…' : 're-run'}
          </button>
        </div>
        {error && <div className="error">{error}</div>}
        {!result && !error && (
          <Status kind="loading">
            reading balances, permissions, approvals and the blacklist, one account after another (can take a minute on mainnet without an API key)…
          </Status>
        )}
        {result?.lowered && (
          <div className="muted small">
            test network: balances have no value here, so every finding is one level lower. the checks themselves are the same.
          </div>
        )}
        {result && result.accounts.length === 0 && (
          <Status kind="empty">no account that this wallet can sign for. add a key in the vault to check it.</Status>
        )}
        {result && result.accounts.length > 0 && (
          <div className="checkup-accounts">
            {result.accounts.map((a) => (
              <div key={a.id} className="checkup-account">
                <span>
                  #{a.id}
                  {a.label ? ` ${a.label}` : ''} <span className="muted">{short(a.address)}</span>
                </span>
                <span className={`score ${a.score >= 90 ? 'good' : a.score >= 70 ? 'fair' : 'poor'}`}>{a.score}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {result && result.findings.length === 0 && (
        <div className="panel">
          <Status kind="empty">nothing found. all checks passed on this run.</Status>
        </div>
      )}
      {result &&
        SEVERITIES.map((sev) => {
          const list = result.findings.filter((f) => f.severity === sev)
          return list.length ? (
            <div key={sev} className="panel">
              <div className="panel-head">
                <span className="panel-title">{TITLE[sev]}</span>
                <span className="muted small">{list.length}</span>
              </div>
              {list.map(finding)}
            </div>
          ) : null
        })}

      {result && result.watched.length > 0 && (
        <div className="panel">
          <div className="panel-head">
            <span className="panel-title">watching, not scored</span>
          </div>
          <div className="muted small">
            watch-only addresses can belong to anyone, so nothing is read for them and they do not count in the score.
          </div>
          {result.watched.map((w) => (
            <div key={w.id} className="muted small">
              #{w.id}
              {w.label ? ` ${w.label}` : ''} {short(w.address)}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
