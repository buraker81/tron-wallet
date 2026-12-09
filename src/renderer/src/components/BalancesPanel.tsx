import type { Balances, PriceResult } from '../../../shared/types'
import { fmtUsd, valueBalances } from '../../../shared/portfolio'
import { fmt, short } from '../ui'

export function BalancesPanel({ id, address, balances: b, prices, error, onRetry, onReceive }: {
  id: number
  address: string
  balances?: Balances
  /** W6: USD prices (mainnet); undefined while loading */
  prices?: PriceResult
  error?: string
  onRetry?: () => void
  onReceive?: () => void
}) {
  const used = b?.votes.reduce((s, v) => s + v.count, 0) ?? 0
  const priced = !!prices && !prices.unsupported && Object.keys(prices.prices).length > 0
  const value = b && priced ? valueBalances(b, prices.prices) : undefined
  const usd = (n?: number) => (n === undefined ? undefined : fmtUsd(n))
  return (
    <div className="account">
      <div className="account-head">
        <span className="addr-id">{String(id).padStart(2, '0')}</span>
        <span className="account-addr">{address}</span>
        {b && !b.activated && <span className="tag warn">not activated</span>}
        {onReceive && (
          <button className="link small" title="Show a QR code of this address" onClick={onReceive}>
            receive (qr)
          </button>
        )}
      </div>
      {b ? (
        <dl className="kv">
          <Row k="trx" v={fmt(b.trx)} usd={usd(value?.trx)} strong />
          {(b.tokens ?? []).map((x) => (
            <Row
              key={x.id}
              k={x.symbol.toLowerCase()}
              v={x.balance === null ? 'n/a' : fmt(x.balance)}
              title={x.type === 'trc10' ? `trc10 #${x.id.split(':')[2]}` : `trc20 ${x.id.split(':')[2]}`}
              usd={usd(value?.tokens[x.id])}
              strong
            />
          ))}
          {prices?.unsupported && <Row k="value" v="no market value on testnets" />}
          {value && (
            <Row
              k="value"
              v={`${fmtUsd(value.total)}${value.unpriced ? ` (+${value.unpriced} unpriced)` : ''}`}
              title={`Liquid TRX + listed tokens at market price${prices?.stale ? ` (stale: ${prices.error})` : ''}. Staked TRX is not counted.`}
              strong
            />
          )}
          {value?.staked !== undefined && (
            <Row
              k="value incl. staked"
              v={fmtUsd(value.total + value.staked)}
              title={`plus ${fmt(value.stakedTrx)} trx staked / delegated / unstaking (${fmtUsd(value.staked)})`}
            />
          )}
          {prices && !prices.unsupported && !priced && prices.error && <Row k="value" v={`no price: ${prices.error}`} />}
          <Row k="energy" v={`${fmt(Math.max(0, b.energy.limit - b.energy.used), 0)} / ${fmt(b.energy.limit, 0)}`} />
          <Row
            k="bandwidth"
            v={`${fmt(Math.max(0, b.bandwidth.limit - b.bandwidth.used), 0)} / ${fmt(b.bandwidth.limit, 0)}`}
          />
          <Row k="staked" v={b.frozen.length ? b.frozen.map((f) => `${fmt(f.amount)} ${f.type.toLowerCase()}`).join(', ') : '0'} />
          <Row k="tron power" v={`${fmt(b.tronPower, 0)} (${fmt(used, 0)} voted)`} />
          {(b.delegatedOut.energy > 0 || b.delegatedOut.bandwidth > 0) && (
            <Row k="delegated out" v={delegText(b.delegatedOut)} />
          )}
          {(b.delegatedIn.energy > 0 || b.delegatedIn.bandwidth > 0) && (
            <Row k="received" v={delegText(b.delegatedIn)} />
          )}
          {b.unfreezing.length > 0 && (
            <Row
              k="unstaking"
              v={b.unfreezing
                .map((u) => `${fmt(u.amount)} trx at ${new Date(u.expireAt).toLocaleString('en-GB')}`)
                .join(', ')}
            />
          )}
          {b.votes.length > 0 && (
            <Row k="votes" v={b.votes.map((v) => `${short(v.address)} ${fmt(v.count, 0)}`).join(', ')} />
          )}
        </dl>
      ) : error ? (
        <div className="load-error">
          <span className="error">failed to load: {error}</span>
          {onRetry && (
            <button className="link" onClick={onRetry}>
              retry
            </button>
          )}
        </div>
      ) : (
        <div className="muted pad">loading…</div>
      )}
    </div>
  )
}

const delegText = (d: { energy: number; bandwidth: number }) =>
  [d.energy > 0 && `${fmt(d.energy)} trx energy`, d.bandwidth > 0 && `${fmt(d.bandwidth)} trx bandwidth`]
    .filter(Boolean)
    .join(', ')

function Row({ k, v, strong, title, usd }: { k: string; v: string; strong?: boolean; title?: string; usd?: string }) {
  return (
    <div className="kv-row">
      <dt title={title}>{k}</dt>
      <dd className={strong ? 'strong' : ''}>
        {v}
        {usd && <span className="usd"> {usd}</span>}
      </dd>
    </div>
  )
}
