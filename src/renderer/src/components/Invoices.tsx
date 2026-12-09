import { useEffect, useMemo, useState } from 'react'
import type { NetworkId, PublicKey, TokenConfig } from '../../../shared/types'
import { MAX_MEMO_BYTES, describeEval, invoiceUri, validateInvoice, type InvoiceState, type InvoiceView } from '../../../shared/invoices'
import { Actions, Addr, EmptyState, Field, Loading, Section, Status, fmtTime, short } from '../ui'
import { AddressQr } from './Receive'

/**
 * Invoices (ADR 0037): saved payment requests with detection of the matching incoming payment. Nothing is signed
 * or sent here. Ambiguous payments are listed under "possible payments" and only count once you attach them.
 */
interface Props {
  keys: PublicKey[]
  tokens: TokenConfig[]
  network: NetworkId
  /** account selected in the header: default receiving address */
  selected?: PublicKey
}

const FILTERS: ('all' | InvoiceState)[] = ['all', 'open', 'underpaid', 'overpaid', 'paid', 'expired']
const EXPIRIES: { label: string; minutes: number }[] = [
  { label: '1 hour', minutes: 60 },
  { label: '24 hours', minutes: 1440 },
  { label: '7 days', minutes: 10_080 },
  { label: '30 days', minutes: 43_200 },
  { label: 'never', minutes: 0 }
]

export function Invoices({ keys, tokens, network, selected }: Props) {
  const [all, setAll] = useState<InvoiceView[]>()
  const [error, setError] = useState<string>()
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>('all')
  const [creating, setCreating] = useState(false)
  const [open, setOpen] = useState<string>()
  const [confirmDelete, setConfirmDelete] = useState<string>()
  const [exported, setExported] = useState<string>()

  const apply = (l: InvoiceView[]) => setAll(l)
  const run = (p: Promise<InvoiceView[]>) => p.then(apply).catch((e: Error) => setError(e.message))
  const load = () => {
    setError(undefined)
    window.api.invoiceList().then(apply).catch((e: Error) => setError(e.message))
  }
  useEffect(load, [network]) // eslint-disable-line react-hooks/exhaustive-deps
  // a live hit that changed an invoice raises an alert: reload the states
  useEffect(() => window.api.onLiveAlert((alerts) => { if (alerts.some((a) => a.rule === 'invoice')) load() }), []) // eslint-disable-line react-hooks/exhaustive-deps

  const list = useMemo(() => (all ?? []).filter((v) => v.network === network).sort((a, b) => b.createdAt - a.createdAt), [all, network])
  const shown = list.filter((v) => filter === 'all' || v.eval.state === filter)
  const keyOf = (address: string) => keys.find((k) => k.address === address)
  const waiting = list.filter((v) => v.eval.candidates.length > 0 && v.eval.state !== 'paid').length

  if (creating) {
    return (
      <InvoiceForm
        keys={keys}
        tokens={tokens}
        network={network}
        defaultAddress={selected?.address ?? keys[0]?.address ?? ''}
        onCancel={() => setCreating(false)}
        onSave={async (input) => {
          setError(undefined)
          try {
            const before = new Set((all ?? []).map((v) => v.id))
            const next = await window.api.invoiceSave(input)
            apply(next)
            setOpen(next.find((v) => !before.has(v.id))?.id)
            setCreating(false)
          } catch (e: any) {
            return e.message as string
          }
        }}
      />
    )
  }

  const exportCsv = () => {
    setExported(undefined)
    window.api.invoiceExport().then((r) => r && setExported(`${r.count} invoice${r.count === 1 ? '' : 's'} saved to ${r.path}`)).catch((e: Error) => setError(e.message))
  }

  return (
    <div className="form invoices">
      <Section
        title="invoices"
        actions={
          <>
            <button className="ghost" onClick={load}>refresh</button>
            <button className="ghost" onClick={exportCsv} disabled={list.length === 0}>export csv</button>
            <button className="primary" onClick={() => setCreating(true)}>new invoice</button>
          </>
        }
      >
        <div className="muted small">payment requests with payment detection; nothing is signed or sent from here</div>
        {error && <Status kind="error">{error}</Status>}
        {exported && <Status kind="empty">{exported}</Status>}
        {all === undefined && !error && <Loading what="invoices" />}
        {waiting > 0 && <div className="warn small">{waiting} invoice{waiting > 1 ? 's have' : ' has'} a payment waiting for your decision</div>}
        {all !== undefined && list.length === 0 && (
          <EmptyState title="no invoices on this network" actions={[{ label: 'new invoice', onClick: () => setCreating(true), primary: true }]}>
            Ask for an amount, share the QR or the tron: link, and this tab tells you when the matching payment arrives.
          </EmptyState>
        )}
        {list.length > 0 && (
          <div className="row center" role="group" aria-label="filter">
            {FILTERS.map((f) => (
              <button key={f} className={`small-btn${filter === f ? ' on' : ''}`} aria-pressed={filter === f} onClick={() => setFilter(f)}>
                {f}{f !== 'all' ? ` (${list.filter((v) => v.eval.state === f).length})` : ''}
              </button>
            ))}
          </div>
        )}
        {list.length > 0 && shown.length === 0 && <Status kind="empty">no {filter} invoices.</Status>}
      </Section>
      {shown.map((v) => (
        <InvoiceItem
          key={v.id}
          v={v}
          to={keyOf(v.address)}
          expanded={open === v.id}
          onToggle={() => setOpen(open === v.id ? undefined : v.id)}
          confirmDelete={confirmDelete === v.id}
          onConfirmDelete={(on) => setConfirmDelete(on ? v.id : undefined)}
          run={run}
        />
      ))}
    </div>
  )
}

function InvoiceItem({
  v, to, expanded, onToggle, confirmDelete, onConfirmDelete, run
}: {
  v: InvoiceView
  to?: PublicKey
  expanded: boolean
  onToggle: () => void
  confirmDelete: boolean
  onConfirmDelete: (on: boolean) => void
  run: (p: Promise<InvoiceView[]>) => void
}) {
  const [copied, setCopied] = useState(false)
  const e = v.eval
  const uri = useMemo(() => {
    try {
      return invoiceUri(v)
    } catch {
      return undefined
    }
  }, [v])
  const copy = () => {
    if (!uri) return
    navigator.clipboard.writeText(uri)
    setCopied(true)
    setTimeout(() => setCopied(false), 1200)
  }
  const stateClass = e.state === 'paid' ? '' : e.state === 'expired' ? 'muted' : 'warn'
  return (
    <div className="rec-item" data-testid={`inv-${v.id}`}>
      <div className="row center">
        <strong>{v.label}</strong>
        <span className={`due-kind ${stateClass}`} data-testid="inv-state">{v.manual ? 'paid' : e.state}</span>
        <span>{v.amount} {v.symbol}</span>
        <span className="muted small">to #{to?.id ?? '?'} <Addr address={v.address} />{to && !to.canSign ? ' (watch-only)' : ''}</span>
        <span className="spacer" />
        <button className="small-btn" onClick={onToggle} aria-expanded={expanded}>{expanded ? 'hide' : 'details'}</button>
      </div>
      <div className="row small">
        <span className="muted">{describeEval(e, v)}{v.manual ? ' (marked by hand)' : ''}</span>
        {v.memo && <span className="muted">reference: {v.memo}</span>}
        <span className="muted">created {fmtTime(v.createdAt)}</span>
        <span className="muted">{v.expiresAt ? `expires ${fmtTime(v.expiresAt)}` : 'no expiry'}</span>
      </div>
      {expanded && (
        <div className="inv-detail">
          {uri && (
            <div className="row">
              <div className="qr-wrap"><AddressQr address={uri} size={160} /></div>
              <div className="inv-uri">
                <div className="muted small">payment request</div>
                <div className="mono mono-wrap small" data-testid="inv-uri">{uri}</div>
                <Actions align="start">
                  <button className="small-btn" onClick={copy}>{copied ? 'copied' : 'copy link'}</button>
                </Actions>
              </div>
            </div>
          )}
          {e.matched.length > 0 && (
            <Section title="matched payments">
              {e.matched.map((p) => (
                <div key={p.txid} className="row small center">
                  <span className="mono" title={p.txid}>{short(p.txid)}</span>
                  <span>{p.amount} {v.symbol}</span>
                  <span className="muted">{fmtTime(p.time)}</span>
                  {v.attached.includes(p.txid) && (
                    <button className="small-btn" onClick={() => run(window.api.invoiceAttach(v.id, p.txid, false))}>detach</button>
                  )}
                </div>
              ))}
            </Section>
          )}
          {e.candidates.length > 0 && (
            <Section title="possible payments">
              <div className="muted small">Not counted until you attach them: same amount twice, another amount, or no reference.</div>
              {e.candidates.map((c) => (
                <div key={c.payment.txid} className="row small center" data-testid="inv-candidate">
                  <span className="mono" title={c.payment.txid}>{short(c.payment.txid)}</span>
                  <span>{c.payment.amount} {v.symbol}</span>
                  <span className="muted">{fmtTime(c.payment.time)}</span>
                  <span className="muted">{c.reason === 'ambiguous' ? 'ambiguous: several fit' : c.reason === 'amount' ? 'other amount' : 'reference missing'}</span>
                  <button className="small-btn" onClick={() => run(window.api.invoiceAttach(v.id, c.payment.txid, true))}>attach</button>
                </div>
              ))}
            </Section>
          )}
          <Actions align="start">
            {v.manual ? (
              <button className="small-btn" onClick={() => run(window.api.invoiceMarkPaid(v.id, false))}>reopen</button>
            ) : (
              <button className="small-btn" disabled={e.state === 'paid'} title="Paid by other means: settles without a payment" onClick={() => run(window.api.invoiceMarkPaid(v.id, true))}>mark paid</button>
            )}
            {confirmDelete ? (
              <>
                <button className="small-btn" onClick={() => onConfirmDelete(false)}>keep</button>
                <button className="small-btn" onClick={() => run(window.api.invoiceDelete(v.id))}>delete for good</button>
              </>
            ) : (
              <button className="small-btn" onClick={() => onConfirmDelete(true)}>delete</button>
            )}
          </Actions>
        </div>
      )}
    </div>
  )
}

function InvoiceForm({
  keys, tokens, network, defaultAddress, onCancel, onSave
}: {
  keys: PublicKey[]
  tokens: TokenConfig[]
  network: NetworkId
  defaultAddress: string
  onCancel: () => void
  onSave: (input: Parameters<typeof window.api.invoiceSave>[0]) => Promise<string | void>
}) {
  const [label, setLabel] = useState('')
  const [address, setAddress] = useState(defaultAddress)
  const [tokenId, setTokenId] = useState('trx')
  const [amount, setAmount] = useState('')
  const [memo, setMemo] = useState('')
  const [minutes, setMinutes] = useState(1440)
  const [err, setErr] = useState<string>()
  const [busy, setBusy] = useState(false)
  const token = tokens.find((t) => t.id === tokenId)
  const input = { label, network, address, token: token?.address ?? 'trx', amount: amount.trim(), memo, expireMinutes: minutes }
  const problem = amount.trim() || label.trim() ? validateInvoice(input, token?.decimals ?? 6) : undefined
  const submit = async () => {
    setBusy(true)
    setErr((await onSave(input)) || undefined)
    setBusy(false)
  }
  return (
    <div className="form">
      <Section title="new invoice">
        <Field label="label">
          <input className="w-l" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="order 17" maxLength={60} />
        </Field>
        <Field label="receiving account">
          <select aria-label="receiving account" value={address} onChange={(e) => setAddress(e.target.value)}>
            {keys.map((k) => (
              <option key={k.id} value={k.address}>#{k.id} {short(k.address)}{k.label ? ` ${k.label}` : ''}{k.canSign ? '' : ' (watch-only)'}</option>
            ))}
          </select>
        </Field>
        <div className="row">
          <Field label="token">
            <select aria-label="token" value={tokenId} onChange={(e) => setTokenId(e.target.value)}>
              <option value="trx">TRX</option>
              {tokens.map((t) => (
                <option key={t.id} value={t.id}>{t.symbol} · {t.type} {t.type === 'trc10' ? `#${t.address}` : short(t.address)}</option>
              ))}
            </select>
          </Field>
          <Field label={`amount (${token?.symbol ?? 'TRX'})`}>
            <input className="w-m" aria-label="amount" value={amount} onChange={(e) => setAmount(e.target.value.trim())} placeholder="0.0" />
          </Field>
          <Field label="expires">
            <select aria-label="expires" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
              {EXPIRIES.map((x) => <option key={x.label} value={x.minutes}>{x.label}</option>)}
            </select>
          </Field>
        </div>
        <Field label={`reference (optional, max ${MAX_MEMO_BYTES} bytes, payer should put it in the memo)`}>
          <input className="w-l" aria-label="reference" value={memo} onChange={(e) => setMemo(e.target.value)} />
        </Field>
        <div className="muted small">
          Without a reference, a payment of exactly this amount to this account is matched. With one, payments carrying the same memo are
          matched in any amount. Anything unclear is shown for you to decide.
        </div>
        {(problem || err) && <Status kind="error">{err ?? problem}</Status>}
        <Actions align="start">
          <button className="ghost" onClick={onCancel}>cancel</button>
          <button className="primary" disabled={!!problem || !label.trim() || !amount.trim() || !address || busy} onClick={submit}>create invoice</button>
        </Actions>
      </Section>
    </div>
  )
}
