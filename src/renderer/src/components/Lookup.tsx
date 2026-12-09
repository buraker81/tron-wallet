import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { NetworkId } from '../../../shared/types'
import { parseTxRef, type DecodedParam, type Movement, type PartyLabel, type TxLookup } from '../../../shared/txlookup'
import { fmt } from '../ui'

/** a request from outside the tab (history row, palette): the nonce makes the same txid run again */
export interface LookupRequest {
  txid: string
  nonce: number
}

interface Recent {
  txid: string
  type: string
  result: string
  network: NetworkId
  at: number
}

// recent lookups live for the session only (module scope survives tab switches, nothing is written to disk)
let recents: Recent[] = []

const LABEL_CLASS: Record<PartyLabel['kind'], string> = {
  own: 'ok',
  'watch-only': 'muted',
  contact: 'ok',
  token: 'muted',
  contract: 'muted',
  tag: 'muted',
  scam: 'error'
}

const when = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' utc' : 'n/a')

/** read-only decoder for any tx of the selected network (docs/decisions/0028-tx-lookup.md) */
export function Lookup({ network, request }: { network: NetworkId; request?: LookupRequest }) {
  const [input, setInput] = useState('')
  const [data, setData] = useState<TxLookup>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [explorer, setExplorer] = useState('')
  const [list, setList] = useState(recents)
  const [copied, setCopied] = useState(false)
  const seq = useRef(0)

  useEffect(() => {
    window.api.explorerUrl('').then(setExplorer).catch(() => undefined)
  }, [network])

  const run = async (text: string) => {
    const my = ++seq.current
    setError(undefined)
    if (!parseTxRef(text)) {
      setData(undefined)
      setError('Not a transaction id: paste 64 hex characters or a Tronscan transaction link')
      return
    }
    setLoading(true)
    try {
      const r = await window.api.lookupTx(text)
      if (my !== seq.current) return
      setData(r)
      recents = [{ txid: r.txid, type: r.typeLabel, result: r.result, network: r.network as NetworkId, at: Date.now() }, ...recents.filter((x) => !(x.txid === r.txid && x.network === r.network))].slice(0, 10)
      setList(recents)
    } catch (e: any) {
      if (my !== seq.current) return
      setData(undefined)
      setError(e.message)
    } finally {
      if (my === seq.current) setLoading(false)
    }
  }

  // an outside request fills the field and runs
  useEffect(() => {
    if (!request) return
    setInput(request.txid)
    void run(request.txid)
  }, [request?.txid, request?.nonce])

  // a different network makes the shown result stale
  useEffect(() => {
    setData((d) => (d && d.network !== network ? undefined : d))
  }, [network])

  const addr = (a: string | undefined): ReactNode => {
    if (!a) return <span className="muted">n/a</span>
    const l = data?.labels[a]
    return (
      <span className="mono-wrap">
        {a}
        {l && <span className={LABEL_CLASS[l.kind]}> ({l.text})</span>}
      </span>
    )
  }

  const value = (p: DecodedParam): ReactNode => (p.address ? addr(p.value) : <span className="mono-wrap">{p.value}</span>)

  const amountOf = (m: Movement): string => {
    if (m.kind === 'nft') return `nft #${m.tokenId ?? '?'}`
    if (m.kind === 'approval') {
      if (m.tokenId !== undefined) return `nft #${m.tokenId}`
      if (m.unlimited) return m.raw === undefined ? 'all tokens' : 'unlimited'
      return m.amount !== undefined ? `${m.amount} ${m.symbol ?? ''}`.trim() : `${m.raw ?? '?'} raw units`
    }
    if (m.amount !== undefined) return `${m.amount} ${m.symbol ?? ''}`.trim()
    return `${m.raw ?? '?'} raw units${m.symbol ? '' : ' (token unknown)'}`
  }

  const kindLabel = (m: Movement): string => (m.kind === 'approval' ? 'allows' : m.kind)

  return (
    <div className="form">
      <div className="muted small">
        Reads any transaction of {network} from the node and explains it: parties, amounts, method, events, fees and
        warnings. Read-only: nothing is signed or sent.
      </div>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <label className="field" style={{ flex: 1, minWidth: 260 }}>
          <span>txid or tronscan link</span>
          <input
            className="mono"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && !loading && run(input)}
            placeholder="64 hex characters, or https://tronscan.org/#/transaction/…"
            spellCheck={false}
            aria-label="transaction id or link"
          />
        </label>
        <button onClick={() => run(input)} disabled={loading || !input.trim()}>
          {loading ? 'reading…' : 'decode'}
        </button>
      </div>
      {error && <div className="error" role="alert">{error}</div>}

      {list.length > 0 && (
        <div className="muted small">
          recent (this session):{' '}
          {list
            .filter((r) => r.network === network)
            .map((r) => (
              <button key={r.txid} className="ghost" title={`${r.type} ${r.result.toLowerCase()}`} onClick={() => (setInput(r.txid), run(r.txid))}>
                {r.txid.slice(0, 8)}
              </button>
            ))}
        </div>
      )}

      {data && (
        <>
          <dl className="kv single">
            <KV k="type" v={`${data.typeLabel} (${data.type})`} />
            <KV k="result" v={data.result.toLowerCase().replace(/_/g, ' ')} cls={data.result === 'SUCCESS' ? 'ok' : data.pending ? 'muted' : 'error'} />
            {data.revertReason && <KV k="reason" v={data.revertReason} cls="error" />}
            <KV k="block" v={data.pending ? 'not in a block yet (pending)' : `${data.block}${data.confirmations !== undefined ? ` · ${fmt(data.confirmations, 0)} confirmations` : ''}`} />
            {data.time && <KV k="time" v={when(data.time)} />}
            <KV k="txid" v={data.txid} />
            <div className="kv-row">
              <dt>from</dt>
              <dd>{addr(data.owner)}</dd>
            </div>
            {data.to && (
              <div className="kv-row">
                <dt>to</dt>
                <dd>{addr(data.to)}</dd>
              </div>
            )}
            {data.facts.map(([k, v]) => (
              <KV key={k} k={k.replace(/_/g, ' ')} v={v} />
            ))}
            {data.memo && <KV k="memo" v={data.memo} />}
            <KV k="permission" v={`id ${data.permissionId} · ${data.signatures} signature${data.signatures === 1 ? '' : 's'}`} />
          </dl>

          <div className="section-title">findings</div>
          {data.findings.length === 0 ? (
            <div className="muted">Nothing unusual found by the checks below (checked against your keys, contacts and history).</div>
          ) : (
            <div className="guard">
              {data.findings.map((f, i) => (
                <div key={i} className={`guard-item ${f.severity === 'low' ? 'info-low' : f.severity}`}>
                  <span className="guard-tag">{f.rule}</span>
                  <span className="mono-wrap">{f.message}</span>
                </div>
              ))}
            </div>
          )}
          {data.notes.map((n) => (
            <div key={n} className="muted small">
              note: {n}
            </div>
          ))}

          {data.movements.length > 0 && (
            <>
              <div className="section-title">movements</div>
              <div className="table-scroll">
                <table className="nodes hist">
                  <thead>
                    <tr>
                      <th>what</th>
                      <th>from</th>
                      <th>to</th>
                      <th>amount</th>
                      <th>token</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.movements.map((m, i) => (
                      <tr key={i} className={m.failed ? 'dim' : ''}>
                        <td className="nowrap">
                          {kindLabel(m)}
                          {m.failed && <span className="error"> (not done)</span>}
                          <span className="muted"> {m.source}</span>
                        </td>
                        <td>{addr(m.from)}</td>
                        <td>{addr(m.to)}</td>
                        <td className="nowrap">{amountOf(m)}</td>
                        <td className="mono-wrap muted">{m.token ? addr(m.token) : m.kind === 'trx' ? 'trx' : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {data.call && (
            <>
              <div className="section-title">call</div>
              <div>
                <span className="mono-wrap">{data.call.signature ?? `selector 0x${data.call.selector}`}</span>{' '}
                <span className="muted small">
                  {data.call.source === 'abi' ? 'decoded with the contract ABI' : data.call.source === 'table' ? 'decoded with the built-in method table (the contract has no published ABI for it)' : 'not decoded'}
                </span>
              </div>
              {data.call.params.length > 0 && (
                <dl className="kv single">
                  {data.call.params.map((p, i) => (
                    <div className="kv-row" key={i}>
                      <dt>{p.name ?? `arg ${i}`}</dt>
                      <dd>
                        {value(p)} <span className="muted small">{p.type}</span>
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
              {data.call.words && data.call.words.length > 0 && (
                <details className="params">
                  <summary>{data.call.words.length} raw argument words</summary>
                  <pre className="mono small">{data.call.words.map((w, i) => `${i}: ${w}`).join('\n')}</pre>
                </details>
              )}
            </>
          )}

          {data.events.length > 0 && (
            <>
              <div className="section-title">events ({data.events.length})</div>
              <div className="table-scroll">
                <table className="nodes hist">
                  <tbody>
                    {data.events.map((e) => (
                      <tr key={e.index}>
                        <td className="nowrap muted">#{e.index}</td>
                        <td>{addr(e.address)}</td>
                        <td>
                          {e.name ? (
                            <>
                              <b>{e.name}</b>
                              {e.source === 'abi' && <span className="muted small"> abi</span>}
                              {e.params.map((p, i) => (
                                <div key={i}>
                                  <span className="muted">{p.name ?? `arg ${i}`}:</span> {value(p)}
                                </div>
                              ))}
                            </>
                          ) : (
                            <span className="muted mono-wrap">
                              topic {e.topic0 ?? 'n/a'}
                              {e.data ? ` · data ${e.data.slice(0, 160)}${e.data.length > 160 ? '…' : ''}` : ''}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {data.internal.length > 0 && (
            <>
              <div className="section-title">internal transactions</div>
              <ul className="rules">
                {data.internal.map((it, i) => (
                  <li key={i}>
                    {addr(it.from)} → {addr(it.to)} {it.trx} trx{it.note ? <span className="muted"> {it.note}</span> : null}
                  </li>
                ))}
              </ul>
            </>
          )}

          <div className="section-title">fees</div>
          <dl className="kv single">
            <KV k="burned" v={`${fmt(data.fees.totalTrx, 6)} trx${data.fees.parts.length ? ' = ' + data.fees.parts.map((p) => `${p.label} ${fmt(p.trx, 6)}`).join(' + ') : ''}`} />
            <KV
              k="bandwidth"
              v={`${fmt(data.fees.bandwidthUsed, 0)} used from staked / free bandwidth${data.fees.bandwidthBurnedTrx ? `, ${fmt(data.fees.bandwidthBurnedTrx, 6)} trx burned for the rest` : ''}`}
            />
            {(data.fees.energyTotal > 0 || data.fees.energyBurnedTrx > 0) && (
              <KV
                k="energy"
                v={`${fmt(data.fees.energyTotal, 0)} total: ${fmt(data.fees.energyUsed, 0)} from staking${data.fees.originEnergy ? `, ${fmt(data.fees.originEnergy, 0)} paid by the contract owner` : ''}${data.fees.energyBurnedTrx ? `, ${fmt(data.fees.energyBurnedTrx, 6)} trx burned for the rest` : ''}`}
              />
            )}
          </dl>

          <div className="row" style={{ alignItems: 'center' }}>
            <a href={explorer + data.txid} target="_blank" rel="noreferrer">
              open in tronscan
            </a>
            <button
              className="ghost"
              onClick={() => {
                void navigator.clipboard.writeText(JSON.stringify(data.raw, null, 2))
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              }}
            >
              {copied ? 'copied' : 'copy raw json'}
            </button>
          </div>
          <details className="params">
            <summary>raw json</summary>
            <pre className="mono small" style={{ maxHeight: 360, overflow: 'auto' }}>
              {JSON.stringify(data.raw, null, 2)}
            </pre>
          </details>
        </>
      )}
    </div>
  )
}

function KV({ k, v, cls }: { k: string; v: string; cls?: string }) {
  return (
    <div className="kv-row">
      <dt>{k}</dt>
      <dd className={`mono-wrap ${cls ?? ''}`}>{v}</dd>
    </div>
  )
}
