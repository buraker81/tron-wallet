import { useState } from 'react'
import type { NetworkCheck, NetworkId, NodeConfig, NodeState, NodeTestResult } from '../../../shared/types'
import { Field } from '../ui'
import { insecureHttp } from '../../../shared/redact'

export const NETWORK_LABELS: Record<NetworkId, string> = { shasta: 'Shasta', nile: 'Nile', mainnet: 'Mainnet' }

const blank = (network: NetworkId): NodeConfig => ({
  id: '',
  name: '',
  network,
  fullHost: 'http://127.0.0.1:8090',
  apiKey: ''
})

const mask = (k?: string) => (!k ? '—' : k.length <= 8 ? '••••' : `${k.slice(0, 4)}••••${k.slice(-4)}`)

export function NodesModal({
  state,
  network,
  checks,
  onCheck,
  onState,
  onClose
}: {
  state: NodeState
  network: NetworkId
  /** genesis checks per saved node id (from App) */
  checks: Record<string, NetworkCheck>
  onCheck: (id: string, c: NetworkCheck) => void
  onState: (s: NodeState) => void
  onClose: () => void
}) {
  const [editing, setEditing] = useState<NodeConfig>()
  const [reveal, setReveal] = useState<Record<string, boolean>>({})
  const [tests, setTests] = useState<Record<string, NodeTestResult | 'testing'>>({})
  const [error, setError] = useState<string>()
  const [warning, setWarning] = useState<string>()

  const run = async (fn: () => Promise<NodeState>) => {
    setError(undefined)
    setWarning(undefined)
    try {
      const s = await fn()
      setWarning(s.warning)
      onState(s)
      return true
    } catch (e: any) {
      setError(e.message)
      return false
    }
  }

  const test = async (node: NodeConfig, key = node.id) => {
    setTests((t) => ({ ...t, [key]: 'testing' }))
    const r = await window.api.testNode(node)
    setTests((t) => ({ ...t, [key]: r }))
    if (key !== '__form' && r.network) onCheck(key, r.network)
  }

  const nets = Object.keys(NETWORK_LABELS) as NetworkId[]

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal wide" onClick={(e) => e.stopPropagation()}>
        <div className="row">
          <h3>nodes</h3>
          <div className="spacer" />
          <button onClick={() => setEditing(blank(network))}>+ Add node</button>
          <button onClick={onClose}>Close</button>
        </div>
        <div className="muted small">
          Saved locally in <span className="mono">{state.path}</span> (git-ignored, contains API keys).
        </div>
        {error && <div className="error">{error}</div>}
        {warning && <div className="warn">{warning}</div>}

        <table className="nodes">
          <thead>
            <tr>
              <th>Active</th>
              <th>Name</th>
              <th>Network</th>
              <th>Full host</th>
              <th>API key</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {nets.flatMap((net) =>
              state.nodes
                .filter((n) => n.network === net)
                .map((n) => {
                  const t = tests[n.id]
                  return (
                    <tr key={n.id}>
                      <td>
                        <input
                          aria-label={`use ${n.name} on ${net}`}
                          type="radio"
                          name={`sel-${net}`}
                          checked={state.selected[net] === n.id}
                          onChange={() => run(() => window.api.selectNode(net, n.id))}
                        />
                      </td>
                      <td>
                        {n.name} {n.builtin && <span className="muted small">(built-in)</span>}
                      </td>
                      <td>
                        <span className={`net-tag ${net}`}>{NETWORK_LABELS[net]}</span>
                      </td>
                      <td className="mono">{n.fullHost}</td>
                      <td className="mono">
                        {reveal[n.id] ? n.apiKey || '—' : mask(n.apiKey)}{' '}
                        {n.apiKey && <span className="muted">({n.apiKeyIn === 'url' ? 'url' : 'header'})</span>}{' '}
                        {n.apiKey && (
                          <button className="link" onClick={() => setReveal((r) => ({ ...r, [n.id]: !r[n.id] }))}>
                            {reveal[n.id] ? 'Hide' : 'Show'}
                          </button>
                        )}
                      </td>
                      <td>
                        {(t || !checks[n.id]) && <TestStatus t={t} />}
                        <NetworkStatus c={t && t !== 'testing' ? t.network : checks[n.id]} network={net} />
                      </td>
                      <td className="nowrap">
                        <button className="link" onClick={() => test(n)}>
                          Test
                        </button>
                        <button className="link" onClick={() => setEditing({ ...n })}>
                          Edit
                        </button>
                        {!n.builtin && (
                          <button className="link" onClick={() => run(() => window.api.deleteNode(n.id))}>
                            Delete
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })
            )}
          </tbody>
        </table>

        {editing && (
          <div className="card form" style={{ maxWidth: 'none', marginTop: 12 }}>
            <b>{editing.id ? `Edit ${editing.name}` : 'Add node'}</b>
            <div className="row">
              <Field label="Name">
                <input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="My local node" />
              </Field>
              <Field label="Network">
                <select
                  value={editing.network}
                  disabled={editing.builtin}
                  onChange={(e) => setEditing({ ...editing, network: e.target.value as NetworkId })}
                >
                  {nets.map((n) => (
                    <option key={n} value={n}>
                      {NETWORK_LABELS[n]}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <Field label="Full host (HTTP API, e.g. http://127.0.0.1:8090 or https://go.getblock.io/{key})">
              <input
                className="mono"
                value={editing.fullHost}
                disabled={editing.builtin}
                onChange={(e) => setEditing({ ...editing, fullHost: e.target.value })}
              />
            </Field>
            <div className="row">
              <Field label="API key (optional)">
                <input
                  className="mono"
                  style={{ width: 340 }}
                  value={editing.apiKey ?? ''}
                  onChange={(e) => setEditing({ ...editing, apiKey: e.target.value })}
                />
              </Field>
              <Field label="API key in">
                <select
                  value={editing.apiKeyIn ?? 'header'}
                  onChange={(e) => setEditing({ ...editing, apiKeyIn: e.target.value as 'header' | 'url' })}
                >
                  <option value="header">header</option>
                  <option value="url">url</option>
                </select>
              </Field>
              {(editing.apiKeyIn ?? 'header') === 'header' && (
                <Field label="header name">
                  <input
                    className="mono"
                    value={editing.apiKeyHeader ?? ''}
                    placeholder="TRON-PRO-API-KEY"
                    onChange={(e) => setEditing({ ...editing, apiKeyHeader: e.target.value })}
                  />
                </Field>
              )}
            </div>
            {insecureHttp(editing.fullHost) && (
              <div className="warn">Plain http: on a non-local host. Requests and the API key travel unencrypted.</div>
            )}
            <div className="muted small">
              {(editing.apiKeyIn ?? 'header') === 'header'
                ? `Sent as the ${editing.apiKeyHeader || 'TRON-PRO-API-KEY'} header on every request (TronGrid style).`
                : editing.fullHost.includes('{key}')
                  ? 'The key replaces {key} in the full host.'
                  : 'The key is appended to the full host: <full host>/<key>/wallet/... Put {key} in the full host to place it elsewhere.'}
            </div>
            <div className="row" style={{ alignItems: 'center' }}>
              <button
                className="primary"
                onClick={async () => {
                  if (await run(() => window.api.saveNode(editing))) setEditing(undefined)
                }}
              >
                Save
              </button>
              <button onClick={() => test(editing, '__form')}>Test connection</button>
              <button onClick={() => setEditing(undefined)}>Cancel</button>
              <TestStatus t={tests.__form} />
              {tests.__form && tests.__form !== 'testing' && (
                <NetworkStatus c={tests.__form.network} network={editing.network} />
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** Genesis check: same chain / other known network / could not verify. */
function NetworkStatus({ c, network }: { c?: NetworkCheck; network: NetworkId }) {
  if (!c) return null
  if (c.status === 'ok') return <span className="ok small block">network ok (genesis matches)</span>
  if (c.status === 'mismatch')
    return (
      <span className="error small block" title={c.genesis}>
        wrong network: this is {c.actual ? NETWORK_LABELS[c.actual] : 'another network'}, not {NETWORK_LABELS[network]}
      </span>
    )
  return (
    <span className="warn small block" title={c.genesis ?? c.error}>
      network unverified{c.error ? `: ${c.error}` : ''}
    </span>
  )
}

function TestStatus({ t }: { t?: NodeTestResult | 'testing' }) {
  if (!t) return <span className="muted small">—</span>
  if (t === 'testing') return <span className="muted small">Testing…</span>
  return t.ok ? (
    <span className="ok small">
      OK · block {t.block?.toLocaleString('en-US')} · {t.latencyMs} ms
    </span>
  ) : (
    <span className="error small" title={t.error}>
      Failed: {t.error}
    </span>
  )
}
