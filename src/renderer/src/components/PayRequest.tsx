import { Suspense, lazy, useState } from 'react'
import type { NetworkId, TokenState } from '../../../shared/types'
import { isPayUri, type PayRequest } from '../../../shared/payUri'
// the camera scanner pulls in the QR decoder (~250 KB source): load it when scanning starts (W42)
const QrScanner = lazy(() => import('./ColdQr').then((m) => ({ default: m.QrScanner })))

/** What App hands to the send forms (see docs/decisions/0017-payment-requests.md). */
export interface PayCtx {
  /** a parsed request waiting to be applied by the form that owns its token */
  request?: PayRequest
  /** drop the pending request once a form has applied it */
  clear: () => void
  /** parse text; routes to the right send tab and stores the request. Returns an error message or undefined. */
  onPay: (text: string) => string | undefined
  network: NetworkId
  onTokens: (s: TokenState) => void
}

const groups = (a: string) => a.match(/.{1,6}/g)?.join(' ') ?? a

/**
 * Paste / scan buttons for a payment request. Typing or pasting a `tron:` URI into the address field also works
 * through `wrapAddress`. A request only fills fields, it never sends.
 */
export function usePayInput(pay?: PayCtx) {
  const [err, setErr] = useState<string>()
  const submit = (text: string) => setErr(pay?.onPay(text))
  /** use as the address field's onChange: URIs are intercepted, plain input goes to `set` */
  const wrapAddress = (set: (v: string) => void) => (v: string) => {
    if (pay && isPayUri(v)) submit(v)
    else {
      setErr(undefined)
      set(v)
    }
  }
  return { err, setErr, submit, wrapAddress }
}

export function PayRequestBar({ input }: { input: ReturnType<typeof usePayInput> }) {
  const [scan, setScan] = useState(false)
  const paste = async () => {
    try {
      input.submit(await navigator.clipboard.readText())
    } catch {
      input.setErr('Clipboard is not readable here: paste the request into the address field instead.')
    }
  }
  return (
    <div className="pay-bar">
      <div className="row">
        <button className="ghost" onClick={paste} title="Fill the form from a tron: payment request on the clipboard">
          paste request
        </button>
        <button className="ghost" onClick={() => setScan(!scan)}>
          {scan ? 'stop camera' : 'scan request'}
        </button>
        <span className="muted small">or paste a tron: link into the address field</span>
      </div>
      {input.err && <div className="warn small">! {input.err}</div>}
      {scan && (
        <Suspense fallback={<div className="muted small">starting camera…</div>}>
          <QrScanner
            onClose={() => setScan(false)}
            onPayload={(text) => {
              setScan(false)
              input.submit(text)
            }}
          />
        </Suspense>
      )}
    </div>
  )
}

/** Shown after a request was applied: the full address is printed so a swapped one is visible. */
export function RequestBanner({
  request,
  symbol,
  network,
  onClose
}: {
  request: PayRequest
  symbol: string
  network: NetworkId
  onClose: () => void
}) {
  return (
    <div className="pay-banner">
      <div>
        request filled: {request.amount ?? 'no amount'} {symbol}
        {request.memo ? ` · memo "${request.memo}"` : ''}
      </div>
      <div className="mono">to {groups(request.address)}</div>
      {request.network && request.network !== network && (
        <div className="warn small">
          ! the request is for {request.network}, the selected network is {network}
        </div>
      )}
      <div className="muted small">Check the address and amount against the request. Nothing is sent until you press send.</div>
      <button className="link" onClick={onClose}>
        dismiss
      </button>
    </div>
  )
}

/** Unknown token in a request: offer to add it (metadata is read on chain) instead of adding it silently. */
export function UnknownTokenBanner({ request, pay }: { request: PayRequest; pay: PayCtx }) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string>()
  const kind = /^\d+$/.test(request.token) ? 'TRC10 id' : 'TRC20 contract'
  const add = () => {
    setBusy(true)
    setErr(undefined)
    window.api
      .addToken(pay.network, request.token)
      .then(pay.onTokens)
      .catch((e: Error) => setErr(e.message))
      .finally(() => setBusy(false))
  }
  return (
    <div className="pay-banner">
      <div className="warn">! this request asks for a token that is not in your list</div>
      <div className="mono">
        {kind} {request.token}
      </div>
      <div className="muted small">
        Anyone can publish a token with any symbol. Add it only if you expect exactly this contract. Adding reads its name
        and decimals on chain, then fills the form.
      </div>
      {err && <div className="warn small">! {err}</div>}
      <div className="row">
        <button onClick={add} disabled={busy}>
          {busy ? 'adding…' : 'add token'}
        </button>
        <button className="ghost" onClick={pay.clear}>
          ignore request
        </button>
      </div>
    </div>
  )
}
