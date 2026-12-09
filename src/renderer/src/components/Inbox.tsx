import { useCallback, useEffect, useState } from 'react'
import type { InboxItem, PublicKey } from '../../../shared/types'
import { envelopeFileName, wrapTx } from '../../../shared/coldEnvelope'
import { expiresText, progressText, remainingLocal } from '../../../shared/inbox'
import type { RunTx } from '../App'
import { Status, short } from '../ui'
import type { TxReview } from './Review'
import { QrPlayer } from './ColdQr'

interface Props {
  keys: PublicKey[]
  /** reload trigger (network, offline, items added elsewhere) */
  reloadKey: string
  offline: boolean
  runTx: RunTx
  busy: boolean
  /** load a tx into the sign-tx editor */
  onOpen: (json: string) => void
  /** number of live (not expired) items, for the tab badge */
  onCount: (n: number) => void
}

/** Local queue of partially signed txs (ADR 0016): progress, remaining keys, sign / export / broadcast / remove. */
export function Inbox({ keys, reloadKey, offline, runTx, busy, onOpen, onCount }: Props) {
  const [items, setItems] = useState<InboxItem[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [qr, setQr] = useState<string>()
  const [working, setWorking] = useState<string>()
  const [saved, setSaved] = useState<string>()
  const [, tick] = useState(0)

  const publish = (list: InboxItem[]) => {
    setItems(list)
    onCount(list.filter((i) => i.state !== 'expired').length)
  }
  const load = useCallback(
    async (refresh: boolean) => {
      setError(undefined)
      try {
        publish(await window.api.inboxList(false)) // stored rows first, the node read follows
        if (refresh && !offline) {
          setLoading(true)
          publish(await window.api.inboxList(true))
        }
      } catch (e: any) {
        setError(e.message)
      } finally {
        setLoading(false)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [offline]
  )
  useEffect(() => {
    load(true)
  }, [load, reloadKey])
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 15000)
    return () => clearInterval(t)
  }, [])

  const signable = keys.filter((k) => k.canSign)
  const mine = (it: InboxItem) => remainingLocal(it.keys, it.signers, signable.map((k) => k.address))
  const idsOf = (addrs: string[]) => addrs.map((a) => signable.find((k) => k.address === a)!.id)

  const sign = async (it: InboxItem) => {
    setWorking(it.txid)
    setError(undefined)
    try {
      await window.api.signTx(it.json, idsOf(mine(it)))
      await load(false)
    } catch (e: any) {
      setError(e.message)
    } finally {
      setWorking(undefined)
    }
  }
  const envelope = (it: InboxItem) => {
    const tx = JSON.parse(it.json)
    return wrapTx(tx, tx.signature?.length ? 'signed' : 'unsigned', it.network, it.label)
  }
  const saveFile = async (it: InboxItem) => {
    try {
      const env = envelope(it)
      const r = await window.api.saveTxFile(envelopeFileName(env), JSON.stringify(env, null, 2))
      if (r) {
        setSaved(it.txid)
        setTimeout(() => setSaved(undefined), 3000)
      }
    } catch (e: any) {
      setError(e.message)
    }
  }
  const remove = async (it: InboxItem) => {
    await window.api.inboxRemove(it.txid)
    await load(false)
  }
  const broadcast = async (it: InboxItem) => {
    const r = await runTx(
      `Broadcast ${it.kind} ${short(it.txid)}`,
      () => window.api.broadcastTx(it.json),
      {
        action: 'broadcast',
        broadcast: true,
        rows: [
          { label: 'type', value: it.kind },
          { label: 'account', value: <span className="mono-wrap">{it.owner}</span> },
          { label: 'permission', value: `id ${it.permissionId} (${it.permissionName || '?'})` },
          { label: 'weight', value: `${it.weight ?? '?'} of ${it.threshold}` },
          { label: 'expires', value: expiresText(it.expiration) },
          { label: 'txid', value: <span className="mono-wrap">{it.txid}</span> }
        ],
        findings: []
      } satisfies TxReview
    )
    if (r?.ok) await load(false)
  }

  return (
    <div className="field inbox">
      <span>
        inbox{items.length ? ` (${items.length})` : ''}
{' '}
        <button className="link" onClick={() => load(true)} disabled={loading || offline}>
          refresh
        </button>
      </span>
      {error && <Status kind="error">{error}</Status>}
      {loading && <Status kind="loading">checking signatures…</Status>}
      {items.length === 0 ? (
        !loading && (
          <Status kind="empty">
            nothing waiting. transactions that need more signatures than this wallet can give appear here, and any
            transaction below can be saved with "save to inbox".
          </Status>
        )
      ) : (
        <div className="pending-list">
          {items.map((it) => {
            const left = mine(it)
            const expired = it.state === 'expired'
            const soon = !expired && it.expiration - Date.now() < 3_600_000
            return (
              <div key={it.txid} className={`inbox-item ${it.state}`}>
                <div className="inbox-head">
                  <span className="inbox-label">{it.label}</span>
                  <span className={it.state === 'ready' ? 'ok' : expired ? 'error' : 'muted'}>
                    {expired ? 'expired' : it.state === 'ready' ? 'ready' : 'waiting'}
                  </span>
                </div>
                <div className="inbox-meta small">
                  <span>{progressText(it.weight, it.threshold, it.signers.length)}</span>
                  <span className={soon ? 'warn' : 'muted'}>
                    {expired ? 'expired' : `expires in ${expiresText(it.expiration)}`}
                  </span>
                  <span className="muted">{it.permissionName ? `${it.permissionName} (id ${it.permissionId})` : `permission id ${it.permissionId}`}</span>
                  <span className="mono muted">{short(it.txid)}</span>
                </div>
                <div className="small muted">
                  {expired
                    ? 'cannot be signed or broadcast any more; remove it when done'
                    : it.state === 'ready'
                      ? 'enough weight: can be broadcast'
                      : left.length
                        ? `can still sign here: ${left.map((a) => `#${signable.find((k) => k.address === a)!.id} ${short(a)}`).join(', ')}`
                        : 'no key of this wallet can add a signature: export it for the other signers'}
                </div>
                <div className="row">
                  {!expired && it.state !== 'ready' && left.length > 0 && (
                    <button className="primary" disabled={working === it.txid} onClick={() => sign(it)}>
                      {working === it.txid ? 'signing…' : `sign with my keys (${left.length})`}
                    </button>
                  )}
                  {it.state === 'ready' && !offline && (
                    <button className="primary" disabled={busy} onClick={() => broadcast(it)}>
                      broadcast
                    </button>
                  )}
                  <button className="ghost" onClick={() => onOpen(it.json)}>
                    open
                  </button>
                  <button className="ghost" onClick={() => saveFile(it)}>
                    {saved === it.txid ? 'saved' : 'export file'}
                  </button>
                  <button className="ghost" onClick={() => setQr(qr === it.txid ? undefined : it.txid)}>
                    {qr === it.txid ? 'hide qr' : 'export qr'}
                  </button>
                  <button className="ghost" onClick={() => remove(it)}>
                    remove
                  </button>
                </div>
                {qr === it.txid && <QrPlayer payload={JSON.stringify(envelope(it))} onClose={() => setQr(undefined)} />}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
