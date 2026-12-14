import type { IncomingFees } from '../../../../shared/historyData'
import { FEE_PARTS } from '../../../../shared/txtypes'
import { Addr, fmt } from '../../ui'

/** keyless mainnet TronGrid answers about 3 requests a second; testnets are faster */
const RECEIPTS_PER_SEC = 3

/**
 * Deposits: what the senders of incoming txs burned to send them (their cost, not ours), for the History range and
 * filters. Per cause, per asset and per sender; token deposits count once their receipt is read.
 */
export function Deposits({
  inc,
  labels,
  symbolOf,
  receipts,
  onSender,
  onShowDeposits,
  onLookup
}: {
  inc: IncomingFees
  labels: Map<string, string>
  symbolOf: (contract: string) => string | undefined
  /** reading every pending receipt: running, how many done, start */
  receipts: { running: boolean; done: number; loadAll: () => void }
  /** list this sender's txs in the table */
  onSender: (address: string) => void
  /** direction filter = in */
  onShowDeposits: () => void
  onLookup?: (txid: string) => void
}) {
  if (inc.txs === 0 && inc.unknown === 0) return null
  const avg = inc.txs ? inc.fee / inc.txs : 0
  const share = (v: number) => (inc.fee > 0 ? v / inc.fee : 0)
  const assetName = (a: IncomingFees['byAsset'][number]) =>
    a.asset === 'trx' ? 'trx' : a.asset === 'other' ? 'other txs' : symbolOf(a.asset) ?? `${a.unit || 'token'} ${a.asset.slice(0, 6)}…`
  const minutes = Math.max(1, Math.round(inc.unknown / RECEIPTS_PER_SEC / 60))
  const bar = (v: number) => (
    <span className="fee-share">
      <span className="share-bar">
        <span style={{ width: `${Math.max(v > 0 ? 2 : 0, share(v) * 100)}%` }} />
      </span>
      <span className="muted">{v > 0 ? `${fmt(share(v) * 100, 1)}%` : ''}</span>
    </span>
  )
  return (
    <div className="panel deposits-panel" aria-label="deposits">
      <div className="panel-head">
        <span className="panel-title">deposits · fees burned by senders</span>
        <span className="big">{fmt(inc.fee, 4)} trx</span>
        <span className="spacer" />
        <button className="link" onClick={onShowDeposits}>
          show deposits
        </button>
      </div>
      <div className="muted small">What the senders of incoming txs paid to send them: their cost, not this address's.</div>

      <dl className="kv compact deposits-kv">
        <div className="kv-row">
          <dt>deposits with known fee</dt>
          <dd>{fmt(inc.txs, 0)}</dd>
        </div>
        <div className="kv-row">
          <dt>average per deposit</dt>
          <dd>{fmt(avg, 4)} trx</dd>
        </div>
        <div className="kv-row">
          <dt>largest</dt>
          <dd>
            {inc.max ? (
              onLookup ? (
                <button className="link" onClick={() => onLookup(inc.max!.txid)} title={inc.max.txid}>
                  {fmt(inc.max.fee, 4)} trx
                </button>
              ) : (
                `${fmt(inc.max.fee, 4)} trx`
              )
            ) : (
              '—'
            )}
          </dd>
        </div>
        <div className="kv-row" title="the sender covered it with staked energy / bandwidth or its free daily bandwidth">
          <dt>sent without burning</dt>
          <dd>{fmt(inc.zeroFee, 0)}</dd>
        </div>
        <div className="kv-row">
          <dt>resources used</dt>
          <dd>
            {fmt(inc.energy, 0)} · {fmt(inc.bandwidth, 0)} B
          </dd>
        </div>
      </dl>

      {inc.unknown > 0 && (
        <div className="warn row center deposits-pending">
          <span>
            {fmt(inc.unknown, 0)} token deposit{inc.unknown === 1 ? '' : 's'} without a receipt yet: not counted above
            {receipts.running ? ` · reading receipts${receipts.done ? ` (${fmt(receipts.done, 0)} read)` : ''}…` : ''}
          </span>
          <span className="spacer" />
          {!receipts.running && (
            <button className="link" onClick={receipts.loadAll} title={`one request per receipt, about ${minutes} min on keyless mainnet`}>
              load all (~{minutes} min)
            </button>
          )}
        </div>
      )}

      {inc.fee > 0 && (
        <>
          <div className="fee-group">
            <span className="fee-group-title">by cause</span>
          </div>
          {FEE_PARTS.filter((p) => inc.fees[p.key] > 0).map((p) => (
            <div key={p.key} className="fee-row indent" title={p.hint}>
              <span className="fee-label">{p.label}</span>
              <span className="fee-value">{fmt(inc.fees[p.key], 4)} trx</span>
              <span className="fee-count muted">
                {p.key === 'activation' && inc.activations > 0 ? 'this account was activated by its sender' : ''}
              </span>
              {bar(inc.fees[p.key])}
            </div>
          ))}
        </>
      )}

      {inc.byAsset.length > 0 && (
        <div className="table-scroll">
          <table className="nodes hist deposits-table" aria-label="deposit fees by asset">
            <thead>
              <tr>
                <th>asset</th>
                <th className="num">deposits</th>
                <th className="num">received</th>
                <th className="num">fees burned</th>
                <th className="num">average</th>
              </tr>
            </thead>
            <tbody>
              {inc.byAsset.map((a) => (
                <tr key={a.asset}>
                  <td title={a.asset}>{assetName(a)}</td>
                  <td className="num">{fmt(a.txs, 0)}</td>
                  <td className="num">{a.asset === 'other' ? '—' : fmt(a.amount, 4)}</td>
                  <td className="num">{fmt(a.fee, 4)} trx</td>
                  <td className="num">{fmt(a.txs ? a.fee / a.txs : 0, 4)} trx</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {inc.bySender.length > 0 && (
        <div className="table-scroll">
          <table className="nodes hist deposits-table" aria-label="deposit fees by sender">
            <thead>
              <tr>
                <th>sender</th>
                <th className="num">deposits</th>
                <th className="num">fees burned</th>
                <th className="num">average</th>
                <th>share</th>
              </tr>
            </thead>
            <tbody>
              {inc.bySender.map((s) => (
                <tr key={s.address}>
                  <td>
                    <button className="link keep-case" onClick={() => onSender(s.address)} title={`list the txs with ${s.address}`}>
                      {labels.get(s.address) ?? <Addr address={s.address} />}
                    </button>
                  </td>
                  <td className="num">{fmt(s.txs, 0)}</td>
                  <td className="num">{fmt(s.fee, 4)} trx</td>
                  <td className="num">{fmt(s.txs ? s.fee / s.txs : 0, 4)} trx</td>
                  <td>{bar(s.fee)}</td>
                </tr>
              ))}
              {inc.otherSenders.senders > 0 && (
                <tr className="muted">
                  <td>
                    {fmt(inc.otherSenders.senders, 0)} other sender{inc.otherSenders.senders === 1 ? '' : 's'}
                  </td>
                  <td className="num">{fmt(inc.otherSenders.txs, 0)}</td>
                  <td className="num">{fmt(inc.otherSenders.fee, 4)} trx</td>
                  <td className="num">{fmt(inc.otherSenders.txs ? inc.otherSenders.fee / inc.otherSenders.txs : 0, 4)} trx</td>
                  <td>{bar(inc.otherSenders.fee)}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
