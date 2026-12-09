import { useEffect, useState } from 'react'
import type { NetworkId, PublicKey, TokenConfig, TxSummary } from '../../../shared/types'
import { envelopeFileName, unwrapTx, wrapTx } from '../../../shared/coldEnvelope'
import type { RunTx } from '../App'
import { short } from '../ui'
import type { TxReview } from './Review'
import { ColdBuild } from './ColdBuild'
import { QrPlayer, QrScanner } from './ColdQr'
import { Inbox } from './Inbox'

export interface PendingEntry {
  txid: string
  label: string
  json: string
  network: NetworkId
}

interface Props {
  keys: PublicKey[]
  network: NetworkId
  pending: PendingEntry[]
  /** currently opened tx json (lifted to App so the log can open a pending tx here) */
  json: string
  setJson: (json: string) => void
  onUpdated: (txid: string, json: string) => void
  onDone: (txid: string) => void
  runTx: RunTx
  busy: boolean
  tokens: TokenConfig[]
  /** offline mode (ADR 0011): local review and signing only, no broadcast */
  offline: boolean
  /** W16: number of live inbox items, for the tab badge */
  onInboxCount: (n: number) => void
}

const fmtTime = (ms: number) => new Date(ms).toLocaleString('en-GB')
const left = (ms: number) => {
  const s = Math.round((ms - Date.now()) / 1000)
  if (s <= 0) return 'expired'
  if (s < 120) return `${s}s left`
  if (s < 7200) return `${Math.round(s / 60)} min left`
  return `${(s / 3600).toFixed(1)} h left`
}

export function SignTx({ keys, network, pending, json, setJson, onUpdated, onDone, runTx, busy, tokens, offline, onInboxCount }: Props) {
  const [summary, setSummary] = useState<TxSummary>()
  const [error, setError] = useState<string>()
  const [signers, setSigners] = useState<number[]>([])
  const [working, setWorking] = useState(false)
  const [copied, setCopied] = useState(false)
  const [qr, setQr] = useState<'show' | 'scan'>()
  /** where the current json came from (file / camera / built here) and warnings about it */
  const [source, setSource] = useState<{ label?: string; warn?: string; info?: string }>()
  const [, tick] = useState(0)
  const [inboxTick, setInboxTick] = useState(0)
  const [inboxMsg, setInboxMsg] = useState<string>()

  // re-inspect whenever the json or network changes
  // (the previous summary stays on screen until the new one arrives, so the page does not jump)
  useEffect(() => {
    setError(undefined)
    setSigners([])
    if (!json.trim()) {
      setSummary(undefined)
      return
    }
    let alive = true
    window.api
      .inspectTx(json)
      .then((s) => alive && setSummary(s))
      .catch((e) => {
        if (!alive) return
        setSummary(undefined)
        setError(e.message)
      })
    return () => {
      alive = false
    }
  }, [json, network, offline])

  // keep the countdown fresh
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 5000)
    return () => clearInterval(t)
  }, [])

  const approved = new Set(summary?.approved ?? [])
  const keyByAddr = new Map(keys.map((k) => [k.address, k]))
  const candidates = summary?.offline
    ? keys.filter((k) => k.canSign && !approved.has(k.address)) // offline: permission unknown, any wallet key may be picked
    : (summary?.keys ?? [])
        .map((pk) => keyByAddr.get(pk.address))
        .filter((k): k is PublicKey => !!k && k.canSign && !approved.has(k.address))
  const ready = summary?.status === 'ENOUGH_PERMISSION'
  const expired = !!summary && summary.expiration <= Date.now()

  /** file text or scanned payload: envelope or bare tx json */
  const importText = (text: string, from: string) => {
    try {
      const u = unwrapTx(text)
      setJson(u.txJson)
      setSource({
        label: u.label,
        info: `${from}${u.stage ? ` · ${u.stage}` : ''}${u.network ? ` · built for ${u.network}` : ''}`,
        warn:
          u.network && u.network !== network
            ? `This transaction was built for ${u.network}, but ${network} is selected. A transaction does not carry its network: switch the network before checking it.`
            : undefined
      })
      setError(undefined)
    } catch (e: any) {
      setError(e.message)
    }
  }
  const openFile = async () => {
    try {
      const f = await window.api.openTxFile()
      if (f) importText(f.text, f.path.split(/[\\/]/).pop() ?? 'file')
    } catch (e: any) {
      setError(e.message)
    }
  }
  /** the current tx as a transfer envelope (stage follows the signatures it carries) */
  const envelope = () => {
    const parsed = JSON.parse(json)
    const tx = parsed.transaction ?? parsed.tx ?? parsed
    const stage = tx.signature?.length ? 'signed' : 'unsigned'
    return wrapTx(tx, stage, network, source?.label ?? `${summary?.contractType ?? 'tx'} ${short(summary?.txid ?? '')}`)
  }
  const [saved, setSaved] = useState<string>()
  const saveFile = async () => {
    try {
      const env = envelope()
      const r = await window.api.saveTxFile(envelopeFileName(env), JSON.stringify(env, null, 2))
      if (r) {
        setSaved(r.path)
        setTimeout(() => setSaved(undefined), 4000)
      }
    } catch (e: any) {
      setError(e.message)
    }
  }

  const saveToInbox = async () => {
    setError(undefined)
    try {
      const it = await window.api.inboxAdd(json, source?.info?.includes('· unsigned') || source?.info?.includes('· signed') ? 'envelope' : 'import', source?.label)
      setInboxTick((x) => x + 1)
      setInboxMsg(`in inbox: ${it.signers.length} signature${it.signers.length === 1 ? '' : 's'} merged`)
      setTimeout(() => setInboxMsg(undefined), 4000)
    } catch (e: any) {
      setError(e.message)
    }
  }

  const sign = async () => {
    setWorking(true)
    setError(undefined)
    try {
      const r = await window.api.signTx(json, signers)
      setSummary(r.summary)
      setSigners([])
      onUpdated(r.summary.txid, r.json)
      setJson(r.json)
      setInboxTick((x) => x + 1)
    } catch (e: any) {
      setError(e.message)
    } finally {
      setWorking(false)
    }
  }

  return (
    <div className="form">
      <div className="muted">
        Collect signatures for a multisig transaction. Paste a transaction JSON (from this app, TronWeb or
        wallet-cli) or open one that is waiting for signatures. It must be broadcast on the network it was built on
        ({network} now).
      </div>
      {offline && (
        <div className="muted">
          Offline mode: import an unsigned transaction (file or QR), check it below, sign it with a key of this wallet
          and export the signed transaction (file or QR). Broadcasting happens on the online machine.
        </div>
      )}
      {!offline && <ColdBuild keys={keys} tokens={tokens} onBuilt={(txJson, label) => {
        setJson(txJson)
        setSource({ label, info: 'built here · unsigned' })
      }} />}

      <Inbox
        keys={keys}
        reloadKey={`${network}:${pending.map((p) => p.txid).join(',')}:${inboxTick}`}
        offline={offline}
        runTx={runTx}
        busy={busy}
        onOpen={setJson}
        onCount={onInboxCount}
      />

      <div className="row">
        <button className="ghost" onClick={openFile}>
          open file…
        </button>
        <button className="ghost" onClick={() => setQr(qr === 'scan' ? undefined : 'scan')}>
          {qr === 'scan' ? 'stop camera' : 'scan with camera'}
        </button>
      </div>
      {qr === 'scan' && (
        <QrScanner
          onClose={() => setQr(undefined)}
          onPayload={(text) => {
            setQr(undefined)
            importText(text, 'camera')
          }}
        />
      )}
      {source?.info && <div className="muted small">imported: {source.info}</div>}
      {source?.warn && <div className="warn">{source.warn}</div>}

      <label className="field">
        <span>transaction json</span>
        <textarea
          className="mono tx-json"
          rows={5}
          value={json}
          onChange={(e) => (setSource(undefined), setJson(e.target.value))}
          placeholder='{"txID": "...", "raw_data": {...}, "raw_data_hex": "...", "signature": [...]}'
          spellCheck={false}
        />
      </label>
      {error && <div className="error">{error}</div>}

      {summary && (
        <>
          <dl className="kv single">
            <Row k="type" v={summary.contractType} />
            <Row k="account" v={`${summary.owner}${keyByAddr.get(summary.owner) ? `  (#${keyByAddr.get(summary.owner)!.id})` : ''}`} />
            {summary.params.map(([k, v]) => (
              <Row key={k} k={k.replace(/_/g, ' ')} v={v} />
            ))}
            {summary.note && <Row k="note" v={summary.note} />}
            <Row k="permission" v={`${summary.permissionName || '?'} (id ${summary.permissionId})`} />
            <Row
              k="expires"
              v={`${fmtTime(summary.expiration)} · ${left(summary.expiration)}`}
              cls={expired ? 'error' : ''}
            />
            <Row k="txid" v={summary.txid} />
          </dl>

          {summary.expiration - Date.now() < 3_600_000 && !expired && (
            <div className="warn">
              Expires in {left(summary.expiration).replace(' left', '')}: it may not reach the other machine in time.
              {offline ? ' This check uses this machine\'s clock.' : ''}
            </div>
          )}
          {summary.offline ? (
            <div className="field">
              <span>signatures: {summary.signatures}</span>
              {summary.approved.length > 0 && (
                <div className="mono-wrap small">signed by {summary.approved.join(', ')}</div>
              )}
              <div className="muted small">
                {summary.statusMessage}. The {summary.permissionId === 0 ? 'owner permission' : `permission id ${summary.permissionId}`} of the
                account decides whose signature counts.
              </div>
            </div>
          ) : (
          <div className="field">
            <span>
              signatures: weight {summary.weight} / {summary.threshold}
              {ready ? ' · ready to broadcast' : ''}
            </span>
            <table className="nodes">
              <thead>
                <tr>
                  <th>key</th>
                  <th>weight</th>
                  <th>in this app</th>
                  <th>signed</th>
                </tr>
              </thead>
              <tbody>
                {summary.keys.map((pk) => {
                  const k = keyByAddr.get(pk.address)
                  const done = approved.has(pk.address)
                  return (
                    <tr key={pk.address}>
                      <td className="mono">{pk.address}</td>
                      <td>{pk.weight}</td>
                      <td>
                        {k ? (
                          <>
                            #{k.id} {k.label && <span className="muted">{k.label}</span>}
                            {!k.canSign && <span className="warn"> watch-only</span>}
                          </>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className={done ? 'ok' : 'muted'}>{done ? 'signed' : 'no'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            {summary.statusMessage && !ready && <span className="muted small">{summary.statusMessage}</span>}
          </div>
          )}

          {!ready && !expired && (
            <div className="field">
              <span>sign with{summary.offline ? ' (a key that is not a signer of the permission makes an invalid signature)' : ''}</span>
              {candidates.length === 0 ? (
                <div className="muted">
                  None of the remaining keys are in this app. Copy the JSON and send it to the other signers.
                </div>
              ) : (
                <div className="signers">
                  {candidates.map((k) => (
                    <label key={k.id} className="check">
                      <input
                        type="checkbox"
                        checked={signers.includes(k.id)}
                        onChange={(e) =>
                          setSigners((s) => (e.target.checked ? [...s, k.id] : s.filter((x) => x !== k.id)))
                        }
                      />
                      <span>
                        #{k.id} {short(k.address)} {k.label && <span className="muted">{k.label}</span>}
                        {summary.offline && (
                          <span className={k.address === summary.owner ? 'ok' : 'warn'}>
                            {k.address === summary.owner ? ' owner of this account' : ' not the account owner'}
                          </span>
                        )}
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="row">
            {!ready && (
              <button className="primary" disabled={!signers.length || working || expired} onClick={sign}>
                {working ? 'signing…' : `sign (${signers.length})`}
              </button>
            )}
            <button
              className={ready ? 'primary' : ''}
              disabled={!ready || busy || expired || offline}
              title={offline ? 'Offline mode: broadcast on the online machine' : undefined}
              onClick={async () => {
                const txid = summary.txid
                const r = await runTx(`Broadcast ${summary.contractType} ${short(txid)}`, () =>
                  window.api.broadcastTx(json),
                  {
                    action: 'broadcast', broadcast: true,
                    rows: [
                      { label: 'type', value: summary.contractType },
                      { label: 'account', value: <span className="mono-wrap">{summary.owner}</span> },
                      ...summary.params.map(([k, v]) => ({ label: k, value: <span className="mono-wrap">{v}</span> })),
                      { label: 'permission', value: `id ${summary.permissionId} (${summary.permissionName})` },
                      { label: 'weight', value: `${summary.weight} of ${summary.threshold} (${summary.signatures} signature${summary.signatures === 1 ? '' : 's'})` },
                      { label: 'expires', value: `${fmtTime(summary.expiration)} (${left(summary.expiration)})` },
                      ...(summary.note ? [{ label: 'note', value: summary.note }] : []),
                      { label: 'txid', value: <span className="mono-wrap">{txid}</span> }
                    ],
                    findings: [
                      ...(summary.expiration - Date.now() < 120000 ? [{ rule: 'resource' as const, severity: 'medium' as const, message: 'expires in under 2 minutes: it may not confirm in time', needsConfirm: false }] : [])
                    ]
                  } satisfies TxReview
                )
                if (r?.ok) (onDone(txid), setInboxTick((x) => x + 1))
              }}
            >
              broadcast
            </button>
            <button className="ghost" onClick={saveToInbox} title="keep it in the inbox; the same txid merges signatures">
              {inboxMsg ?? 'save to inbox'}
            </button>
            <button className="ghost" onClick={saveFile}>
              {saved ? 'saved' : 'save file'}
            </button>
            <button className="ghost" onClick={() => setQr(qr === 'show' ? undefined : 'show')}>
              {qr === 'show' ? 'hide qr' : 'show qr'}
            </button>
            <button
              className="ghost"
              onClick={() => {
                navigator.clipboard.writeText(json)
                setCopied(true)
                setTimeout(() => setCopied(false), 1200)
              }}
            >
              {copied ? 'copied' : 'copy json'}
            </button>
            <button className="ghost" onClick={() => setJson('')}>
              clear
            </button>
          </div>
          {qr === 'show' && <QrPlayer payload={JSON.stringify(envelope())} onClose={() => setQr(undefined)} />}
        </>
      )}
    </div>
  )
}

function Row({ k, v, cls }: { k: string; v: string; cls?: string }) {
  return (
    <div className="kv-row">
      <dt>{k}</dt>
      <dd className={`mono-wrap ${cls ?? ''}`}>{v}</dd>
    </div>
  )
}
