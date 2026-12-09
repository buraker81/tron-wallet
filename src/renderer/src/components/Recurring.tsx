import { useEffect, useMemo, useState } from 'react'
import type { NetworkId, PublicKey, TokenConfig } from '../../../shared/types'
import {
  SOON_DAYS,
  describeSchedule,
  lastPaid,
  localYmd,
  periodsOf,
  validateInput,
  type RecurringInput,
  type RecurringTemplate,
  type Schedule
} from '../../../shared/recurring'
import { AddressInput, Field, Status, EmptyState, short } from '../ui'
import { useRecipientGuard } from './RecipientGuard'

/**
 * Recurring payments (ADR 0031): templates plus a due list. "prepare" opens the normal send form (or the batch tab)
 * filled in; this tab never signs or sends anything itself.
 */
interface Props {
  from: PublicKey
  keys: PublicKey[]
  tokens: TokenConfig[]
  network: NetworkId
  /** open the send form for one template */
  onPrepare: (t: RecurringTemplate) => void
  /** open the batch tab for several templates of one payer */
  onPrepareBatch: (list: RecurringTemplate[]) => void
  /** templates changed: the due list in the header should reload */
  onChanged: () => void
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']

export function Recurring({ from, keys, tokens, network, onPrepare, onPrepareBatch, onChanged }: Props) {
  const [all, setAll] = useState<RecurringTemplate[]>()
  const [error, setError] = useState<string>()
  const [editing, setEditing] = useState<RecurringTemplate | 'new'>()
  const [confirmDelete, setConfirmDelete] = useState<string>()
  const [now, setNow] = useState(() => Date.now())

  const apply = (r: { templates: RecurringTemplate[] }) => {
    setAll(r.templates)
    setNow(Date.now())
    onChanged()
  }
  const run = (p: Promise<{ templates: RecurringTemplate[] }>) => p.then(apply).catch((e: Error) => setError(e.message))
  const load = () => {
    setError(undefined)
    window.api.recurringList().then((r) => { setAll(r.templates); setNow(Date.now()) }).catch((e: Error) => setError(e.message))
  }
  useEffect(load, [network]) // eslint-disable-line react-hooks/exhaustive-deps

  const list = useMemo(() => (all ?? []).filter((t) => t.network === network), [all, network])
  const view = list.map((t) => ({ t, p: periodsOf(t, now), paid: lastPaid(t) }))
  const symbolOf = (token: string) => (token === 'trx' ? 'TRX' : (tokens.find((x) => x.address === token)?.symbol ?? short(token)))
  const keyOf = (address: string) => keys.find((k) => k.address === address)

  // templates that are due now or overdue, grouped by payer, for "prepare batch"
  const dueNow = view.filter((v) => v.p.status === 'due' || v.p.status === 'overdue')
  const byPayer = new Map<string, RecurringTemplate[]>()
  for (const v of dueNow) {
    const k = keyOf(v.t.from)
    if (k?.canSign) byPayer.set(v.t.from, [...(byPayer.get(v.t.from) ?? []), v.t])
  }
  const batches = [...byPayer.entries()].filter(([, l]) => l.length > 1)

  if (editing) {
    return (
      <TemplateForm
        initial={editing === 'new' ? undefined : editing}
        defaultFrom={from.canSign ? from.address : keys.find((k) => k.canSign)?.address ?? ''}
        keys={keys}
        tokens={tokens}
        network={network}
        onCancel={() => setEditing(undefined)}
        onSave={async (input) => {
          setError(undefined)
          try {
            apply(await window.api.recurringSave(input))
            setEditing(undefined)
          } catch (e: any) {
            return e.message as string
          }
        }}
      />
    )
  }

  return (
    <div className="form recurring">
      <div className="row" style={{ alignItems: 'center' }}>
        <span className="panel-title">recurring payments</span>
        <span className="muted small">templates and a due list; nothing is signed or sent from here</span>
        <span className="spacer" />
        <button className="ghost" onClick={load}>refresh</button>
        <button className="primary" onClick={() => setEditing('new')}>new template</button>
      </div>
      {error && <Status kind="error">{error}</Status>}
      {all === undefined && !error && <Status kind="loading">loading templates…</Status>}
      {batches.map(([payer, l]) => (
        <div key={payer} className="row rec-batch" data-testid="rec-batch" style={{ alignItems: 'center' }}>
          <span>{l.length} payments are due from #{keyOf(payer)?.id}</span>
          <button className="small-btn" onClick={() => onPrepareBatch(l)}>prepare batch ({l.length})</button>
        </div>
      ))}
      {all !== undefined && list.length === 0 && (
        <EmptyState title="no recurring payments on this network" actions={[{ label: 'new template', onClick: () => setEditing('new'), primary: true }]}>
          Rent, salaries, subscriptions: save the payment once and this tab tells you when it is due. You still review and sign each payment yourself.
        </EmptyState>
      )}
      {view.map(({ t, p, paid }) => {
        const payer = keyOf(t.from)
        const open = p.open[0]
        const prepareOk = !!payer?.canSign
        return (
          <div key={t.id} className="rec-item" data-due={`recurring:${t.id}`} data-testid={`rec-${t.id}`}>
            <div className="row" style={{ alignItems: 'center' }}>
              <strong>{t.label}</strong>
              <span className={`due-kind ${p.status === 'overdue' ? 'warn' : p.status === 'none' ? 'muted' : ''}`} data-testid="rec-status">
                {p.status === 'none' ? 'ok' : p.status}
              </span>
              <span className="muted small">{describeSchedule(t.schedule)}</span>
              <span className="spacer" />
              <button className="small-btn" disabled={!open || !prepareOk} title={prepareOk ? 'Opens the send form filled in. Nothing is signed.' : 'The payer key is not available here'} onClick={() => onPrepare(t)}>
                prepare
              </button>
              <button className="small-btn" disabled={!open} onClick={() => open && run(window.api.recurringSettle(t.id, open.date, 'paid'))} title="Paid by other means: counts this period as paid">
                mark paid
              </button>
              <button className="small-btn" disabled={!open} onClick={() => open && run(window.api.recurringSettle(t.id, open.date, 'skipped'))} title="No payment for this period">
                skip this period
              </button>
              <button className="small-btn" onClick={() => setEditing(t)}>edit</button>
              {confirmDelete === t.id ? (
                <>
                  <button className="small-btn" onClick={() => { setConfirmDelete(undefined); run(window.api.recurringDelete(t.id)) }}>delete for good</button>
                  <button className="small-btn" onClick={() => setConfirmDelete(undefined)}>keep</button>
                </>
              ) : (
                <button className="small-btn" onClick={() => setConfirmDelete(t.id)}>delete</button>
              )}
            </div>
            <div className="row small" style={{ gap: 14, flexWrap: 'wrap' }}>
              <span>{t.amount} {symbolOf(t.token)} to <span className="mono">{short(t.to)}</span></span>
              <span className="muted">from #{payer?.id ?? '?'}{payer && !payer.canSign ? ' (watch-only)' : ''}{!payer ? ' (key not found)' : ''}</span>
              <span>next due {p.nextDue}{open ? ` (${open.state === 'soon' ? `in ${Math.max(1, daysBetween(localYmd(now), open.date))} d` : open.state})` : ''}</span>
              <span className="muted">last paid {paid ? `${paid.date}${paid.manual ? ' (marked by hand)' : paid.txid ? ` (${short(paid.txid)})` : ''}` : 'never'}</span>
              {pastOpen(p) > 1 && <span className="warn">{pastOpen(p)} periods open: prepare pays the oldest</span>}
              {p.missed.length > 0 && <span className="muted">{p.missed.length} earlier missed</span>}
              {t.memo && <span className="muted">memo: {t.memo}</span>}
            </div>
          </div>
        )
      })}
      <div className="muted small">
        Due = the day it falls on (local time); overdue after. Coming up shows {SOON_DAYS} days ahead. A period counts as paid when a tx sent from this app matches
        recipient, token and amount; otherwise use mark paid. Data: {all ? 'recurring.json next to contacts.json' : '…'}
      </div>
    </div>
  )
}

const pastOpen = (p: { open: { state: string }[] }) => p.open.filter((x) => x.state !== 'soon').length
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000)

function TemplateForm({
  initial,
  defaultFrom,
  keys,
  tokens,
  network,
  onCancel,
  onSave
}: {
  initial?: RecurringTemplate
  defaultFrom: string
  keys: PublicKey[]
  tokens: TokenConfig[]
  network: NetworkId
  onCancel: () => void
  onSave: (input: RecurringInput) => Promise<string | undefined>
}) {
  const today = localYmd(Date.now())
  const [label, setLabel] = useState(initial?.label ?? '')
  const [payer, setPayer] = useState(initial?.from ?? defaultFrom)
  const [to, setTo] = useState(initial?.to ?? '')
  const [tokenId, setTokenId] = useState(initial ? (initial.token === 'trx' ? 'trx' : tokens.find((t) => t.address === initial.token)?.id ?? 'trx') : 'trx')
  const [amount, setAmount] = useState(initial?.amount ?? '')
  const [memo, setMemo] = useState(initial?.memo ?? '')
  const [kind, setKind] = useState<Schedule['type']>(initial?.schedule.type ?? 'monthly')
  const [weekday, setWeekday] = useState(initial?.schedule.type === 'weekly' ? initial.schedule.weekday : 1)
  const [day, setDay] = useState(String(initial?.schedule.type === 'monthly' ? initial.schedule.day : 1))
  const [every, setEvery] = useState(String(initial?.schedule.type === 'every' ? initial.schedule.days : 14))
  const [start, setStart] = useState(initial?.startDate ?? today)
  const [err, setErr] = useState<string>()
  const [saving, setSaving] = useState(false)

  const token = tokens.find((t) => t.id === tokenId)
  const guard = useRecipientGuard(payer, to, tokenId === 'trx' ? 'trx' : 'token', tokenId === 'trx' ? undefined : tokenId)
  const payers = keys.filter((k) => k.canSign)

  const schedule: Schedule =
    kind === 'weekly' ? { type: 'weekly', weekday } : kind === 'monthly' ? { type: 'monthly', day: Number(day) } : { type: 'every', days: Number(every), anchor: start }
  const input: RecurringInput = {
    id: initial?.id, label, network, from: payer, to, token: tokenId === 'trx' ? 'trx' : (token?.address ?? ''), amount: amount.trim(), memo, schedule, startDate: start
  }
  const problem = validateInput(input)
  const valid = !problem && guard.ok

  return (
    <div className="form">
      <div className="panel-title">{initial ? 'edit template' : 'new template'}</div>
      <Field label="Label">
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="rent" maxLength={60} />
      </Field>
      <Field label="From (signing key)">
        <select aria-label="payer" value={payer} onChange={(e) => setPayer(e.target.value)}>
          {payers.length === 0 && <option value="">no key that can sign</option>}
          {payers.map((k) => (
            <option key={k.id} value={k.address}>#{k.id} {short(k.address)}{k.label ? ` ${k.label}` : ''}</option>
          ))}
        </select>
      </Field>
      <div className="muted small">Watch-only accounts can't pay: they are not listed.</div>
      <Field label="To">
        <AddressInput value={to} onChange={setTo} keys={keys} exclude={payer} />
      </Field>
      {guard.node}
      <div className="row">
        <Field label="Token">
          <select aria-label="token" value={tokenId} onChange={(e) => setTokenId(e.target.value)}>
            <option value="trx">TRX</option>
            {tokens.map((t) => (
              <option key={t.id} value={t.id}>{t.symbol} · {t.type} {t.type === 'trc10' ? `#${t.address}` : short(t.address)}</option>
            ))}
          </select>
        </Field>
        <Field label={`Amount (${token?.symbol ?? 'TRX'})`}>
          <input aria-label="amount" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" />
        </Field>
      </div>
      <Field label="Memo (optional, on chain)">
        <input value={memo} onChange={(e) => setMemo(e.target.value)} />
      </Field>
      <div className="row">
        <Field label="Repeats">
          <select aria-label="schedule" value={kind} onChange={(e) => setKind(e.target.value as Schedule['type'])}>
            <option value="weekly">every week</option>
            <option value="monthly">monthly on day N</option>
            <option value="every">every N days</option>
          </select>
        </Field>
        {kind === 'weekly' && (
          <Field label="Weekday">
            <select aria-label="weekday" value={weekday} onChange={(e) => setWeekday(Number(e.target.value))}>
              {WEEKDAYS.map((w, i) => <option key={w} value={i}>{w}</option>)}
            </select>
          </Field>
        )}
        {kind === 'monthly' && (
          <Field label="Day of month (31 = month end)">
            <input aria-label="day of month" value={day} onChange={(e) => setDay(e.target.value)} inputMode="numeric" />
          </Field>
        )}
        {kind === 'every' && (
          <Field label="Every N days (counted from the start date)">
            <input aria-label="interval days" value={every} onChange={(e) => setEvery(e.target.value)} inputMode="numeric" />
          </Field>
        )}
        <Field label="Start date (local)">
          <input aria-label="start date" type="date" value={start} onChange={(e) => setStart(e.target.value)} />
        </Field>
      </div>
      <div className="muted small">Dates use your local time. Nothing before the start date is due.</div>
      {(problem && (label || to || amount)) && <div className="warn small">! {problem}</div>}
      {err && <Status kind="error">{err}</Status>}
      <div className="row">
        <button
          className="primary"
          disabled={!valid || saving}
          onClick={async () => {
            setSaving(true)
            setErr(await onSave(input))
            setSaving(false)
          }}
        >
          {saving ? 'Saving…' : 'save template'}
        </button>
        <button onClick={onCancel}>cancel</button>
      </div>
    </div>
  )
}
