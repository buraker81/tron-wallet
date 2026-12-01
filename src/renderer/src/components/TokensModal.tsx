import { useState } from 'react'
import type { NetworkId, TokenState } from '../../../shared/types'
import { Field, short } from '../ui'
import { NETWORK_LABELS } from './NodesModal'

/** List / add / remove tokens. Adding reads symbol, name and decimals on chain (current network's node). */
export function TokensModal({
  state,
  network,
  onState,
  onClose
}: {
  state: TokenState
  network: NetworkId
  onState: (s: TokenState) => void
  onClose: () => void
}) {
  const [ref, setRef] = useState('')
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string>()

  const run = async (fn: () => Promise<TokenState>) => {
    setError(undefined)
    try {
      onState(await fn())
      return true
    } catch (e: any) {
      setError(e.message)
      return false
    }
  }

  const add = async () => {
    setAdding(true)
    if (await run(() => window.api.addToken(network, ref.trim()))) setRef('')
    setAdding(false)
  }

  const nets = Object.keys(NETWORK_LABELS) as NetworkId[]
  // current network first
  const ordered = [network, ...nets.filter((n) => n !== network)]

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal wide" onClick={(e) => e.stopPropagation()}>
        <div className="row">
          <h3>tokens</h3>
          <div className="spacer" />
          <button onClick={onClose}>close</button>
        </div>
        <div className="muted small">
          Saved locally in <span className="mono">{state.path}</span> (git-ignored). USDT is built in.
        </div>

        <div className="row" style={{ alignItems: 'flex-end' }}>
          <Field label={`Add on ${NETWORK_LABELS[network]}: TRC20 contract address or TRC10 token id`}>
            <input
              className="mono"
              style={{ width: 380 }}
              value={ref}
              placeholder="T… or 1000001"
              onChange={(e) => setRef(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && ref.trim() && !adding && add()}
            />
          </Field>
          <button className="primary" disabled={!ref.trim() || adding} onClick={add}>
            {adding ? 'reading…' : 'add'}
          </button>
        </div>
        {error && <div className="error">{error}</div>}

        <table className="nodes">
          <thead>
            <tr>
              <th>symbol</th>
              <th>name</th>
              <th>network</th>
              <th>type</th>
              <th>contract / id</th>
              <th>decimals</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {ordered.flatMap((net) =>
              state.tokens
                .filter((t) => t.network === net)
                .map((t) => (
                  <tr key={t.id}>
                    <td>
                      <b>{t.symbol}</b>
                    </td>
                    <td>
                      {t.name} {t.builtin && <span className="muted small">(built-in)</span>}
                    </td>
                    <td>
                      <span className={`net-tag ${net}`}>{NETWORK_LABELS[net]}</span>
                    </td>
                    <td>{t.type}</td>
                    <td className="mono" title={t.address}>
                      {t.type === 'trc10' ? `#${t.address}` : short(t.address)}
                    </td>
                    <td>{t.decimals}</td>
                    <td className="nowrap">
                      {!t.builtin && (
                        <button className="link" onClick={() => run(() => window.api.removeToken(t.id))}>
                          remove
                        </button>
                      )}
                    </td>
                  </tr>
                ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
