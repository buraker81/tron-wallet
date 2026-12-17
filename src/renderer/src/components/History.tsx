import { ANOMALY_RULES, SEVERITY_ORDER, type AnomalyRule, type Severity } from '../../../shared/anomaly'
import { loadAnomalyParams } from '../anomalyParams'
import { usePublicLabels } from '../intelSettings'
import { Fragment, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { onOwnTx } from '../ownTx'
import { HISTORY_SYNC_DELAYS_MS } from '../../../shared/txWait'
import type {
  Balances,
  BalancePoint,
  ChainDays,
  HistoryFeedStatus,
  HistoryItem,
  HistoryKind,
  HistoryQuery,
  HistoryQueryResult,
  HistorySummary,
  NetworkId,
  PublicKey
} from '../../../shared/types'
import { Status, TxContext, fmt, fmtTimeShort, short } from '../ui'
import { Bars, LineChart } from './history/charts'
import { AccountingExport } from './AccountingExport'
import { Deposits } from './history/Deposits'
import { FEE_PARTS, typeLabel, typeOrder, type FeeSplit } from '../../../shared/txtypes'
import { buildLabels } from '../../../shared/labels'
import {
  EMPTY_FILTERS,
  OTHER_TOKENS,
  RANGES,
  dayKey,
  totals,
  type Filters,
  type RangeId,
  type Totals
} from '../../../shared/historyData'

const ARROW: Record<HistoryItem['direction'], string> = { in: '←', out: '→', self: '↺', other: '·' }
const when = fmtTimeShort

const PAGE_SIZE = 100
const EMPTY_TOTALS = totals([])

/**
 * History from the local SQLite cache. The main process keeps the processed history and answers queries
 * (range + filters + one page + totals / chart data), so the renderer only ever holds one page.
 * After showing the cache it syncs in the background (new txs + older ones) and re-queries as rows arrive.
 * While the tab is open it keeps going: older rows run after run until the account is complete, then new ones every
 * FOLLOW_MS. "stop" ends that until "sync" / "load older" is pressed.
 */
/** pause between runs while older rows are left (longer than the engine's 5 s reuse of a finished sync) */
const CONTINUE_MS = 6_000
/** pause between runs once the account is complete, or after a failed run */
const FOLLOW_MS = 30_000

/** nothing older to read: the first tx was reached, or the row cap's floor (ADR 0054) */
const settled = (x: HistoryFeedStatus): boolean => x.complete || (x.floor !== undefined && x.oldest !== undefined && x.oldest <= x.floor)

function useHistory(
  address: string,
  network: NetworkId,
  query: { days: number; filters: Filters; page: number; tokens: HistoryQuery['tokens'] }
) {
  const [res, setRes] = useState<HistoryQueryResult>()
  /** ADR 0053: totals read from the stored day summaries while the index of a big account loads (no filters) */
  const [pre, setPre] = useState<HistorySummary>()
  const [syncing, setSyncing] = useState(false)
  const [added, setAdded] = useState({ new: 0, older: 0 })
  /** "load all receipts" running, and receipts read so far */
  const [receipts, setReceipts] = useState({ running: false, done: 0 })
  const [error, setError] = useState<string>()
  /** keep syncing while the tab is open; "stop" turns it off */
  const [auto, setAuto] = useState(true)
  const current = useRef(`${network}:${address}`)
  current.current = `${network}:${address}`
  const queryRef = useRef(query)
  queryRef.current = query

  const load = async () => {
    const key = `${network}:${address}`
    const q = queryRef.current
    try {
      const r = await window.api.historyQuery(address, { ...q, pageSize: PAGE_SIZE, anomaly: loadAnomalyParams() })
      if (current.current === key) setRes(r)
    } catch (e: any) {
      if (current.current === key) setError(e.message)
    }
  }

  const sync = async (opts?: { allReceipts?: boolean }) => {
    const key = `${network}:${address}`
    setSyncing(true)
    setError(undefined)
    setAdded({ new: 0, older: 0 })
    if (opts?.allReceipts) setReceipts({ running: true, done: 0 })
    try {
      await window.api.historySync(address, opts)
    } catch (e: any) {
      if (current.current === key) setError(e.message)
    } finally {
      if (current.current === key) {
        setSyncing(false)
        if (opts?.allReceipts) setReceipts((r) => ({ ...r, running: false }))
        await load()
      }
    }
  }

  // new account / network: show the cache, then sync. The stored day summaries fill the totals first (the query
  // waits for the account's index, seconds on a big account)
  useEffect(() => {
    setRes(undefined)
    setPre(undefined)
    const key = `${network}:${address}`
    const q = queryRef.current
    const f = q.filters
    if (!f.kinds.length && !f.token && f.direction === 'all' && f.result === 'all' && !f.search.trim()) {
      window.api
        .historySummary(address, q.days)
        .then((p) => current.current === key && setPre(p))
        .catch(() => undefined)
    }
    setAuto(true)
    load().then(() => sync())
  }, [address, network])

  // range / filters / page changed: re-query (search is debounced by the caller)
  const qKey = JSON.stringify(query)
  const first = useRef(true)
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    load()
  }, [qKey])

  // progress events: count rows and re-query at most every ~5 s while syncing (each re-query re-merges the history)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = window.api.onHistoryProgress((p) => {
      if (p.address !== address || p.network !== network) return
      if (p.feed === 'receipts') setReceipts((r) => (r.running ? { ...r, done: Math.max(r.done, p.added) } : r))
      else setAdded((a) => ({ ...a, [p.phase]: Math.max(a[p.phase], p.added) }))
      timer ??= setTimeout(() => {
        timer = undefined
        load()
      }, 5000)
    })
    return () => {
      off()
      if (timer) clearTimeout(timer)
    }
  }, [address, network])

  // ADR 0047: the history engine process died and restarts: say so, and re-query once it is back
  const [reloading, setReloading] = useState(false)
  const reloadingRef = useRef(false)
  const loadRef = useRef(load)
  loadRef.current = load
  useEffect(
    () =>
      window.api.onHistoryEngine((e) => {
        if (e.state === 'ready') {
          if (!reloadingRef.current) return
          reloadingRef.current = false
          setReloading(false)
          setError(undefined)
          void loadRef.current()
        } else if (e.state === 'restarting' || e.state === 'failed') {
          reloadingRef.current = true
          setReloading(true)
        }
      }),
    []
  )

  // live mode saw a tx of this address in a new block: the feed has it within seconds (latest block). Several txs in
  // a row share one sync.
  const syncRef = useRef(sync)
  syncRef.current = sync
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = window.api.onLiveActivity((hits) => {
      if (!hits.some((x) => x.address === address && x.network === network)) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => void syncRef.current(), HISTORY_SYNC_DELAYS_MS[0])
    })
    return () => {
      off()
      if (timer) clearTimeout(timer)
    }
  }, [address, network])

  // a tx sent from this app is in a block: the feed (read at the latest block) has it within seconds. Sync then and
  // once more later; several txs in a row share the syncs. No live mode needed.
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = []
    const off = onOwnTx((t) => {
      if (t.network !== network || (t.addresses.length && !t.addresses.includes(address))) return
      timers.splice(0).forEach(clearTimeout)
      for (const ms of HISTORY_SYNC_DELAYS_MS) timers.push(setTimeout(() => void syncRef.current(), ms))
    })
    return () => {
      off()
      timers.forEach(clearTimeout)
    }
  }, [address, network])

  // keep going: the next run starts a moment after the last one ended
  useEffect(() => {
    if (syncing || !auto || !res) return
    const more = !res.status.every(settled)
    const t = setTimeout(() => void syncRef.current(), more && !error ? CONTINUE_MS : FOLLOW_MS)
    return () => clearTimeout(t)
  }, [syncing, auto, res, error, address, network])

  return {
    res,
    auto,
    pre: res ? undefined : pre,
    syncing,
    added,
    receipts,
    error,
    reloading,
    sync: () => {
      setAuto(true)
      return sync()
    },
    pause: () => setAuto(false),
    loadAllReceipts: () => sync({ allReceipts: true }),
    stop: () => {
      setAuto(false)
      return window.api.historyStop(address)
    },
    clear: async () => {
      await window.api.historyClear(address)
      setRes(undefined)
      await load()
      await sync()
    }
  }
}

export function History({ from, keys, network, balances, onLookup, request }: {
  from: PublicKey
  keys: PublicKey[]
  network: NetworkId
  balances?: Balances
  /** open the tx in the lookup tab */
  onLookup?: (txid: string) => void
  /** W47: a counterparty to filter by (search text + range); `nonce` makes a repeated request count */
  request?: { search: string; range: RangeId; nonce: number }
}) {
  const [range, setRange] = useState<RangeId>('90d')
  /** 'trx' or a listed token's contract / TRC10 id */
  const [seriesSel, setSeries] = useState('trx')
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [explorer, setExplorer] = useState('')
  const [accounting, setAccounting] = useState(false)
  /** fee chart: fees burned by the senders of incoming txs instead of this address's */
  const [senderFees, setSenderFees] = useState(false)
  const [trxDaily, setTrxDaily] = useState<{ points: BalancePoint[]; source: string; error?: string }>()
  const days = RANGES.find((r) => r.id === range)!.days

  // W47: opened from the counterparties table: search the address, same range, no other filters
  const requested = useRef(0)
  useEffect(() => {
    if (!request || request.nonce === requested.current) return
    requested.current = request.nonce
    setRange(request.range)
    setSearch(request.search)
    setFilters({ ...EMPTY_FILTERS, search: request.search })
  }, [request?.nonce])

  // typing in search waits a moment before querying
  useEffect(() => {
    const t = setTimeout(() => setFilters((f) => (f.search === search ? f : { ...f, search })), 250)
    return () => clearTimeout(t)
  }, [search])
  // a new range / filter starts at the first page
  useEffect(() => setPage(0), [filters, range, from.address])

  // listed tokens of the network with today's balance: each gets a balance series rebuilt from its transfers
  const tokenList = balances?.tokens ?? []
  const tokenBalances = useMemo(
    () => tokenList.map((x) => ({ contract: x.address, balance: x.balance })),
    [JSON.stringify(tokenList)]
  )
  const symbolOf = (contract: string) => tokenList.find((x) => x.address === contract)?.symbol.toLowerCase()
  const h = useHistory(from.address, network, { days, filters, page, tokens: tokenBalances })
  const res = h.res
  const allStatus = res?.status.find((x) => x.feed === 'all')
  const t: Totals = res?.totals ?? h.pre?.totals ?? EMPTY_TOTALS
  const buckets = res?.buckets ?? h.pre?.buckets ?? []
  const weekly = res?.weekly ?? h.pre?.weekly ?? days > 120
  const counts = useMemo(() => new Map(res?.counts ?? h.pre?.counts ?? []), [res, h.pre])
  const rangeTotal = res?.rangeTotal ?? h.pre?.rangeTotal ?? 0
  const total = res?.total ?? 0
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  useEffect(() => {
    window.api.explorerUrl('').then(setExplorer)
  }, [network])

  // ADR 0054: range days older than anything cached (no rows, no saved day sum) come from Tronscan's daily totals
  const firstDay = res?.firstDay
  const olderMissing = !!res && firstDay !== undefined && !res.status.every((x) => x.complete) && Date.now() - days * 86_400_000 < firstDay
  const [chain, setChain] = useState<ChainDays | { error: string }>()
  useEffect(() => {
    if (!olderMissing) return setChain(undefined)
    let alive = true
    window.api
      .chainDays(from.address, days)
      .then((c) => alive && setChain(c))
      .catch((e) => alive && setChain({ error: e.message }))
    return () => {
      alive = false
    }
  }, [from.address, network, days, olderMissing])

  // daily TRX balance from Tronscan for the selected range
  useEffect(() => {
    let alive = true
    setTrxDaily(undefined)
    window.api
      .balanceHistory(from.address, days)
      .then((b) => alive && setTrxDaily(b))
      .catch((e) => alive && setTrxDaily({ points: [], source: '', error: e.message }))
    return () => {
      alive = false
    }
  }, [from.address, network, days])

  const { contacts = [], addContact } = useContext(TxContext)
  const labels = useMemo(
    () => new Map(Object.entries(buildLabels({ keys, contacts })).map(([a, l]) => [a, l.text])),
    [keys, contacts]
  )

  // W18: Tronscan labels of the counterparties on this page (public labels on, mainnet): 30 distinct addresses per
  // load, asked in chunks of 10 so the first labels appear quickly (main paces the requests, 1 per second)
  const publicLabels = usePublicLabels()
  const [tags, setTags] = useState<Record<string, { level: 'scam' | 'caution' | 'label'; label: string }>>({})
  const pageKey = (res?.rows ?? []).map((r) => r.txid).join(',')
  useEffect(() => {
    if (!publicLabels || network !== 'mainnet' || !res) return
    const todo = [...new Set(res.rows.flatMap((r) => (r.counterparty && !labels.has(r.counterparty) && !(r.counterparty in tags) ? [r.counterparty] : [])))].slice(0, 30)
    if (!todo.length) return
    let alive = true
    ;(async () => {
      for (let i = 0; i < todo.length && alive; i += 10) {
        const chunk = todo.slice(i, i + 10)
        const got = await window.api.historyLabels(chunk).catch(() => ({}))
        // mark looked-up addresses even without a tag, so they are not asked again on this page
        if (alive) setTags((t) => ({ ...Object.fromEntries(chunk.map((a) => [a, undefined as any])), ...t, ...got }))
      }
    })()
    return () => {
      alive = false
    }
  }, [pageKey, publicLabels, network])

  // balance series: TRX from Tronscan (cached per day); tokens rebuilt in the main process from cached transfers
  const series = seriesSel === 'trx' || tokenList.some((x) => x.address === seriesSel) ? seriesSel : 'trx'
  const tok = series === 'trx' ? undefined : tokenList.find((x) => x.address === series)
  const tokSeries = res?.tokens?.find((x) => x.contract === series)
  const unit = tok ? tok.symbol.toLowerCase() : 'trx'
  const points = tok
    ? (tokSeries?.points ?? [])
    : (trxDaily?.points.map((p) => ({ day: p.day, value: p.trx })) ?? [])
  const tokenFilter = filters.token ?? ''
  const tokenFlows = tokenFilter ? t.tokens : []
  const first = points[0]?.value ?? 0
  const last = points[points.length - 1]?.value ?? 0
  const change = last - first

  const filtersOn = filters.kinds.length > 0 || !!filters.token || filters.direction !== 'all' || filters.result !== 'all' || !!filters.search.trim()

  const toggleKind = (k: HistoryKind) =>
    setFilters((f) => ({ ...f, kinds: f.kinds.includes(k) ? f.kinds.filter((x) => x !== k) : [...f.kinds, k] }))

  return (
    <div className="form history">
      {/* status + range */}
      <div className="row center">
        <div className="seg" role="group" aria-label="range">
          {RANGES.map((r) => (
            <button key={r.id} className={r.id === range ? 'on' : ''} aria-pressed={r.id === range} onClick={() => setRange(r.id)}>
              {r.label}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <span className="muted small">
          {fmt(res?.cachedTotal ?? 0, 0)} txs cached
          {allStatus?.floor !== undefined
            ? ` · rows from ${dayKey(allStatus.floor)}, older days as saved totals`
            : allStatus?.complete
            ? ' · complete'
            : allStatus?.oldest !== undefined && ` · back to ${dayKey(allStatus.oldest)}`}
          {h.syncing
            ? ` · syncing${h.added.new ? ` +${fmt(h.added.new, 0)} new` : ''}${h.added.older ? ` +${fmt(h.added.older, 0)} older` : ''}…`
            : allStatus?.syncedAt && ` · synced ${new Date(allStatus.syncedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`}
          {!h.syncing && h.auto && res && (res.status.every(settled) ? ' · following' : ' · continuing')}
          {res?.source && ` · ${res.source.host}`}
          {res?.source?.fallback && ' (active node has no history API)'}
        </span>
        {h.syncing ? (
          <button className="ghost" onClick={h.stop}>
            stop
          </button>
        ) : (
          <>
            {h.auto && (
              <button className="ghost" onClick={h.pause} title="Stop syncing in the background while this tab is open">
                pause
              </button>
            )}
            {res && !res.status.every(settled) && (
              <button className="ghost" onClick={h.sync} title="Continue loading older transactions">
                load older
              </button>
            )}
            <button className="ghost" onClick={h.sync} title="Fetch new transactions">
              sync
            </button>
            <button
              className="ghost"
              title="Download the rows of this range + filters as CSV"
              onClick={async () => {
                const csv = await window.api.historyExport(from.address, { days, filters, anomaly: loadAnomalyParams() })
                const a = document.createElement('a')
                a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
                a.download = `history-${network}-${from.address}-${range}.csv`
                a.click()
                setTimeout(() => URL.revokeObjectURL(a.href), 5000)
              }}
            >
              export csv
            </button>
            <button
              className={accounting ? 'ghost on' : 'ghost'}
              title="USD values at the daily close, fees and FIFO cost basis per year (mainnet)"
              onClick={() => setAccounting((v) => !v)}
            >
              accounting export
            </button>
            <button
              className="ghost"
              onClick={h.clear}
              title={`Delete this address's cached history (${res?.path ?? 'cache.sqlite'}) and download it again`}
            >
              clear cache
            </button>
          </>
        )}
      </div>
      {accounting && <AccountingExport address={from.address} network={network} />}
      {h.reloading && (
        <div className="warn small" role="status">
          history engine restarted, reloading...
        </div>
      )}
      {h.error && !h.reloading && <div className="error small">sync stopped: {h.error} (cached data is still shown)</div>}

      {/* balance chart */}
      <section className="panel">
        <div className="panel-head">
          <span className="panel-title">balance</span>
          <div className="seg small-seg" role="group" aria-label="balance series">
            <button className={series === 'trx' ? 'on' : ''} aria-pressed={series === 'trx'} onClick={() => setSeries('trx')}>
              trx
            </button>
            {tokenList.map((x) => (
              <button
                key={x.id}
                className={x.address === series ? 'on' : ''} aria-pressed={x.address === series}
                onClick={() => setSeries(x.address)}
                title={`${x.symbol} ${x.type} ${x.address}`}
              >
                {x.symbol.toLowerCase()}
              </button>
            ))}
          </div>
          <span className="spacer" />
          {points.length > 1 && (
            <span>
              <span className="muted">
                {fmt(first, 2)} → {fmt(last, 2)} {unit}
              </span>{' '}
              <b className={change > 0 ? 'ok' : change < 0 ? 'error' : ''}>
                {change >= 0 ? '+' : '−'}
                {fmt(Math.abs(change), 4)} {unit}
                {first > 0 && ` (${change >= 0 ? '+' : '−'}${fmt(Math.abs((change / first) * 100), 1)}%)`}
              </b>
            </span>
          )}
        </div>
        {series === 'trx' && !trxDaily && <div className="chart-empty muted">loading daily balance from Tronscan…</div>}
        {series === 'trx' && trxDaily?.error && <div className="chart-empty error">{trxDaily.error}</div>}
        {tok && !res && <div className="chart-empty muted">reading cache…</div>}
        {tok && res && tok.balance == null && (
          <div className="chart-empty muted">{unit} balance could not be read, no chart</div>
        )}
        {points.length > 0 && <LineChart points={points} unit={unit} label={`${unit} balance per day`} />}
        <div className="muted small">
          {!tok
            ? `daily balance (end of day, UTC) from ${trxDaily?.source || 'Tronscan'}`
            : tokSeries?.cutFrom
              ? `${unit} balance shown from ${tokSeries.cutFrom}: older ${unit} transfers are not cached yet${h.syncing ? ' (syncing…)' : ' — use "load older"'}`
              : `rebuilt from ${fmt(tokSeries?.count ?? 0, 0)} cached ${unit} transfers back from today's balance`}
        </div>
      </section>

      {/* totals */}
      <FeesPanel t={t} />
      {olderMissing && firstDay !== undefined && <OlderDays chain={chain} before={firstDay} />}
      <Deposits
        inc={t.incoming}
        labels={labels}
        symbolOf={symbolOf}
        receipts={{ ...h.receipts, loadAll: () => void h.loadAllReceipts() }}
        onSender={(a) => {
          setSearch(a)
          setFilters((f) => ({ ...f, search: a, direction: 'in' }))
        }}
        onShowDeposits={() => setFilters((f) => ({ ...f, direction: 'in' }))}
        onLookup={onLookup}
      />
      <section className="totals">
        <div className="panel">
          <div className="panel-title">resources used</div>
          <div className="big">{fmt(t.energy, 0)} energy</div>
          <dl className="kv single compact">
            <Kv k="bandwidth" v={`${fmt(t.bandwidth, 0)} B`} />
            <Kv k="failed txs" v={fmt(t.failed, 0)} />
          </dl>
        </div>
        <div className="panel">
          <div className="panel-title">flows</div>
          <dl className="kv single compact">
            <Kv k="trx in" v={`+${fmt(t.trxIn, 4)}`} />
            <Kv k="trx out" v={`−${fmt(t.trxOut, 4)}`} />
            <Kv k="trx net" v={signed(t.trxIn - t.trxOut)} />
            <Kv k="usdt in" v={`+${fmt(t.usdtIn, 4)}`} />
            <Kv k="usdt out" v={`−${fmt(t.usdtOut, 4)}`} />
            <Kv k="usdt net" v={signed(t.usdtIn - t.usdtOut)} />
            {tokenFlows.map((f) => {
              // unlisted tokens often reuse a real symbol (fake usdt): tag them with the start of the contract
              const u = symbolOf(f.contract) ?? `${f.unit || 'token'} ${f.contract.slice(0, 6)}…`
              const hint = `${f.unit} ${f.contract}`
              return (
                <Fragment key={f.contract}>
                  <Kv k={`${u} in`} v={`+${fmt(f.in, 4)}`} hint={hint} />
                  <Kv k={`${u} out`} v={`−${fmt(f.out, 4)}`} hint={hint} />
                  <Kv k={`${u} net`} v={signed(f.in - f.out)} hint={hint} />
                </Fragment>
              )
            })}
            {tokenFilter && tokenFlows.length === 0 && <Kv k="token flows" v="none in range" />}
          </dl>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <span className="panel-title">fees burned per {weekly ? 'week' : 'day'}</span>
          <span className="spacer" />
          <div className="seg" role="group" aria-label="fees of">
            <button className={!senderFees ? 'on' : ''} aria-pressed={!senderFees} onClick={() => setSenderFees(false)}>
              paid by this address
            </button>
            <button className={senderFees ? 'on' : ''} aria-pressed={senderFees} onClick={() => setSenderFees(true)}>
              burned by senders
            </button>
          </div>
          <span className="muted small">
            {senderFees ? 'incoming txs, fees their senders burned' : 'txs sent by this address'}
            {filtersOn ? ', filtered' : ''}
          </span>
        </div>
        <Bars
          buckets={buckets.map((b) => ({ key: b.key, start: b.start, value: senderFees ? b.inFee : b.fee }))}
          label="fees burned per period"
          tip={(i) => {
            const b = buckets[i]
            return (
              <>
                <div className="muted">
                  {weekly ? 'week of ' : ''}
                  {b.start}
                </div>
                {senderFees ? (
                  <>
                    <b>{fmt(b.inFee, 4)} trx</b>
                    <div className="muted">{b.inTxs} deposits, burned by their senders</div>
                  </>
                ) : (
                  <>
                    <b>{fmt(b.fee, 4)} trx</b>
                    {feeLines(b.fees).map(([label, v]) => (
                      <div key={label} className="muted">
                        {label} {fmt(v, 4)}
                      </div>
                    ))}
                    <div className="muted">{b.txs} txs</div>
                  </>
                )}
              </>
            )
          }}
        />
      </section>

      {/* filters */}
      <div className="filters">
        <div className="chips">
          <button
            className={`chip ${filters.kinds.length === 0 ? 'on' : ''}`}
            onClick={() => setFilters((f) => ({ ...f, kinds: [] }))}
          >
            all <span className="count">{rangeTotal}</span>
          </button>
          {[...counts.keys()]
            .sort((a, b) => typeOrder(a) - typeOrder(b) || a.localeCompare(b))
            .map((k) => (
            <button key={k} className={`chip ${filters.kinds.includes(k) ? 'on' : ''}`} onClick={() => toggleKind(k)}>
              {typeLabel(k)} <span className="count">{counts.get(k)}</span>
            </button>
          ))}
        </div>
        <div className="row center">
          <div className="seg" role="group" aria-label="direction">
            {(['all', 'in', 'out'] as const).map((d) => (
              <button key={d} className={filters.direction === d ? 'on' : ''} aria-pressed={filters.direction === d} onClick={() => setFilters((f) => ({ ...f, direction: d }))}>
                {d}
              </button>
            ))}
          </div>
          <div className="seg" role="group" aria-label="result">
            {(['all', 'success', 'failed'] as const).map((r) => (
              <button key={r} className={filters.result === r ? 'on' : ''} aria-pressed={filters.result === r} onClick={() => setFilters((f) => ({ ...f, result: r }))}>
                {r}
              </button>
            ))}
          </div>
          <select
            aria-label="filter by token"
            value={tokenFilter}
            onChange={(e) => setFilters((f) => ({ ...f, token: e.target.value }))}
            title="Only transfers of one token"
          >
            <option value="">all tokens</option>
            {tokenList.map((x) => (
              <option key={x.id} value={x.address}>
                {x.symbol.toLowerCase()} ({x.type})
              </option>
            ))}
            <option value={OTHER_TOKENS}>other tokens (not listed)</option>
          </select>
          <input
            aria-label="search history"
            className="search"
            placeholder="search txid, address, note, #id…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {(filters.kinds.length > 0 || filters.direction !== 'all' || filters.result !== 'all' || tokenFilter || search) && (
            <button
              className="link"
              onClick={() => {
                setSearch('')
                setFilters(EMPTY_FILTERS)
              }}
            >
              clear filters
            </button>
          )}
          <span className="spacer" />
          <span className="muted small">
            {fmt(total, 0)} of {fmt(rangeTotal, 0)} txs
          </span>
        </div>
      </div>

      {/* table */}
      {res && !h.syncing && total === 0 && <Status kind="empty">
          {filters.kinds.length > 0 || filters.direction !== 'all' || filters.result !== 'all' || tokenFilter || search
            ? 'no transactions match. clear the filters or widen the range.'
            : 'no transactions in this range for this address. try a wider range, or send some trx from the send tab.'}
        </Status>}
      {res && res.rows.length > 0 && (
        <div className="table-scroll">
          <table className="nodes hist">
            <thead>
              <tr>
                <th>time</th>
                <th>type</th>
                <th><span className="sr-only">actions</span></th>
                <th>counterparty</th>
                <th>amount</th>
                <th>fee · energy · bw</th>
                <th>result</th>
                <th>tx</th>
              </tr>
            </thead>
            <tbody>
              {res.rows.map((x) => (
                <tr key={x.txid + x.type}>
                  <td className="nowrap muted">{when(x.time)}</td>
                  <td>
                    <span title={x.type}>{x.kind === 'trc20' ? x.type : typeLabel(x.kind)}</span>
                    {res.flags?.[x.txid] && <Flags list={res.flags[x.txid]} />}
                    {x.unit && x.kind === 'token' && !x.isUsdt && x.tokenContract && (
                      <span className="warn small" title={x.tokenContract}>
                        {' '}
                        (not the official usdt)
                      </span>
                    )}
                    {x.note && (
                      <div className="muted small note" title={x.note}>
                        “{x.note}”
                      </div>
                    )}
                  </td>
                  <td className={`dir ${x.direction}`}>{ARROW[x.direction]}</td>
                  <td className="nowrap" title={x.counterparty}>
                    {x.counterparty ? short(x.counterparty) : ''}{' '}
                    <span className="muted">{x.counterparty ? labels.get(x.counterparty) : ''}</span>
                    {publicLabels && network === 'mainnet' && x.counterparty && tags[x.counterparty] && (
                      <span
                        className={tags[x.counterparty].level === 'label' ? 'muted' : 'warn'}
                        title="Public label from tronscan (third-party data)"
                      >
                        {' '}
                        [{tags[x.counterparty].label}]
                      </span>
                    )}
                    {x.counterparty && addContact && !labels.has(x.counterparty) && (
                      <button className="link small" title="Save this address to contacts" onClick={() => addContact(x.counterparty!)}>
                        + contact
                      </button>
                    )}
                  </td>
                  <td className={`nowrap ${x.sign > 0 ? 'ok' : ''}`}>
                    {x.value !== undefined ? `${x.sign > 0 ? '+' : x.sign < 0 ? '−' : ''}${fmt(x.value, 6)} ${x.unit}` : (x.amount ?? '')}
                    {x.kind === 'delegate' || x.kind === 'undelegate' ? <span className="muted"> {x.amount?.split(' ').pop()}</span> : null}
                  </td>
                  <td
                    className="nowrap muted"
                    title={
                      x.paidByMe
                        ? feeLines(x.fees).map(([l, v]) => `${l} ${fmt(v, 6)} trx`).join(' · ') || 'no TRX burned'
                        : x.feeTrx
                          ? `paid by the sender: ${feeLines(x.fees).map(([l, v]) => `${l} ${fmt(v, 6)} trx`).join(' · ')}`
                          : x.kind === 'trc20' && !x.receipt
                            ? 'paid by the sender (receipt not loaded yet)'
                            : 'paid by the sender'
                    }
                  >
                    {x.paidByMe ? (x.feeTrx ? `${fmt(x.feeTrx, 4)} trx` : '0') : x.feeTrx ? <span className="sender-fee">{fmt(x.feeTrx, 4)} trx</span> : '—'} · {fmt(x.energy, 0)} · {fmt(x.bandwidth, 0)}
                  </td>
                  <td className={x.result === 'SUCCESS' ? 'ok' : 'error'}>{x.result.toLowerCase()}</td>
                  <td>
                    <a href={explorer + x.txid} target="_blank" rel="noreferrer" className="mono" title={x.txid}>
                      {short(x.txid)}
                    </a>
                    {onLookup && (
                      <button className="ghost" title="decode this transaction in the lookup tab" onClick={() => onLookup(x.txid)}>
                        decode
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {total > PAGE_SIZE && (
        <div className="pager">
          <button className="ghost" disabled={page === 0} onClick={() => setPage(0)}>
            first
          </button>
          <button className="ghost" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
            ← prev
          </button>
          <span className="muted">
            {fmt(page * PAGE_SIZE + 1, 0)}–{fmt(Math.min(total, (page + 1) * PAGE_SIZE), 0)} of {fmt(total, 0)} · page{' '}
            {page + 1}/{pages}
          </span>
          <button className="ghost" disabled={page >= pages - 1} onClick={() => setPage((p) => p + 1)}>
            next →
          </button>
          <button className="ghost" disabled={page >= pages - 1} onClick={() => setPage(pages - 1)}>
            last
          </button>
        </div>
      )}
    </div>
  )
}

const SEV_MARK: Record<Severity, string> = { high: '!!', medium: '!', low: '·' }

/** Anomaly marker on a history row; the tooltip lists the rules that matched. */
export function Flags({ list }: { list: { rule: AnomalyRule; severity: Severity; message: string }[] }) {
  const worst = [...list].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])[0]
  const label = (r: AnomalyRule) => ANOMALY_RULES.find((x) => x.rule === r)?.label ?? r
  return (
    <span className={`flag ${worst.severity}`} title={list.map((a) => `${label(a.rule)}: ${a.message}`).join('\n')}>
      {' '}
      {SEV_MARK[worst.severity]} {label(worst.rule)}
      {list.length > 1 ? ` +${list.length - 1}` : ''}
    </span>
  )
}

const signed = (n: number) => `${n >= 0 ? '+' : '−'}${fmt(Math.abs(n), 4)}`

function Kv({ k, v, hint }: { k: string; v: string; hint?: string }) {
  return (
    <div className="kv-row" title={hint}>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </div>
  )
}

/** Non-zero fee parts as [label, trx]. */
function feeLines(f: FeeSplit): [string, number][] {
  return FEE_PARTS.filter((p) => f[p.key] > 0).map((p) => [p.label, f[p.key]])
}

/** Fees burned by cause: resource shortage (bandwidth, energy) vs fixed fees (account creation, memo, …). */
/** ADR 0054: Tronscan's daily totals of the range days the cache has nothing of */
function OlderDays({ chain, before }: { chain?: ChainDays | { error: string }; before: number }) {
  const until = new Date(before).toISOString().slice(0, 10)
  if (!chain) return <Status kind="loading">loading older days before {until}…</Status>
  if ('error' in chain) return <div className="panel muted small">older days before {until}: {chain.error}</div>
  const list = chain.days.filter((d) => d.day < until)
  if (!list.length) return null
  const sum = (k: 'txs' | 'energy' | 'energyBurn' | 'bandwidth' | 'bandwidthBurn') => list.reduce((a, d) => a + d[k], 0)
  const energyTrx = (sum('energyBurn') * chain.energySun) / 1e6
  const bandwidthTrx = (sum('bandwidthBurn') * chain.bandwidthSun) / 1e6
  return (
    <div className="panel fees-panel" aria-label="older days">
      <div className="panel-head">
        <span className="panel-title">older days</span>
        <span className="big">≈ {fmt(energyTrx + bandwidthTrx, 4)} trx</span>
        <span className="spacer" />
        <span className="muted small">
          {list[0].day} – {list[list.length - 1].day} · {fmt(sum('txs'), 0)} txs · {chain.source}
        </span>
      </div>
      <div className="fee-row indent">
        <span className="fee-label">bandwidth</span>
        <span className="fee-value">≈ {fmt(bandwidthTrx, 4)} trx</span>
        <span className="fee-count muted">
          {fmt(sum('bandwidthBurn'), 0)} of {fmt(sum('bandwidth'), 0)} bytes burned
        </span>
      </div>
      <div className="fee-row indent">
        <span className="fee-label">energy</span>
        <span className="fee-value">≈ {fmt(energyTrx, 4)} trx</span>
        <span className="fee-count muted">
          {fmt(sum('energyBurn'), 0)} of {fmt(sum('energy'), 0)} energy burned
        </span>
      </div>
      <div className="muted small">
        days without cached txs, from Tronscan's daily totals of this address; burned resources valued at today's prices
        ({chain.energySun} sun / energy, {chain.bandwidthSun} sun / byte). Fixed fees and deposits of these days are not
        included.
      </div>
    </div>
  )
}

function FeesPanel({ t }: { t: Totals }) {
  const row = (key: keyof FeeSplit, indent = false) => {
    const part = FEE_PARTS.find((p) => p.key === key)!
    const v = t.fees[key]
    const share = t.fee > 0 ? v / t.fee : 0
    return (
      <div key={key} className={`fee-row ${v > 0 ? '' : 'zero'} ${indent ? 'indent' : ''}`} title={part.hint}>
        <span className="fee-label">{part.label}</span>
        <span className="fee-value">{fmt(v, 4)} trx</span>
        <span className="fee-count muted">
          {t.feeTxs[key] ? `${fmt(t.feeTxs[key], 0)} tx${t.feeTxs[key] === 1 ? '' : 's'}` : ''}
          {key === 'activation' && t.accountsCreated > 0 && ` · ${fmt(t.accountsCreated, 0)} accounts created`}
        </span>
        <span className="fee-share">
          <span className="share-bar">
            <span style={{ width: `${Math.max(v > 0 ? 2 : 0, share * 100)}%` }} />
          </span>
          <span className="muted">{v > 0 ? `${fmt(share * 100, 1)}%` : ''}</span>
        </span>
      </div>
    )
  }
  const fixed: (keyof FeeSplit)[] = ['activation', 'memo', 'multisig', 'permission', 'other']
  const shortage = t.fees.bandwidth + t.fees.energy
  return (
    <div className="panel fees-panel">
      <div className="panel-head">
        <span className="panel-title">fees burned</span>
        <span className="big">{fmt(t.fee, 4)} trx</span>
        <span className="spacer" />
        <span className="muted small">
          {fmt(t.paid, 0)} of {fmt(t.txs, 0)} txs sent by this address
        </span>
      </div>
      <div className="fee-group">
        <span className="fee-group-title">resource shortage</span>
        <span className="muted small">{fmt(shortage, 4)} trx · not enough staked / free resources</span>
      </div>
      {row('bandwidth', true)}
      {row('energy', true)}
      <div className="fee-group">
        <span className="fee-group-title">fixed fees</span>
        <span className="muted small">{fmt(t.fee - shortage, 4)} trx</span>
      </div>
      {fixed.filter((k) => k !== 'other' || t.fees.other > 0).map((k) => row(k, true))}
    </div>
  )
}
