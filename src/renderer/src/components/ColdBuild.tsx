import { useEffect, useState } from 'react'
import type { PublicKey, TokenConfig } from '../../../shared/types'
import { unwrapTx } from '../../../shared/coldEnvelope'
import { validAmount } from '../../../shared/units'
import { AddressInput, short } from '../ui'

const EXPIRY: [string, number][] = [
  ['1 hour', 60],
  ['6 hours', 360],
  ['12 hours', 720],
  ['24 hours (max)', 1439]
]

interface Props {
  keys: PublicKey[]
  tokens: TokenConfig[]
  /** receives the unsigned tx JSON and a label; the sign-tx tab then shows and exports it */
  onBuilt: (txJson: string, label: string) => void
}

/** Online side of cold signing: build send-trx / send-token without signing (ADR 0011). */
export function ColdBuild({ keys, tokens, onBuilt }: Props) {
  const [fromId, setFromId] = useState<number>(keys[0]?.id ?? 0)
  const [asset, setAsset] = useState('TRX')
  const [to, setTo] = useState('')
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [minutes, setMinutes] = useState(360)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  useEffect(() => {
    if (!keys.some((k) => k.id === fromId)) setFromId(keys[0]?.id ?? 0)
  }, [keys, fromId])
  useEffect(() => {
    if (asset !== 'TRX' && !tokens.some((t) => t.id === asset)) setAsset('TRX')
  }, [tokens, asset])

  const from = keys.find((k) => k.id === fromId)
  const token = tokens.find((t) => t.id === asset)
  const valid =
    !!from && to.startsWith('T') && to.length === 34 && (asset === 'TRX' ? Number(amount) > 0 : !!token && validAmount(amount, token.decimals))

  const build = async () => {
    if (!from) return
    setBusy(true)
    setError(undefined)
    try {
      const sym = token?.symbol ?? 'TRX'
      const label = `send ${amount} ${sym} #${from.id} → ${short(to)}`
      const opts = { expireMinutes: minutes, ...(note.trim() ? { note: note.trim() } : {}) }
      const r =
        asset === 'TRX'
          ? await window.api.buildUnsigned('sendTrx', from.id, [to, Number(amount)], opts, label)
          : await window.api.buildUnsigned('sendToken', from.id, [asset, to, amount], opts, label)
      onBuilt(unwrapTx(r.json).txJson, r.label)
    } catch (e: any) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <details className="tx-opts cold-build">
      <summary>build unsigned tx (to sign on an offline machine)</summary>
      <div className="form">
        <div className="muted small">
          Builds a send without signing it, valid for the chosen time. It opens below, where you can save it as a file
          or show it as an animated QR for the offline machine.
        </div>
        <label className="field">
          <span>from</span>
          <select value={fromId} onChange={(e) => setFromId(Number(e.target.value))}>
            {keys.map((k) => (
              <option key={k.id} value={k.id}>
                #{k.id} {short(k.address)} {k.label ?? ''}
                {k.canSign ? '' : ' (watch-only)'}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>asset</span>
          <select value={asset} onChange={(e) => setAsset(e.target.value)}>
            <option value="TRX">TRX</option>
            {tokens.map((t) => (
              <option key={t.id} value={t.id}>
                {t.symbol} ({t.type})
              </option>
            ))}
          </select>
        </label>
        <div className="field">
          <span>to</span>
          <AddressInput value={to} onChange={setTo} keys={keys} exclude={from?.address ?? ''} />
        </div>
        <label className="field">
          <span>amount</span>
          <input value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" />
        </label>
        <label className="field">
          <span>note (optional, public on chain)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        <label className="field">
          <span>valid for</span>
          <select value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
            {EXPIRY.map(([l, m]) => (
              <option key={m} value={m}>
                {l}
              </option>
            ))}
          </select>
        </label>
        {error && <div className="error">{error}</div>}
        <div className="row">
          <button className="primary" disabled={!valid || busy} onClick={build}>
            {busy ? 'building…' : 'build unsigned'}
          </button>
        </div>
      </div>
    </details>
  )
}
