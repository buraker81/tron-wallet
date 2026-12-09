import { useMemo, useState } from 'react'
import { encode } from 'uqr'
import type { NetworkId, TokenConfig } from '../../../shared/types'
import { buildPayUri, MAX_MEMO_BYTES } from '../../../shared/payUri'
import { toRawUnits } from '../../../shared/units'

/** QR of an address, generated locally (uqr, no network). Drawn as one SVG path; always black on white to scan. */
export function AddressQr({ address, size = 220 }: { address: string; size?: number }) {
  const qr = useMemo(() => encode(address, { ecc: 'M', border: 2 }), [address])
  const d = useMemo(() => {
    let path = ''
    qr.data.forEach((row, y) =>
      row.forEach((on, x) => {
        if (on) path += `M${x} ${y}h1v1h-1z`
      })
    )
    return path
  }, [qr])
  return (
    <svg
      className="qr"
      width={size}
      height={size}
      viewBox={`0 0 ${qr.size} ${qr.size}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label={`QR code of ${address}`}
    >
      <rect width={qr.size} height={qr.size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  )
}

/** Receive modal: QR + full address in groups + copy. */
export function ReceiveModal({
  address,
  id,
  network,
  label,
  tokens = [],
  onClose
}: {
  address: string
  id: number
  network: NetworkId
  label?: string
  tokens?: TokenConfig[]
  onClose: () => void
}) {
  const [copied, setCopied] = useState<'address' | 'request'>()
  const [amount, setAmount] = useState('')
  const [tokenId, setTokenId] = useState('trx')
  const [memo, setMemo] = useState('')
  const [asAddress, setAsAddress] = useState(false)
  const token = tokens.find((t) => t.id === tokenId)
  // a request is only built when something is asked for; errors fall back to the address QR
  const asked = !!(amount.trim() || memo.trim() || token)
  const built = useMemo((): { uri?: string; error?: string } => {
    if (!asked) return {}
    try {
      const decimals = token ? token.decimals : 6
      if (amount.trim()) toRawUnits(amount.trim(), decimals)
      return { uri: buildPayUri({ address, amount: amount.trim() || undefined, token: token?.address, memo, network }) }
    } catch (e) {
      return { error: (e as Error).message }
    }
  }, [asked, amount, memo, token, address, network])
  const request = built.uri && !asAddress ? built.uri : undefined
  const copy = (what: 'address' | 'request') => {
    navigator.clipboard.writeText(what === 'request' && built.uri ? built.uri : address)
    setCopied(what)
    setTimeout(() => setCopied(undefined), 1200)
  }
  const groups = address.match(/.{1,6}/g)?.join(' ') ?? address
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal receive" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          receive · #{String(id).padStart(2, '0')}
          {label ? ` ${label}` : ''}
        </div>
        <div className="modal-body">
          <div className="qr-wrap">
            <AddressQr address={request ?? address} />
          </div>
          <div className="mono qr-addr">{groups}</div>
          <div className="receive-req">
            <div className="muted small">payment request (optional)</div>
            <div className="row">
              <input
                value={amount}
                onChange={(e) => setAmount(e.target.value.trim())}
                placeholder="amount"
                aria-label="amount"
              />
              <select value={tokenId} onChange={(e) => setTokenId(e.target.value)} aria-label="token">
                <option value="trx">TRX</option>
                {tokens.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.symbol} · {t.type}
                  </option>
                ))}
              </select>
            </div>
            <input
              value={memo}
              onChange={(e) => setMemo(e.target.value)}
              placeholder={`memo (max ${MAX_MEMO_BYTES} bytes)`}
              aria-label="memo"
            />
            {built.error && <div className="warn small">! {built.error}. Showing the plain address.</div>}
            {request && (
              <>
                <div className="mono small pay-uri">{request}</div>
                <div className="muted small">
                  The QR is a tron: request. Wallets that only read plain addresses may reject it.{' '}
                  <button className="link" onClick={() => setAsAddress(true)}>
                    show plain address QR
                  </button>
                </div>
              </>
            )}
            {built.uri && asAddress && (
              <button className="link" onClick={() => setAsAddress(false)}>
                show request QR
              </button>
            )}
          </div>
          <p className="muted small">
            The address is the same on every TRON network. Deposits only arrive where the sender uses the same network
            (now selected: {network}).
          </p>
          <div className="actions">
            <button onClick={() => copy('address')}>{copied === 'address' ? 'copied' : 'copy address'}</button>
            {built.uri && <button onClick={() => copy('request')}>{copied === 'request' ? 'copied' : 'copy request'}</button>}
            <button onClick={onClose}>close</button>
          </div>
        </div>
      </div>
    </div>
  )
}
