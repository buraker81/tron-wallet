import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { Balances, FeeEstimate, NetworkId, PublicKey, RecipientCheck, TokenConfig, TxOptions } from '../../../shared/types'
import { runFees } from '../../../shared/feeRun'
import {
  feeShapes,
  parseBatch,
  rowShapeKeys,
  toResultCsv,
  totalNumber,
  totalsByAsset,
  TRX,
  type BatchRow,
  type FeeShape,
  type RowResult
} from '../../../shared/batch'
import { needsConfirm, SEVERITY_RANK } from '../../../shared/sendSafety'
import type { RunTx } from '../App'
import { EMPTY_TX_OPTS, TxContext, TxOptionsInput, fmt, short, toOpts } from '../ui'

interface Props {
  from: PublicKey
  keys: PublicKey[]
  tokens: TokenConfig[]
  balances?: Balances
  network: NetworkId
  runTx: RunTx
  busy: boolean
  /** text to load into the editor (recurring payments, ADR 0031); a new `seq` loads it again */
  preset?: { text: string; seq: number }
}

const FINDINGS_CONCURRENCY = 3
const kindOf = (r: BatchRow) => (r.asset === TRX ? 'trx' : 'token')
const checkKey = (from: string, r: BatchRow) => `${from}|${r.address}|${kindOf(r)}|${r.asset}`

interface FeeResult {
  sig: string
  shapes: FeeShape[]
  perShape: Record<string, number>
  total: number
  warnings: string[]
}

const EXAMPLE_HEAD = '# address,amount[,token][,note]  (decimal amounts as plain text; token = symbol, contract or trc10 id)\n'

export function Batch({ from, keys, tokens, balances, network, runTx, busy, preset }: Props) {
  const { contacts = [] } = useContext(TxContext)
  const [text, setText] = useState('')
  const [fileName, setFileName] = useState<string>()
  const [opts, setOpts] = useState(EMPTY_TX_OPTS)
  const [stopOnError, setStopOnError] = useState(true)
  /** manual include / exclude per input line (default: included unless duplicate / invalid) */
  const [override, setOverride] = useState<Record<number, boolean>>({})
  const [acked, setAcked] = useState<Record<number, boolean>>({})
  const [checks, setChecks] = useState<Record<string, RecipientCheck | { failed: string }>>({})
  const [results, setResults] = useState<Record<number, RowResult>>({})
  const [running, setRunning] = useState(false)
  const [fee, setFee] = useState<FeeResult>()
  const [feeBusy, setFeeBusy] = useState(false)
  const [feeError, setFeeError] = useState<string>()
  const [starting, setStarting] = useState(false)
  const stopRef = useRef(false)
  const networkRef = useRef(network)
  networkRef.current = network
  const fileInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!preset || running) return
    setText(preset.text)
    setFileName(undefined)
    setOverride({})
    setAcked({})
    setResults({})
    setFee(undefined)
  }, [preset?.seq]) // eslint-disable-line react-hooks/exhaustive-deps

  const parsed = useMemo(() => parseBatch(text, tokens), [text, tokens])
  const rows = parsed.rows

  // the batch belongs to a sender: results of another one are meaningless
  useEffect(() => {
    if (!running) setResults({})
  }, [from.id, network])

  // recipient findings: once per unique (sender, address, kind), a few at a time (the node queue paces the rest)
  const wanted = useMemo(() => {
    const seen = new Map<string, BatchRow>()
    for (const r of rows) if (!r.errors.length && !seen.has(checkKey(from.address, r))) seen.set(checkKey(from.address, r), r)
    return [...seen.entries()]
  }, [rows, from.address])
  const requested = useRef(new Set<string>())
  useEffect(() => {
    requested.current = new Set()
    setChecks({})
  }, [from.address, network])
  useEffect(() => {
    const todo = wanted.filter(([k]) => !requested.current.has(k))
    todo.forEach(([k]) => requested.current.add(k))
    let i = 0
    const worker = async () => {
      while (i < todo.length) {
        const [k, r] = todo[i++]
        const res = await window.api
          .checkRecipient(from.address, r.address, kindOf(r), kindOf(r) === 'token' ? r.asset : undefined)
          .catch((e: Error) => ({ failed: e.message }))
        setChecks((c) => ({ ...c, [k]: res }))
      }
    }
    for (let n = 0; n < FINDINGS_CONCURRENCY; n++) worker()
  }, [wanted, from.address])

  const checkOf = (r: BatchRow) => {
    const c = checks[checkKey(from.address, r)]
    return c && 'findings' in c ? c : undefined
  }
  const checking = wanted.some(([k]) => !checks[k])
  const blockedBy = (r: BatchRow) => r.errors.length > 0 || !!checkOf(r)?.findings.some((f) => f.rule === 'invalid')
  const included = (r: BatchRow) => !blockedBy(r) && (override[r.line] ?? r.dupOf === undefined)
  const rowNeedsAck = (r: BatchRow) => needsConfirm(checkOf(r)?.findings ?? [])
  const active = rows.filter(included)
  const unacked = active.filter((r) => rowNeedsAck(r) && !acked[r.line])

  const totals = totalsByAsset(active)
  const balanceOf = (asset: string): number | null =>
    !balances ? null : asset === TRX ? balances.trx : (balances.tokens.find((t) => t.id === asset)?.balance ?? null)

  const baseOpts = toOpts(opts)
  const rowOpts = (r: BatchRow): TxOptions | undefined => {
    const o: TxOptions = { ...(baseOpts ?? {}) }
    if (r.note) o.note = r.note
    return Object.keys(o).length ? o : undefined
  }
  const rowArgs = (r: BatchRow): { action: 'sendTrx' | 'sendToken'; args: unknown[] } =>
    r.asset === TRX
      ? { action: 'sendTrx', args: [r.address, Number(r.amount)] }
      : { action: 'sendToken', args: [r.asset, r.address, r.amount] }

  // ---- fee estimate: one estimateTx per shape (token x recipient activated?), not per row ----
  const sig = JSON.stringify([from.id, network, active.map((r) => [r.line, r.asset, r.amount, r.address, r.note]), baseOpts ?? null])
  const feeFresh = fee?.sig === sig ? fee : undefined
  const estimateFees = async () => {
    setFeeBusy(true)
    setFeeError(undefined)
    try {
      const activated: Record<string, boolean | null> = {}
      for (const r of active) activated[r.address] = checkOf(r)?.facts.activated ?? null
      const shapes = feeShapes(active, activated)
      const ests: Record<string, FeeEstimate> = {}
      const warnings = new Set<string>()
      for (const s of shapes) {
        const r = active[s.sample]
        const { action, args } = rowArgs(r)
        const e = await window.api.estimateTx(action, from.id, args, rowOpts(r))
        ests[s.key] = e
        e.warnings.forEach((w) => warnings.add(w))
      }
      // replay the run in row order: the free bandwidth and staked energy cover the first rows only (feeRun.ts)
      const keys = rowShapeKeys(active, activated)
      const run = runFees(keys.map((k) => ests[k]))
      const perShape: Record<string, number> = {}
      keys.forEach((k, i) => (perShape[k] = (perShape[k] ?? 0) + run.each[i]))
      for (const s of shapes) perShape[s.key] /= s.count
      setFee({ sig, shapes, perShape, total: run.total, warnings: [...warnings] })
    } catch (e: any) {
      setFeeError(e.message)
    } finally {
      setFeeBusy(false)
    }
  }

  // ---- run ----
  const waiting = active.filter((r) => {
    const s = results[r.line]?.state
    return !s || s === 'waiting'
  })
  const failedRows = active.filter((r) => results[r.line]?.state === 'failed')
  const done = active.filter((r) => ['sent', 'pending'].includes(results[r.line]?.state ?? ''))
  const set = (line: number, r: RowResult) => setResults((m) => ({ ...m, [line]: r }))

  const runList = async (list: BatchRow[]) => {
    stopRef.current = false
    setRunning(true)
    const startNet = network
    for (const r of list) {
      if (stopRef.current || networkRef.current !== startNet) break
      set(r.line, { state: 'sending' })
      const { action, args } = rowArgs(r)
      const o = rowOpts(r)
      const label = `Batch #${from.id} line ${r.line}: ${r.amount} ${r.symbol} → ${short(r.address)}`
      const res = await runTx(
        label,
        () =>
          action === 'sendTrx'
            ? window.api.sendTrx(from.id, r.address, Number(r.amount), o)
            : window.api.sendToken(from.id, r.asset, r.address, r.amount, o),
        { action, kind: kindOf(r), tokenId: kindOf(r) === 'token' ? r.asset : undefined, to: r.address, amount: r.amount, asset: r.symbol, args, opts: o, preconfirmed: true }
      )
      if (!res) set(r.line, { state: 'failed', message: 'cancelled or failed, see the log' })
      else if (res.pending) set(r.line, { state: 'pending', txid: res.txid, message: 'signed, waiting for more signatures (sign-tx tab)' })
      else if (res.ok) set(r.line, { state: 'sent', txid: res.txid })
      else set(r.line, { state: 'failed', txid: res.txid, message: res.message })
      const failed = !res || (!res.ok && !res.pending)
      if (failed && stopOnError) break
    }
    // rows that never started go back to waiting
    setResults((m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.state === 'sending' ? { state: 'waiting' as const } : v])))
    setRunning(false)
  }
  const [pendingList, setPendingList] = useState<BatchRow[]>([])
  const begin = (list: BatchRow[]) => {
    setPendingList(list)
    setStarting(true)
  }
  const confirmStart = () => {
    setStarting(false)
    runList(pendingList)
  }

  const exportCsv = () => {
    const all: Record<number, RowResult> = {}
    for (const r of rows) {
      const res = results[r.line]
      if (included(r)) all[r.line] = res ?? { state: 'waiting' }
      else all[r.line] = { state: 'skipped', message: r.errors[0] ?? (r.dupOf ? `duplicate of line ${r.dupOf}` : blockedBy(r) ? 'invalid address' : 'excluded') }
    }
    const blob = new Blob([toResultCsv(rows, all)], { type: 'text/csv' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `batch-${network}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.csv`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  const loadFile = async (f?: File) => {
    if (!f) return
    setFileName(f.name)
    setText(await f.text())
    setOverride({})
    setAcked({})
    setResults({})
  }

  const example = () => {
    const others = keys.filter((k) => k.id !== from.id).slice(0, 2)
    const lines = [
      ...others.map((k, i) => `${k.address},${i + 1}.5,,test payout`),
      ...contacts.slice(0, 1).map((c) => `${c.address},2,,${c.label}`),
      ...(tokens[0] ? [`${others[0]?.address ?? from.address},10.25,${tokens[0].symbol}`] : [])
    ]
    setText(EXAMPLE_HEAD + lines.join('\n') + '\n')
    setFileName(undefined)
    setOverride({})
    setAcked({})
    setResults({})
  }

  const trxTotal = totals.get(TRX) ? totalNumber(totals.get(TRX)!) : 0
  const feeTotal = feeFresh?.total ?? 0
  const overspent: string[] = []
  for (const [asset, t] of totals) {
    const b = balanceOf(asset)
    const need = totalNumber(t) + (asset === TRX ? feeTotal : 0)
    if (b !== null && need > b) overspent.push(asset === TRX && feeTotal ? `TRX: ${fmt(trxTotal, 6)} + fees ${fmt(feeTotal, 4)} is above the balance ${fmt(b, 6)}` : `${t.symbol}: ${fmt(totalNumber(t), 6)} is above the balance ${fmt(b, 6)}`)
  }

  const counts = {
    invalid: rows.filter(blockedBy).length,
    dup: rows.filter((r) => !blockedBy(r) && r.dupOf !== undefined).length
  }
  const ready = active.length > 0 && !checking && unacked.length === 0 && !running && !busy
  const started = Object.keys(results).length > 0
  const sentCount = done.length

  const stateTag = (r: BatchRow) => {
    const s = results[r.line]
    if (!included(r)) return <span className="muted">{blockedBy(r) ? 'blocked' : 'excluded'}</span>
    if (!s || s.state === 'waiting') return <span className="muted">waiting</span>
    if (s.state === 'sending') return <span className="warn">sending…</span>
    if (s.state === 'sent') return <span className="ok">sent {s.txid && short(s.txid)}</span>
    if (s.state === 'pending') return <span className="warn" title={s.message}>needs signatures</span>
    return <span className="error" title={s.message}>failed: {s.message?.slice(0, 60)}</span>
  }

  return (
    <div className="form batch">
      <div className="muted small">
        CSV <code>address,amount[,token][,note]</code> · comma, semicolon or tab · up to 500 rows · token is TRX when empty
      </div>
      <div className="row">
        <button onClick={() => fileInput.current?.click()} disabled={running}>
          load file…
        </button>
        <input ref={fileInput} aria-label="load a csv file" type="file" accept=".csv,.txt,text/csv,text/plain" hidden onChange={(e) => (loadFile(e.target.files?.[0]), (e.target.value = ''))} />
        <button className="link" onClick={example} disabled={running}>
          insert example
        </button>
        {fileName && <span className="muted small">{fileName}</span>}
      </div>
      <textarea
        aria-label="payments, one per line"
        className="batch-text"
        rows={6}
        spellCheck={false}
        value={text}
        disabled={running}
        placeholder={`${EXAMPLE_HEAD}TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy,12.5\nTXyZjVcYurrbE43b2MfMtN34uA3tJL85zy,100,USDT,invoice 42`}
        onChange={(e) => {
          setText(e.target.value)
          setFileName(undefined)
          setOverride({})
          setAcked({})
          setResults({})
        }}
      />
      {parsed.errors.map((e) => (
        <div key={e} className="warn small">! {e}</div>
      ))}

      {rows.length > 0 && (
        <>
          <div className="muted small">
            {rows.length} rows · {active.length} to send
            {counts.invalid > 0 && <span className="error"> · {counts.invalid} blocked</span>}
            {counts.dup > 0 && <span className="warn"> · {counts.dup} duplicates excluded</span>}
            {checking && ' · checking recipients…'}
          </div>
          <div className="table-scroll">
            <table className="nodes hist batch-table">
              <thead>
                <tr>
                  <th><span className="sr-only">actions</span></th>
                  <th>line</th>
                  <th>address</th>
                  <th>amount</th>
                  <th>token</th>
                  <th>note</th>
                  <th>checks</th>
                  <th>status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const blocked = blockedBy(r)
                  const c = checks[checkKey(from.address, r)]
                  const findings = (c && 'findings' in c ? c.findings : []).filter((f) => f.severity !== 'info' || true).sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
                  return (
                    <tr key={r.line} className={included(r) ? '' : 'dim'}>
                      <td>
                        <input
                          type="checkbox"
                          checked={included(r)}
                          disabled={blocked || running || !!results[r.line]}
                          onChange={(e) => setOverride((o) => ({ ...o, [r.line]: e.target.checked }))}
                        />
                      </td>
                      <td>{r.line}</td>
                      <td title={r.address}>{short(r.address)}{r.addressCount > 1 && <span className="muted"> ×{r.addressCount}</span>}</td>
                      <td>{r.amount}</td>
                      <td>{r.symbol}</td>
                      <td className="note">{r.note}</td>
                      <td>
                        {r.errors.map((e) => (
                          <div key={e} className="error small">{e}</div>
                        ))}
                        {r.dupOf !== undefined && !r.errors.length && <div className="warn small">duplicate of line {r.dupOf}</div>}
                        {!r.errors.length && c && 'failed' in c && <div className="muted small">not checked ({c.failed})</div>}
                        {!r.errors.length && !c && <div className="muted small">checking…</div>}
                        {findings.map((f, i) => (
                          <div key={i} className={`guard-item ${f.severity}`}>
                            <span className="guard-tag">{f.severity === 'info' ? 'ok' : f.severity === 'low' ? 'note' : f.severity === 'medium' ? 'warn' : 'risk'}</span>
                            <span>{f.message}</span>
                          </div>
                        ))}
                        {rowNeedsAck(r) && (
                          <label className="guard-confirm">
                            <input type="checkbox" checked={!!acked[r.line]} disabled={running} onChange={(e) => setAcked((a) => ({ ...a, [r.line]: e.target.checked }))} />
                            <span>i checked this address</span>
                          </label>
                        )}
                      </td>
                      <td>{stateTag(r)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="estimate">
            <div className="estimate-total">
              <span className="muted">totals (rows to send)</span>
            </div>
            <div className="estimate-lines">
              {[...totals].map(([asset, t]) => {
                const b = balanceOf(asset)
                return (
                  <span key={asset}>
                    {fmt(totalNumber(t), 6)} {t.symbol} <span className="muted">in {t.count} rows · balance {b === null ? 'unknown' : fmt(b, 6)}</span>
                  </span>
                )
              })}
              {overspent.map((o) => (
                <span key={o} className="warn">! {o}</span>
              ))}
              {feeFresh ? (
                <>
                  <span>
                    estimated fees ≈ {fmt(feeFresh.total, 4)} trx{' '}
                    <span className="muted">
                      ({feeFresh.shapes.map((s) => `${s.count} × ${fmt(feeFresh.perShape[s.key] ?? 0, 4)}${s.activated ? '' : ' (activates)'}`).join(' + ')}); upper bound, staked bandwidth is used up progressively
                    </span>
                  </span>
                  {feeFresh.warnings.map((w) => (
                    <span key={w} className="warn">! {w}</span>
                  ))}
                </>
              ) : (
                <span className="muted">{fee ? 'fee estimate is outdated' : 'fees not estimated yet'}</span>
              )}
              {feeError && <span className="warn">! estimate failed: {feeError}</span>}
            </div>
          </div>

          <TxOptionsInput value={opts} onChange={setOpts} />
          <label className="check">
            <input type="checkbox" checked={stopOnError} onChange={(e) => setStopOnError(e.target.checked)} />
            <span>stop on the first failure</span>
          </label>

          <div className="row">
            <button onClick={estimateFees} disabled={active.length === 0 || feeBusy || running}>
              {feeBusy ? 'estimating…' : 'estimate fees'}
            </button>
            {!running && (
              <button className="primary" disabled={!ready || waiting.length === 0} onClick={() => begin(waiting)}>
                {started && sentCount > 0 ? `resume (${waiting.length} left)` : `run ${waiting.length} payments`}
              </button>
            )}
            {running && (
              <button className="danger" onClick={() => (stopRef.current = true)}>
                stop after this tx
              </button>
            )}
            {failedRows.length > 0 && !running && (
              <button
                title="Check the log / explorer first: a failed row may still have been broadcast"
                disabled={!ready}
                onClick={() => begin(failedRows)}
              >
                retry {failedRows.length} failed
              </button>
            )}
            <button onClick={exportCsv} disabled={!started}>
              export results csv
            </button>
          </div>
          {unacked.length > 0 && <div className="warn small">! {unacked.length} row(s) need the "i checked this address" tick</div>}
          {failedRows.length > 0 && !running && (
            <div className="muted small">a failed row may still have been broadcast (timeout): look it up in the log or the explorer before retrying.</div>
          )}
        </>
      )}

      {starting && (
        <div className="modal-backdrop">
          <div className="modal review">
            <div className={`modal-head ${network === 'mainnet' ? 'danger-head' : ''}`}>
              <span>review batch</span>
              <span>{network}</span>
            </div>
            <div className="modal-body">
              {network === 'mainnet' && <div className="warn small">mainnet: these are real transactions</div>}
              <div className="review-rows">
                <div className="review-row"><span className="muted">from</span><span>#{from.id} <span className="mono-wrap">{from.address}</span></span></div>
                <div className="review-row"><span className="muted">payments</span><span><b>{pendingList.length}</b> to send one after another</span></div>
                <div className="review-row">
                  <span className="muted">total</span>
                  <span>
                    {[...totalsByAsset(pendingList)].map(([asset, t]) => (
                      <div key={asset}><b>{fmt(totalNumber(t), 6)} {t.symbol}</b> <span className="muted">in {t.count} rows</span></div>
                    ))}
                  </span>
                </div>
                <div className="review-row"><span className="muted">fees</span><span>{feeFresh ? `≈ ${fmt(feeFresh.total, 4)} trx (estimate)` : 'not estimated'}</span></div>
                <div className="review-row"><span className="muted">options</span><span>{baseOpts ? JSON.stringify(baseOpts) : 'own key, no note'}{stopOnError ? ' · stops on first failure' : ''}</span></div>
              </div>
              {overspent.map((o) => (
                <div key={o} className="guard-item high"><span className="guard-tag">risk</span><span>{o}</span></div>
              ))}
              {pendingList.some((r) => (checkOf(r)?.findings ?? []).some((f) => f.severity === 'high')) && (
                <div className="guard-item medium"><span className="guard-tag">warn</span><span>some recipients have high-risk findings (ticked in the table)</span></div>
              )}
              <div className="actions">
                <button className="ghost" onClick={() => setStarting(false)}>cancel</button>
                <button className={network === 'mainnet' ? 'danger' : 'primary'} onClick={confirmStart}>confirm and send {pendingList.length}</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
