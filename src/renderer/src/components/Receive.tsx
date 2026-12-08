import { useMemo, useState } from 'react'
import { encode } from 'uqr'
import type { NetworkId } from '../../../shared/types'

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
  onClose
}: {
  address: string
  id: number
  network: NetworkId
  label?: string
  onClose: () => void
}) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    navigator.clipboard.writeText(address)
    setCopied(true)
    setTimeout(() => setCopied(false), 1200)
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
            <AddressQr address={address} />
          </div>
          <div className="mono qr-addr">{groups}</div>
          <p className="muted small">
            The address is the same on every TRON network. Deposits only arrive where the sender uses the same network
            (now selected: {network}).
          </p>
          <div className="actions">
            <button onClick={copy}>{copied ? 'copied' : 'copy address'}</button>
            <button onClick={onClose}>close</button>
          </div>
        </div>
      </div>
    </div>
  )
}
