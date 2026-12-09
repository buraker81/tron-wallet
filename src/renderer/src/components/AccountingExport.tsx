import { useEffect, useState } from 'react'
import { Actions, Field, Section, Status, fmt, short } from '../ui'
import type { AccountingExportResult, AccountingPreview, NetworkId } from '../../../shared/types'

const FIRST_YEAR = 2018

/** Accounting export (ADR 0038): one account and year, preview of the totals, two CSV files from the main process. */
export function AccountingExport({ address, network }: { address: string; network: NetworkId }) {
  const now = new Date()
  const thisYear = now.getUTCFullYear()
  const [year, setYear] = useState(thisYear - 1)
  const [preview, setPreview] = useState<AccountingPreview>()
  const [busy, setBusy] = useState<'preview' | 'export'>()
  const [error, setError] = useState<string>()
  const [done, setDone] = useState<AccountingExportResult>()
  const range = { from: `${year}-01-01`, to: `${year}-12-31` }
  const mainnet = network === 'mainnet'

  // a different account or year makes the old preview stale
  useEffect(() => {
    setPreview(undefined)
    setDone(undefined)
    setError(undefined)
  }, [address, year, network])

  const run = async (kind: 'preview' | 'export') => {
    setBusy(kind)
    setError(undefined)
    setDone(undefined)
    try {
      if (kind === 'preview') setPreview(await window.api.accountingPreview(address, range))
      else setDone(await window.api.accountingExport(address, range))
    } catch (e: any) {
      setError(e?.message ?? String(e))
    } finally {
      setBusy(undefined)
    }
  }

  const years = Array.from({ length: thisYear - FIRST_YEAR + 1 }, (_, i) => thisYear - i)
  return (
    <Section title="accounting export">
      <p className="muted small">
        every transfer of this address with its usd value at the daily close (00:00 utc), fees in trx and usd, fifo cost basis and realized
        gain per token and year. two csv files: transactions and summary. prices come from public sources by token and date only, no
        address is sent. missing prices stay empty. not tax advice.
      </p>
      {!mainnet ? (
        <Status kind="empty">mainnet only: testnet tokens have no market value</Status>
      ) : (
        <>
          <div className="row">
            <Field label="year (utc)">
              <select value={year} onChange={(e) => setYear(Number(e.target.value))} className="w-s">
                {years.map((y) => (
                  <option key={y} value={y}>
                    {y}
                  </option>
                ))}
              </select>
            </Field>
            <Actions align="start">
              <button onClick={() => run('preview')} disabled={!!busy}>
                {busy === 'preview' ? 'loading prices…' : 'preview'}
              </button>
              <button className="primary" onClick={() => run('export')} disabled={!!busy}>
                {busy === 'export' ? 'exporting…' : 'export csv'}
              </button>
            </Actions>
          </div>
          {error && <Status kind="error">couldn't build the export: {error}</Status>}
          {done && (
            <Status kind="empty">
              saved {fmt(done.rows, 0)} rows to {done.path} and the summary to {done.summaryPath}
            </Status>
          )}
          {preview && <Summary p={preview} />}
        </>
      )}
    </Section>
  )
}

function Summary({ p }: { p: AccountingPreview }) {
  return (
    <div className="accounting-preview">
      <div className="muted small">
        {fmt(p.rows, 0)} rows · {fmt(p.missingPrices, 0)} without a price · {fmt(p.unknownGains, 0)} sends with unknown gain
        {p.unmatchedAmount && ' · some sends exceed the known lots (no cost basis)'}
        {p.requests > 0 ? ` · ${fmt(p.requests, 0)} price requests` : ' · prices from the local cache'}
      </div>
      {p.warnings.map((w) => (
        <Status key={w} kind="error">
          {w}
        </Status>
      ))}
      {p.summary.length === 0 ? (
        <Status kind="empty">no transfers or fees in this year</Status>
      ) : (
        <table className="nodes">
          <thead>
            <tr>
              <th>asset</th>
              <th className="num">received</th>
              <th className="num">sent</th>
              <th className="num">proceeds (usd)</th>
              <th className="num">cost basis (usd)</th>
              <th className="num">realized gain (usd)</th>
              <th className="num">fees (trx)</th>
              <th className="num">fees (usd)</th>
            </tr>
          </thead>
          <tbody>
            {p.summary.map((s) => (
              <tr key={`${s.token}${s.year}`}>
                <td title={s.token}>
                  {s.unit}
                  {s.token !== 'trx' && <span className="muted"> {short(s.token)}</span>}
                </td>
                <td className="num">{fmt(s.received)}</td>
                <td className="num">{fmt(s.sent)}</td>
                <td className="num">{fmt(s.proceedsUsd, 2)}</td>
                <td className="num">{fmt(s.basisUsd, 2)}</td>
                <td className="num">{fmt(s.gainUsd, 2)}</td>
                <td className="num">{fmt(s.feeTrx, 4)}</td>
                <td className="num">{fmt(s.feeUsd, 2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
