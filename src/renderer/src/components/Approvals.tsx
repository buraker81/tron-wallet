import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ApprovalRow, ApprovalsResult, NetworkId, PublicKey, TokenConfig } from '../../../shared/types'
import type { ContractCallInput } from '../../../shared/abi'
import { formatAllowance, riskyRows } from '../../../shared/approvals'
import type { RunTx } from '../App'
import { EMPTY_TX_OPTS, TxContext, TxOptionsInput, short, toOpts } from '../ui'
import { walletCanSign } from '../../../shared/signers'

const when = (ms: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : 'n/a')

const FLAG_TEXT: Record<string, string> = {
  unlimited: 'unlimited allowance',
  'not-contract': 'spender is not a contract',
  'unknown-spender': 'spender is not in your keys or contacts',
  stale: 'old approval still open',
  'unlisted-token': 'token is not in your token list'
}

/** approve(spender, 0) through the contract builder */
const revokeCall = (r: ApprovalRow): ContractCallInput => ({
  contract: r.token,
  signature: 'approve(address,uint256)',
  values: [r.spender, '0'],
  callValue: '0',
  feeLimit: '100'
})

interface Props {
  from: PublicKey
  keys: PublicKey[]
  network: NetworkId
  runTx: RunTx
  busy: boolean
  tokens: TokenConfig[]
}

/** Open TRC20 allowances of the selected account, with revoke per row and "revoke all risky". */
export function Approvals({ from, network, runTx, busy, tokens }: Props) {
  const [data, setData] = useState<ApprovalsResult>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [extra, setExtra] = useState<{ token: string; spender: string }[]>([])
  const [showRevoked, setShowRevoked] = useState(false)
  const [opts, setOpts] = useState(EMPTY_TX_OPTS)
  const [manualToken, setManualToken] = useState('')
  const [manualSpender, setManualSpender] = useState('')
  const [bulk, setBulk] = useState<{ medium: boolean; running: boolean; done: number; total: number; note?: string }>()
  const stop = useRef(false)
  const address = from.address
  const { keys, perms } = useContext(TxContext)
  // a watch-only account can still be revoked when its permission is held here (moved owner, multisig)
  const signable = walletCanSign(from, keys, perms)
  const noKey = 'this wallet holds no key that can sign for this account (watch-only)'

  const load = async (fresh = false, withExtra = extra) => {
    setLoading(true)
    setError(undefined)
    try {
      setData(await window.api.approvals(address, withExtra, fresh))
    } catch (e: any) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    setData(undefined)
    setExtra([])
    void load(false, [])
  }, [address, network])

  const rows = useMemo(() => (data?.rows ?? []).filter((r) => showRevoked || r.allowance !== '0'), [data, showRevoked])
  const open = (data?.rows ?? []).filter((r) => r.allowance !== '0')
  const candidates = bulk ? riskyRows(data?.rows ?? [], bulk.medium) : []

  const revoke = async (r: ApprovalRow): Promise<boolean> => {
    const call = revokeCall(r)
    const res = await runTx(
      `Revoke ${r.symbol} allowance of ${short(r.spender)} from #${from.id}`,
      () => window.api.contractCall(from.id, call, toOpts(opts)),
      { action: 'contractCall', kind: 'call', to: r.spender, args: [call], opts: toOpts(opts) }
    )
    return !!res && (res.ok || !!res.pending)
  }

  const revokeOne = async (r: ApprovalRow) => {
    if (await revoke(r)) setTimeout(() => void load(true), 4000)
  }

  const runBulk = async () => {
    if (!bulk) return
    const list = candidates
    stop.current = false
    setBulk({ ...bulk, running: true, done: 0, total: list.length, note: undefined })
    let done = 0
    let note: string | undefined
    for (const r of list) {
      if (stop.current) {
        note = 'stopped'
        break
      }
      const ok = await revoke(r)
      if (!ok) {
        note = `stopped at ${r.symbol} / ${short(r.spender)}: cancelled or failed (see the log)`
        break
      }
      done++
      setBulk((b) => b && { ...b, done })
    }
    setBulk((b) => b && { ...b, running: false, done, note: note ?? 'done' })
    setTimeout(() => void load(true), 4000)
  }

  const addManual = () => {
    const next = [...extra, { token: manualToken.trim(), spender: manualSpender.trim() }]
    setExtra(next)
    setManualToken('')
    setManualSpender('')
    void load(true, next)
  }

  const trc20 = tokens.filter((t) => t.type === 'trc20')

  return (
    <div className="form">
      <div className="row">
        <button className="ghost" onClick={() => load(true)} disabled={loading}>
          {loading ? 'reading…' : 'refresh'}
        </button>
        <label className="inline small">
          <input type="checkbox" checked={showRevoked} onChange={(e) => setShowRevoked(e.target.checked)} />
          <span className="muted">show revoked</span>
        </label>
        <div className="spacer" />
        <button
          disabled={!signable || busy || loading || bulk?.running || riskyRows(data?.rows ?? [], false).length === 0}
          title={signable ? undefined : noKey}
          onClick={() => setBulk({ medium: false, running: false, done: 0, total: 0 })}
        >
          revoke all risky ({riskyRows(data?.rows ?? [], false).length})
        </button>
      </div>

      {!signable && (
        <div className="warn">
          Watch-only account: allowances are shown for monitoring; revoking needs a key of this account (or build the
          approve(spender, 0) call elsewhere).
        </div>
      )}
      {error && <div className="error">{error}</div>}
      {!data && !error && <div className="muted">Reading allowances…</div>}
      {data && !data.historyKnown && (
        <div className="muted small">
          no cached history for this account yet: open the history tab and sync, or add a token and spender below.
        </div>
      )}
      {data && data.skipped > 0 && (
        <div className="muted small">{data.skipped} older token / spender pairs were not read (limit per refresh).</div>
      )}
      {data && rows.length === 0 && data.historyKnown && (
        <div className="muted">
          no open approvals found in the history{open.length === 0 && data.rows.length > 0 ? ' (all revoked)' : ''}.
        </div>
      )}

      {bulk && (
        <div className="card bulk">
          <h3 className="sec-title">revoke all risky</h3>
          {!bulk.running && bulk.done === 0 && !bulk.note && (
            <label className="inline small">
              <input type="checkbox" checked={bulk.medium} onChange={(e) => setBulk({ ...bulk, medium: e.target.checked })} />
              <span className="muted">include medium risk</span>
            </label>
          )}
          <ul className="small">
            {candidates.map((r) => (
              <li key={r.token + r.spender}>
                {r.symbol} to {r.label ?? short(r.spender)} <span className={`flag ${r.risk}`}>{r.risk}</span>
              </li>
            ))}
          </ul>
          <div className="muted small">
            One transaction per approval, one after another. Each is reviewed on mainnet or when review is on. A cancelled
            or failed one stops the run.
          </div>
          {(bulk.running || bulk.note) && (
            <div className="small">
              {bulk.done} / {bulk.total || candidates.length} revoked{bulk.note ? ` · ${bulk.note}` : ''}
            </div>
          )}
          <div className="row">
            {!bulk.running && !bulk.note && (
              <button disabled={busy || candidates.length === 0} onClick={runBulk}>
                revoke {candidates.length}
              </button>
            )}
            {bulk.running && <button onClick={() => (stop.current = true)}>stop after this one</button>}
            {!bulk.running && (
              <button className="ghost" onClick={() => setBulk(undefined)}>
                close
              </button>
            )}
          </div>
        </div>
      )}

      {rows.length > 0 && (
        <div className="table-scroll">
          <table className="nodes hist">
            <thead>
              <tr>
                <th>token</th>
                <th>spender</th>
                <th>allowance</th>
                <th>last approve</th>
                <th>risk</th>
                <th><span className="sr-only">actions</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.token + r.spender}>
                  <td className="nowrap" title={r.token}>
                    {r.symbol} <span className="muted">{short(r.token)}</span>
                  </td>
                  <td className="nowrap" title={r.spender}>
                    {short(r.spender)}{' '}
                    <span className="muted">
                      {r.label ?? ''}
                      {r.spenderIsContract === true ? ' contract' : r.spenderIsContract === false ? ' account' : ''}
                    </span>
                  </td>
                  <td className="nowrap">
                    {r.allowance === null ? (
                      <span className="muted">unknown</span>
                    ) : r.allowance === '0' ? (
                      <span className="muted">0 (revoked)</span>
                    ) : r.unlimited ? (
                      <span className="flag high">unlimited</span>
                    ) : (
                      formatAllowance(r.allowance, r.decimals)
                    )}
                  </td>
                  <td className="nowrap muted">
                    {r.lastTxid ? <span title={r.lastTxid}>{when(r.lastTime)}</span> : 'added by hand'}
                  </td>
                  <td className="small" title={r.flags.map((f) => FLAG_TEXT[f]).join('\n')}>
                    <span className={`flag ${r.risk}`}>{r.risk}</span>{' '}
                    <span className="muted">{r.flags.map((f) => f.replace('-', ' ')).join(', ')}</span>
                  </td>
                  <td>
                    <button className="ghost" disabled={!signable || busy || bulk?.running || r.allowance === '0'} title={signable ? undefined : noKey} onClick={() => revokeOne(r)}>
                      revoke
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <details className="params">
        <summary>check a token and spender by hand</summary>
        <div className="muted small">
          Approvals are found from this account's own approve transactions in the history. For one made some other way, read
          its allowance here.
        </div>
        <div className="row">
          <label className="field">
            <span>token</span>
            <div className="addr-input">
              <input value={manualToken} onChange={(e) => setManualToken(e.target.value.trim())} placeholder="T..." />
              <select aria-label="pick a listed token" value="" onChange={(e) => e.target.value && setManualToken(e.target.value)}>
                <option value="">pick a token…</option>
                {trc20.map((t) => (
                  <option key={t.id} value={t.address}>
                    {t.symbol} {short(t.address)}
                  </option>
                ))}
              </select>
            </div>
          </label>
          <label className="field">
            <span>spender</span>
            <input value={manualSpender} onChange={(e) => setManualSpender(e.target.value.trim())} placeholder="T..." />
          </label>
          <button className="ghost" disabled={!manualToken || !manualSpender || loading} onClick={addManual}>
            check
          </button>
        </div>
      </details>

      <TxOptionsInput value={opts} onChange={setOpts} />
    </div>
  )
}
