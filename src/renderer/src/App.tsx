import { useCallback, useEffect, useRef, useState } from 'react'
import type { AccountPermissions, Balances, ContactState, LiveActivity, LiveStatus, NetworkCheck, NetworkId, NodeConfig, NodeState, PublicKey, TokenState, TxReceipt, TxResult, VaultStatus } from '../../shared/types'
import type { LedgerPrompt, PriceResult } from '../../shared/types'
import { DEFAULT_ALERT_SETTINGS, type LiveAlert, type LiveAlertSettings } from '../../shared/liveAlerts'
import { fmtUsd, sumValues, valueBalances } from '../../shared/portfolio'
import { Settings } from './components/Settings'
import { TxContext, fmt, short } from './ui'
import { SendToken, SendTrx } from './components/Send'
import { TokensModal } from './components/TokensModal'
import { Stake } from './components/Stake'
import { Vote } from './components/Vote'
import { Delegate } from './components/Delegate'
import { Permissions } from './components/Permissions'
import { BalancesPanel } from './components/BalancesPanel'
import { NETWORK_LABELS, NodesModal } from './components/NodesModal'
import { CreateVaultModal, UnlockModal, VaultBar, VaultModal } from './components/Vault'
import { AccountActions } from './components/AccountActions'
import { SignTx, type PendingEntry } from './components/SignTx'
import { History } from './components/History'
import { Contract } from './components/Contract'
import { Messages } from './components/Messages'
import { Insights } from './components/Insights'
import { Migrate } from './components/Migrate'
import { ContactsModal } from './components/ContactsModal'
import { ReceiveModal } from './components/Receive'
import { parsePayUri, type PayRequest } from '../../shared/payUri'
import type { PayCtx } from './components/PayRequest'
import { Palette, type RunnableCommand } from './components/Palette'
import { REVIEW_KEY, ReviewModal, reviewSetting, type TxReview } from './components/Review'
import { Batch } from './components/Batch'
import { syncPublicLabels, useShowPrices } from './intelSettings'
import { focusDue } from './dueFocus'
import type { Reminder } from '../../shared/reminders'
import { Approvals } from './components/Approvals'
import { Governance } from './components/Governance'

// tab groups (ADR 0014): the single source of truth for the tab bar, Cmd/Ctrl+1..9 and the palette
const GROUPS = [
  { id: 'send', tabs: ['send-trx', 'send-token', 'batch'] },
  { id: 'stake', tabs: ['stake', 'delegate', 'vote'] },
  { id: 'tools', tabs: ['contract', 'approvals', 'governance', 'sign-tx', 'messages'] },
  { id: 'records', tabs: ['history', 'insights'] },
  { id: 'security', tabs: ['permissions', 'migrate'] }
] as const
type Tab = (typeof GROUPS)[number]['tabs'][number]
const TABS: Tab[] = GROUPS.flatMap((g) => [...g.tabs])
const groupOf = (t: Tab): number => GROUPS.findIndex((g) => (g.tabs as readonly string[]).includes(t))

interface LogEntry {
  time: string
  network: NetworkId
  label: string
  result?: TxResult
  error?: string
  url?: string
  /** filled in once the tx is found in a block */
  receipt?: TxReceipt
  /** seen in a new block by live mode */
  live?: LiveActivity
  /** a live alert (W6) */
  alert?: LiveAlert
}

/** Runs a tx action with mainnet confirmation and logging. Resolves to the result, or undefined if cancelled/failed. */
/** Mainnet TronGrid with no saved key and no env key: heavily rate limited. */
const isKeylessPublicGrid = (n: NodeConfig, envKey?: boolean) =>
  n.network === 'mainnet' &&
  /(^|\.)trongrid\.io$/.test(new URL(n.fullHost.replace('{key}', 'k')).hostname) &&
  !n.apiKey &&
  !(n.builtin && envKey)

export type RunTx = (label: string, fn: () => Promise<TxResult>, review?: TxReview) => Promise<TxResult | undefined>

export default function App() {
  const [network, setNetwork] = useState<NetworkId>('shasta')
  const [keys, setKeys] = useState<PublicKey[]>([])
  const [keysError, setKeysError] = useState<string>()
  const keysRef = useRef<PublicKey[]>([])
  const [selectedId, setSelectedId] = useState<number>()
  const [balances, setBalances] = useState<Record<string, Balances>>({})
  const [loading, setLoading] = useState(false)
  const [tab, setTab] = useState<Tab>('send-trx')
  // last tab opened per group, so Cmd/Ctrl+N returns to where you were
  const lastInGroup = useRef<Record<number, Tab>>({})
  useEffect(() => { lastInGroup.current[groupOf(tab)] = tab }, [tab])
  const goGroup = (i: number) => setTab(lastInGroup.current[i] ?? GROUPS[i].tabs[0])
  /** W11 offline mode: undefined until main answered. While on, main refuses every network request (ADR 0011). */
  const [offline, setOfflineState] = useState<boolean>()
  const offlineRef = useRef<boolean>(true) // closed until known, so nothing is requested before the answer
  // keep the active tab visible when the tab bar scrolls (narrow windows)
  useEffect(() => {
    document.querySelector('.tabs button.on')?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [tab])
  const [log, setLog] = useState<LogEntry[]>([])
  const [pending, setPending] = useState<PendingEntry[]>([])
  const [inboxCount, setInboxCount] = useState(0) // W16: multisig inbox badge on the sign-tx tab
  const [signJson, setSignJson] = useState('')
  const [memoFee, setMemoFee] = useState(0)
  const [perms, setPerms] = useState<AccountPermissions>()
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<{ label: string; resolve: (ok: boolean) => void }>()
  const [reviewing, setReviewing] = useState<{ label: string; review: TxReview; resolve: (ok: boolean) => void }>()
  const [reviewOn, setReviewOn] = useState(reviewSetting)
  useEffect(() => {
    window.api.inboxList(false).then((l) => setInboxCount(l.filter((i) => i.state !== 'expired').length), () => {})
  }, [network, pending])
  useEffect(() => localStorage.setItem(REVIEW_KEY, reviewOn ? 'on' : 'off'), [reviewOn])
  const [copied, setCopied] = useState<string>()
  const [nodes, setNodes] = useState<NodeState>()
  /** genesis checks per node id (active node at startup / after switching, plus node tests) */
  const [checks, setChecks] = useState<Record<string, NetworkCheck>>({})
  const [nodesError, setNodesError] = useState<string>()
  const [showNodes, setShowNodes] = useState(false)
  const [tokenState, setTokenState] = useState<TokenState>()
  const [showTokens, setShowTokens] = useState(false)
  const [contactState, setContactState] = useState<ContactState>()
  /** contacts modal: closed (undefined) or open with an optional address to start a new contact with */
  const [contactsModal, setContactsModal] = useState<{ prefill?: string }>()
  const [showReceive, setShowReceive] = useState(false)
  // ---- W6: live alert settings (localStorage, mirrored to main) and portfolio prices ----
  const [alertSettings, setAlertSettings] = useState<LiveAlertSettings>(() => {
    try {
      return { ...DEFAULT_ALERT_SETTINGS, ...JSON.parse(localStorage.getItem('alerts') ?? '{}') }
    } catch {
      return DEFAULT_ALERT_SETTINGS
    }
  })
  const [showSettings, setShowSettings] = useState(false)
  const showPrices = useShowPrices()
  const [priceResult, setPriceResult] = useState<PriceResult>()
  const [showPalette, setShowPalette] = useState(false)
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('theme')
    if (saved === 'light' || saved === 'dark') return saved
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  })
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('theme', theme)
  }, [theme])
  // ---- live mode: follow new blocks, react to txs touching our addresses ----
  const [liveOn, setLiveOn] = useState(() => localStorage.getItem('live') === 'on')
  const [liveStatus, setLiveStatus] = useState<LiveStatus>()
  const [flash, setFlash] = useState<Set<string>>(new Set())
  useEffect(() => localStorage.setItem('live', liveOn ? 'on' : 'off'), [liveOn])
  const networkRef = useRef(network)
  networkRef.current = network

  const selected = keys.find((k) => k.id === selectedId)

  const loadKeys = useCallback(async () => {
    const res = await window.api.listKeys()
    setKeys(res.keys)
    keysRef.current = res.keys
    setKeysError(res.error)
    setSelectedId((cur) => (res.keys.some((k) => k.id === cur) ? cur : res.keys[0]?.id))
    return res.keys
  }, [])

  const [vault, setVault] = useState<VaultStatus>()
  const [vaultModal, setVaultModal] = useState<'create' | 'unlock' | 'manage'>()
  const balancesRef = useRef(balances)
  balancesRef.current = balances

  /** Reload the key list and fetch balances only for addresses we have not loaded yet. */
  const syncKeys = useCallback(async () => {
    const ks = await loadKeys()
    const missing = ks.filter((k) => !balancesRef.current[k.address])
    const entries = await Promise.all(
      missing.map((k) => window.api.balances(k.address).then((b) => [k.address, b] as const).catch(() => null))
    )
    setBalances((cur) => ({ ...cur, ...Object.fromEntries(entries.filter(Boolean) as [string, Balances][]) }))
  }, [loadKeys])

  useEffect(() => {
    window.api.vaultStatus().then(setVault)
    return window.api.onVaultChanged(() => {
      window.api.vaultStatus().then(setVault)
      syncKeys()
    })
  }, [syncKeys])

  const [ledgerPrompt, setLedgerPrompt] = useState<LedgerPrompt>()
  useEffect(() => window.api.onLedgerPrompt((p) => setLedgerPrompt(p.active ? p : undefined)), [])

  const [balanceErrors, setBalanceErrors] = useState<Record<string, string>>({})

  /** Load balances for all keys. Each result is shown as soon as it arrives; failures are kept per address. */
  const refresh = useCallback(async (list?: PublicKey[]) => {
    const ks = list ?? (await loadKeys())
    if (offlineRef.current) return
    setLoading(true)
    setBalanceErrors({})
    await Promise.all(
      ks.map((k) =>
        window.api
          .balances(k.address)
          .then((b) => setBalances((cur) => ({ ...cur, [k.address]: b })))
          .catch((e) => setBalanceErrors((cur) => ({ ...cur, [k.address]: e.message })))
      )
    )
    setLoading(false)
    window.api.remindersFor(ks.filter((k) => k.canSign).map((k) => k.address), true).then((r) => setReminders(r.filter((x) => x.network === networkRef.current)), () => {})
  }, [loadKeys])

  /** Refresh one address's balance (live hits) without touching the others. */
  const refreshOne = useCallback((address: string) => {
    window.api
      .balances(address)
      .then((b) => setBalances((cur) => ({ ...cur, [address]: b })))
      .catch(() => {})
  }, [])

  useEffect(syncPublicLabels, [])

  useEffect(() => {
    localStorage.setItem('alerts', JSON.stringify(alertSettings))
    window.api.alertsConfigure(alertSettings).catch(() => {})
  }, [alertSettings])

  useEffect(() => {
    const offAlert = window.api.onLiveAlert((alerts) => {
      const time = new Date().toLocaleTimeString('en-GB')
      const entries = alerts.filter((a) => a.network === networkRef.current).map((a) => ({ time, network: a.network, label: '', alert: a }))
      setLog((l) => [...entries, ...l].slice(0, 300))
    })
    const offOpen = window.api.onLiveAlertOpen(({ address }) => {
      const k = keysRef.current.find((x) => x.address === address)
      if (k) setSelectedId(k.id)
      setTab('history')
    })
    return () => {
      offAlert()
      offOpen()
    }
  }, [])

  // prices: mainnet only (testnets have no market value); main caches 5 min, so polling is cheap
  useEffect(() => {
    let alive = true
    const load = () =>
      window.api
        .prices()
        .then((r) => alive && setPriceResult(r))
        .catch((e) => alive && setPriceResult({ network, prices: {}, error: e.message }))
    setPriceResult(undefined)
    if (offline !== false || !showPrices) return
    load()
    const t = setInterval(load, 300_000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [network, offline, showPrices])
  const prices = priceResult && priceResult.network === network ? priceResult : undefined
  const wallet =
    prices && !prices.unsupported
      ? sumValues(keys.flatMap((k) => (k.canSign && balances[k.address] ? [valueBalances(balances[k.address], prices.prices)] : [])))
      : undefined

  const addressKey = keys.map((k) => k.address).join(',')
  useEffect(() => {
    window.api.liveSet(liveOn && offline === false, keys.map((k) => k.address)).then(setLiveStatus).catch(() => {})
  }, [liveOn, addressKey, offline])

  useEffect(() => {
    const offStatus = window.api.onLiveStatus(setLiveStatus)
    const offGap = window.api.onLiveGap(() => refresh(keysRef.current))
    const offHits = window.api.onLiveActivity(async (hits) => {
      const mine = hits.filter((h) => h.network === networkRef.current)
      if (!mine.length) return
      const time = new Date().toLocaleTimeString('en-GB')
      const urls = await Promise.all(mine.map((h) => window.api.explorerUrl(h.txid)))
      setLog((l) => {
        // our own sends are already in the log (from runTx); don't repeat them
        const known = new Set(l.map((e) => e.result?.txid).filter(Boolean))
        const fresh = mine
          .map((h, i) => ({ time, network: h.network, label: '', live: h, url: urls[i] }))
          .filter((e) => !known.has(e.live.txid))
        return [...fresh, ...l].slice(0, 300)
      })
      const touched = [...new Set(mine.map((h) => h.address))]
      touched.forEach((a) => refreshOne(a))
      setFlash(new Set(touched))
      setTimeout(() => setFlash(new Set()), 2500)
    })
    return () => {
      offStatus()
      offGap()
      offHits()
    }
  }, [refresh, refreshOne])

  // things a block scan can't see (transfers inside other contracts): full refresh every 2 min while live
  useEffect(() => {
    if (!liveOn) return
    const t = setInterval(() => refresh(keysRef.current), 120_000)
    return () => clearInterval(t)
  }, [liveOn, refresh])

  useEffect(() => {
    window.api.getNetwork().then(setNetwork)
    window.api.listNodes().then(setNodes).catch((e) => setNodesError(e.message))
    window.api.listTokens().then(setTokenState).catch(() => {})
    window.api.listContacts().then(setContactState).catch(() => {})
    window.api
      .getOffline()
      .catch(() => ({ offline: false }))
      .then((o) => {
        offlineRef.current = o.offline
        setOfflineState(o.offline)
        if (o.offline) setTab('sign-tx')
        return loadKeys().then(refresh)
      })
  }, [loadKeys, refresh])

  /** header toggle: persisted in main, which then refuses (or allows) node, price and history requests */
  const toggleOffline = async () => {
    const on = !offlineRef.current
    const r = await window.api.setOffline(on)
    offlineRef.current = r.offline
    setOfflineState(r.offline)
    if (r.offline) {
      setLiveStatus((st) => (st ? { ...st, enabled: false } : st))
      setTab('sign-tx')
    } else {
      refresh(keysRef.current)
    }
  }

  // genesis check of the active node: catches a node added under the wrong network (cached in main per URL)
  const activeSig = (() => {
    const n = nodes?.nodes.find((x) => x.id === nodes.selected[network])
    return n ? JSON.stringify([n.id, n.fullHost, n.apiKey, n.apiKeyIn]) : ''
  })()
  useEffect(() => {
    if (!activeSig) return
    const id = JSON.parse(activeSig)[0] as string
    let stale = false
    window.api
      .checkNode(id)
      .then((c) => !stale && setChecks((m) => ({ ...m, [id]: c })))
      .catch(() => {})
    return () => {
      stale = true
    }
  }, [activeSig])

  const switchNetwork = async (n: NetworkId) => {
    await window.api.setNetwork(n)
    setNetwork(n)
    setBalances({})
    refresh(keys)
  }

  const onNodes = (s: NodeState) => {
    const changed = nodes?.selected[network] !== s.selected[network]
    setNodes(s)
    if (changed) {
      setBalances({})
      refresh(keys)
    }
  }

  /** token list changed: reload balances (they carry one entry per listed token) */
  const onTokens = (s: TokenState) => {
    setTokenState(s)
    refresh(keysRef.current)
  }
  const tokens = tokenState?.tokens.filter((t) => t.network === network) ?? []
  const [payReq, setPayReq] = useState<PayRequest>()
  const pay: PayCtx = {
    request: payReq,
    clear: () => setPayReq(undefined),
    network,
    onTokens,
    onPay: (text) => {
      const p = parsePayUri(text)
      if (!p.ok) return p.error
      setPayReq(p.request)
      setTab(p.request.token === 'trx' ? 'send-trx' : 'send-token')
      return undefined
    }
  }
  const contacts = contactState?.contacts.filter((c) => c.network === 'any' || c.network === network) ?? []
  // Cmd/Ctrl+K opens the command palette from anywhere
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setShowPalette((v) => !v)
        return
      }
      // Cmd/Ctrl+1..9: tab group N (not while a modal is open: it would change the page behind it)
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
        const i = Number(e.key) - 1
        if (i < GROUPS.length && !document.querySelector('.modal-backdrop')) {
          e.preventDefault()
          goGroup(i)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const nodeOptions = nodes?.nodes.filter((n) => n.network === network) ?? []

  const askConfirm = (label: string) =>
    new Promise<boolean>((resolve) => setConfirm({ label, resolve }))

  const askReview = (label: string, review: TxReview) =>
    new Promise<boolean>((resolve) => setReviewing({ label, review, resolve }))

  const runTx: RunTx = async (label, fn, review) => {
    const mainnet = networkRef.current === 'mainnet'
    if (review?.preconfirmed) {
      // the caller already confirmed this tx (batch start)
    } else if (review && (mainnet || reviewOn)) {
      if (!(await askReview(label, review))) return undefined
    } else if (mainnet && !(await askConfirm(label))) return undefined
    setBusy(true)
    const time = new Date().toLocaleTimeString('en-GB')
    const net = networkRef.current
    try {
      const result = await fn()
      if (result.pending) {
        // signed but below threshold: keep it for the sign-tx tab
        const p = result.pending
        setPending((list) => [{ txid: p.txid, label, json: p.json, network: net }, ...list.filter((x) => x.txid !== p.txid)])
        setLog((l) => [{ time, network: net, label, result }, ...l])
        return result
      }
      const url = result.txid ? await window.api.explorerUrl(result.txid) : undefined
      setLog((l) => [{ time, network: net, label, result, url }, ...l])
      if (result.ok) pollReceipt(result.txid)
      // give the node a moment to include the tx before refreshing
      setTimeout(() => refresh(keys), 3500)
      return result
    } catch (e: any) {
      setLog((l) => [{ time, network: net, label, error: e.message }, ...l])
      return undefined
    } finally {
      setBusy(false)
    }
  }

  /** Poll for the mined receipt (real fee / energy / result) for up to ~30 s. */
  const pollReceipt = (txid: string) => {
    let tries = 0
    const tick = async () => {
      tries++
      const r = await window.api.txReceipt(txid).catch(() => undefined)
      if (r?.found) {
        setLog((l) => l.map((e) => (e.result?.txid === txid ? { ...e, receipt: r } : e)))
        return
      }
      if (tries < 10) setTimeout(tick, 3000)
    }
    setTimeout(tick, 3000)
  }

  const [reminders, setReminders] = useState<Reminder[]>([])
  const loadReminders = useCallback((force?: boolean) => {
    if (offlineRef.current) { setReminders([]); return }
    // watch-only entries can't withdraw / claim / reclaim from here: no reminders (nor notifications) for them
    const addrs = keysRef.current.filter((k) => k.canSign).map((k) => k.address)
    if (!addrs.length) return
    window.api.remindersFor(addrs, force).then((r) => setReminders(r.filter((x) => x.network === networkRef.current)), () => {})
  }, [])
  useEffect(() => {
    if (offline !== false) { setReminders([]); return }
    loadReminders()
    const t = setInterval(() => loadReminders(), 600_000)
    return () => clearInterval(t)
  }, [addressKey, network, offline, loadReminders])
  const openReminder = async (r: Reminder) => {
    if (r.target.tab === 'sign-tx') {
      const txid = r.target.txid
      const item = (await window.api.inboxList(false).catch(() => [])).find((i) => i.txid === txid)
      if (item) setSignJson(item.json)
      setTab('sign-tx')
      return
    }
    const k = keysRef.current.find((x) => x.address === r.address)
    if (k) setSelectedId(k.id)
    setTab(r.target.tab)
    focusDue(r.target.tab === 'delegate' ? `reclaim:${r.target.receiver}:${r.target.resource}` : r.kind === 'withdraw' ? 'withdraw' : 'claim')
  }

  const openPending = (json: string) => {
    setSignJson(json)
    setTab('sign-tx')
  }

  useEffect(() => {
    if (offline !== false) return
    window.api.getMemoFee().then(setMemoFee).catch(() => setMemoFee(0))
  }, [network, offline])

  // on-chain permissions of the selected account (who can sign for it); reloaded after txs via balances
  const selectedBalance = selected ? balances[selected.address] : undefined
  useEffect(() => {
    setPerms(undefined)
    if (!selected || offline !== false) return
    let alive = true
    window.api
      .getPermissions(selected.address)
      .then((p) => alive && setPerms(p))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [selected?.address, network, selectedBalance, offline])

  const copy = (addr: string) => {
    navigator.clipboard.writeText(addr)
    setCopied(addr)
    setTimeout(() => setCopied(undefined), 1200)
  }

  const bal = selected ? balances[selected.address] : undefined
  const common = { keys, runTx, busy }

  const activeNode = nodes?.nodes.find((n) => n.id === nodes.selected[network])
  const activeCheck = activeNode ? checks[activeNode.id] : undefined

  return (
    <TxContext.Provider
      value={{ keys, from: selected, memoFee, perms, contacts, addContact: (prefill) => setContactsModal({ prefill }) }}
    >
    <div className={`app ${network}`}>
      {network === 'mainnet' && <div className="mainnet-bar">mainnet: transactions are real</div>}
      {activeNode && activeCheck?.status === 'mismatch' && (
        <div className="notice-bar error-bar">
          node {activeNode.name} answers with the genesis block of{' '}
          {activeCheck.actual ? NETWORK_LABELS[activeCheck.actual] : 'another network'}, not {NETWORK_LABELS[network]}:
          balances and transactions go to the wrong chain.{' '}
          <button className="link" onClick={() => setShowNodes(true)}>
            Fix it in nodes
          </button>
        </div>
      )}
      {activeNode && isKeylessPublicGrid(activeNode, nodes?.envKey) && (
        <div className="notice-bar">
          Public TronGrid without an API key allows ~3 requests/s, so requests are queued and loading is slow.{' '}
          <button className="link" onClick={() => setShowNodes(true)}>
            Add a free key from trongrid.io in nodes
          </button>
        </div>
      )}
      {ledgerPrompt && <div className="notice-bar ledger-bar">ledger: {ledgerPrompt.text}</div>}
      {offline && (
        <div className="notice-bar offline-bar">
          offline mode: no node, price or history requests are made. Balances are not shown. Use sign-tx to review and
          sign transactions from a file or QR.
        </div>
      )}
      <header>
        <span className="brand">tron-wallet</span>
        <nav className="seg">
          {(Object.keys(NETWORK_LABELS) as NetworkId[]).map((n) => (
            <button key={n} className={n === network ? 'on' : ''} onClick={() => switchNetwork(n)}>
              {n}
            </button>
          ))}
        </nav>
        <div className="spacer" />
        {reminders.length > 0 && (
          <button className="ghost" title="Things that are due or coming up (see insights)" onClick={() => setTab('insights')}>
            due {reminders.length}
          </button>
        )}
        {nodesError && <span className="error">{nodesError}</span>}
        {nodes && (
          <label className="inline">
            <span className="muted">node</span>
            <select
              value={nodes.selected[network]}
              onChange={async (e) => onNodes(await window.api.selectNode(network, e.target.value))}
            >
              {nodeOptions.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                  {n.apiKey ? ' (key)' : ''}
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          className={`ghost offline-toggle ${offline ? 'on' : ''}`}
          title={offline ? 'Offline mode is on: no node, price or history requests. Click to go online.' : 'Go offline: block every network request (for signing on an air-gapped machine)'}
          onClick={toggleOffline}
          disabled={offline === undefined}
        >
          {offline ? 'offline' : 'online'}
        </button>
        <button
          className={`ghost live-toggle ${liveOn ? 'on' : ''} ${liveOn && liveStatus && !liveStatus.ok ? 'bad' : ''}`}
          title={
            liveOn
              ? liveStatus?.ok === false
                ? `live: last block request failed (${liveStatus.error}), retrying`
                : 'live: following new blocks (~3 s) for your addresses. Click to turn off.'
              : 'Follow new blocks and update balances, log and history as your addresses are used'
          }
          onClick={() => setLiveOn((v) => !v)}
        >
          <span key={liveStatus?.block} className="live-dot" />
          {liveOn ? (liveStatus?.block ? `#${liveStatus.block.toLocaleString('en-US')}` : 'live…') : 'live'}
        </button>
        <button className="ghost" onClick={() => setShowTokens(true)} disabled={!tokenState}>
          tokens
        </button>
        <button className="ghost" onClick={() => setContactsModal({})} disabled={!contactState}>
          contacts
        </button>
        <button className="ghost" title="Command palette (Cmd/Ctrl+K)" onClick={() => setShowPalette(true)}>
          ⌘k
        </button>
        <button className="ghost" onClick={() => setShowNodes(true)} disabled={!nodes}>
          nodes
        </button>
        <button className="ghost" onClick={() => refresh()} disabled={loading}>
          {loading ? 'loading…' : 'refresh'}
        </button>
        <button
          className="ghost"
          title="Settings: review, alerts, privacy, thresholds, theme, offline"
          onClick={() => setShowSettings(true)}
        >
          settings
        </button>
      </header>

      <div className="body">
        <aside>
          <VaultBar status={vault} onOpen={setVaultModal} />
          <div className="section-title">
            addresses <span className="muted">{keys.length}</span>
            {wallet && keys.length > 0 && Object.keys(prices?.prices ?? {}).length > 0 && (
              <span
                className="wallet-total"
                title={`Liquid TRX + listed tokens at market price (${prices?.stale ? 'stale: ' + prices.error : 'Tronscan'}). Staked TRX is not counted${wallet.staked ? ` (with staked: ${fmtUsd(wallet.total + wallet.staked)})` : ''}.${wallet.unpriced ? ` ${wallet.unpriced} asset(s) without a price are left out.` : ''}`}
              >
                {fmtUsd(wallet.total)}
                {wallet.unpriced > 0 && ' +'}
              </span>
            )}
          </div>
          {keysError && <div className="error pad">{keysError}</div>}
          <ul className="addr-list">
            {keys.map((k) => {
              const b = balances[k.address]
              return (
                <li
                  key={k.id}
                  className={`${k.id === selectedId ? 'sel' : ''} ${flash.has(k.address) ? 'flash' : ''}`}
                  onClick={() => setSelectedId(k.id)}
                >
                  <div className="addr-line">
                    <span className="addr-id">{String(k.id).padStart(2, '0')}</span>
                    <span>{short(k.address)}</span>
                    <span className={`src src-${k.source}`}>{k.source === 'file' ? 'file' : k.source}</span>
                    <button
                      className="copy"
                      onClick={(e) => {
                        e.stopPropagation()
                        copy(k.address)
                      }}
                    >
                      {copied === k.address ? 'copied' : 'copy'}
                    </button>
                  </div>
                  {k.label && <div className="addr-label">{k.label}</div>}
                  <div className="addr-bal">
                    {b ? (
                      <>
                        {fmt(b.trx, 2)} trx
                        {sidebarTokens(b).map((x) => (
                          <span key={x.id}> · {fmt(x.balance!, 2)} {x.symbol.toLowerCase()}</span>
                        ))}
                        {!b.activated && <> · inactive</>}
                      </>
                    ) : balanceErrors[k.address] ? (
                      <span className="error" title={balanceErrors[k.address]}>
                        failed to load
                      </span>
                    ) : (
                      '…'
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        </aside>

        <main>
          {selected ? (
            <>
              <BalancesPanel
                address={selected.address}
                id={selected.id}
                balances={bal}
                prices={prices}
                error={bal ? undefined : balanceErrors[selected.address]}
                onRetry={() => refresh(keys)}
                onReceive={() => setShowReceive(true)}
              />
              <AccountActions
                k={selected}
                keys={keys}
                balances={bal}
                allBalances={balances}
                runTx={runTx}
                busy={busy}
              />
              <nav className="groups" aria-label="tab groups">
                {GROUPS.map((g, i) => (
                  <button
                    key={g.id}
                    className={i === groupOf(tab) ? 'on' : ''}
                    aria-current={i === groupOf(tab) ? 'true' : undefined}
                    title={`${g.id} (Cmd/Ctrl+${i + 1})`}
                    onClick={() => goGroup(i)}
                  >
                    <span className="muted">{i + 1}</span> {g.id}
                    {g.id === 'tools' && inboxCount > 0 && <span className="tab-badge">{inboxCount}</span>}
                  </button>
                ))}
              </nav>
              <nav className="tabs" aria-label="tabs" onWheel={(e) => { if (!e.deltaX && e.currentTarget.scrollWidth > e.currentTarget.clientWidth) e.currentTarget.scrollLeft += e.deltaY }}>
                {GROUPS[groupOf(tab)].tabs.map((t) => (
                  <button key={t} className={t === tab ? 'on' : ''} aria-current={t === tab ? 'page' : undefined} onClick={() => setTab(t)}>
                    {t}
                    {t === 'sign-tx' && inboxCount > 0 && <span className="tab-badge">{inboxCount}</span>}
                  </button>
                ))}
              </nav>
              <section className="tab-body">
                {tab === 'send-trx' && <SendTrx from={selected} balances={bal} pay={pay} {...common} />}
                {tab === 'send-token' && (
                  <SendToken
                    from={selected}
                    tokens={tokens}
                    balances={bal}
                    onManage={() => setShowTokens(true)}
                    pay={pay}
                    {...common}
                  />
                )}
                {tab === 'stake' && <Stake from={selected} balances={bal} {...common} />}
                {tab === 'delegate' && (
                  <Delegate from={selected} balances={bal} network={network} {...common} />
                )}
                {tab === 'vote' && <Vote from={selected} balances={bal} network={network} {...common} />}
                {tab === 'messages' && <Messages from={selected} {...common} />}
                {tab === 'contract' && <Contract from={selected} tokens={tokens} {...common} />}
                {tab === 'sign-tx' && (
                  <SignTx
                    keys={keys}
                    network={network}
                    pending={pending}
                    json={signJson}
                    setJson={setSignJson}
                    onUpdated={(txid, json) =>
                      setPending((list) => list.map((p) => (p.txid === txid ? { ...p, json } : p)))
                    }
                    onDone={(txid) => setPending((list) => list.filter((p) => p.txid !== txid))}
                    runTx={runTx}
                    busy={busy}
                    tokens={tokens}
                    offline={!!offline}
                    onInboxCount={setInboxCount}
                  />
                )}
                {tab === 'history' && <History from={selected} keys={keys} network={network} balances={bal} />}
                {tab === 'insights' && (
                  <Insights from={selected} keys={keys} network={network} onTab={(t) => setTab(t as Tab)} balances={bal} reminders={reminders} onOpenReminder={openReminder} />
                )}
                {tab === 'permissions' && <Permissions from={selected} network={network} {...common} />}
                {tab === 'governance' && <Governance from={selected} network={network} />}
                {tab === 'approvals' && <Approvals from={selected} tokens={tokens} network={network} {...common} />}
                {tab === 'migrate' &&<Migrate from={selected} tokens={tokens} network={network} {...common} />}
                <div style={{ display: tab === 'batch' ? 'block' : 'none' }}>
                  <Batch from={selected} tokens={tokens} balances={bal} network={network} {...common} />
                </div>
              </section>
            </>
          ) : (
            <div className="empty">
              {keysError ? 'Put a keys.json at that path (menu: file > open data folder) or create a vault, then refresh.' : 'Select an address.'}
            </div>
          )}
        </main>
      </div>

      <footer>
        <div className="section-title">
          log
          <span className="muted">
            {activeNode ? `${network} · ${activeNode.fullHost}` : network}
          </span>
        </div>
        <div className="log">
          {log.length === 0 && <div className="muted">$ no transactions yet</div>}
          {log.map((e, i) => (
            <div key={i} className="log-row">
              <span className="muted">{e.time}</span>
              <span className={`net ${e.network}`}>{e.network}</span>
              {e.live && <LiveLine h={e.live} url={e.url} keys={keys} />}
              {e.alert && <AlertLine a={e.alert} keys={keys} />}
              {!e.live && !e.alert && <span className="log-label">{e.label}</span>}
              {e.error && <span className="error">err {e.error}</span>}
              {e.result?.pending && (
                <>
                  <span className="warn">
                    pending {e.result.pending.weight}/{e.result.pending.threshold}
                  </span>
                  <button className="link" onClick={() => openPending(e.result!.pending!.json)}>
                    open in sign-tx
                  </button>
                </>
              )}
              {e.result && !e.result.pending && (
                <>
                  {!e.result.ok && <span className="error">err {e.result.message}</span>}
                  {e.result.ok && !e.receipt && <span className="ok">sent · confirming…</span>}
                  {e.receipt && e.receipt.result === 'SUCCESS' && (
                    <span className="ok">
                      confirmed
                      <span className="muted">
                        {' '}
                        · fee {fmt(e.receipt.feeTrx ?? 0, 4)} trx · energy {fmt(e.receipt.energy ?? 0, 0)} · bw{' '}
                        {fmt(e.receipt.bandwidth ?? 0, 0)}
                      </span>
                    </span>
                  )}
                  {e.receipt && e.receipt.result !== 'SUCCESS' && (
                    <span className="error">
                      failed: {e.receipt.result?.toLowerCase()} · fee {fmt(e.receipt.feeTrx ?? 0, 4)} trx
                    </span>
                  )}
                  {e.url && (
                    <a href={e.url} target="_blank" rel="noreferrer">
                      {short(e.result.txid)}
                    </a>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      </footer>

      {vaultModal === 'create' && vault && (
        <CreateVaultModal path={vault.path} onClose={() => setVaultModal(undefined)} />
      )}
      {vaultModal === 'unlock' && <UnlockModal onClose={() => setVaultModal(undefined)} />}
      {vaultModal === 'manage' && vault?.unlocked && (
        <VaultModal
          status={vault}
          onClose={() => setVaultModal(undefined)}
          onCreated={(ks) => ks[0] && setSelectedId(ks[ks.length - 1].id)}
        />
      )}

      {showNodes && nodes && (
        <NodesModal
          state={nodes}
          network={network}
          checks={checks}
          onCheck={(id, c) => setChecks((m) => ({ ...m, [id]: c }))}
          onState={onNodes}
          onClose={() => setShowNodes(false)}
        />
      )}

      {showTokens && tokenState && (
        <TokensModal state={tokenState} network={network} onState={onTokens} onClose={() => setShowTokens(false)} />
      )}

      {contactsModal && contactState && (
        <ContactsModal
          state={contactState}
          network={network}
          prefill={contactsModal.prefill}
          onState={setContactState}
          onClose={() => setContactsModal(undefined)}
        />
      )}
      {showSettings && (
        <Settings
          network={network}
          reviewOn={reviewOn}
          onReview={setReviewOn}
          alertSettings={alertSettings}
          onAlerts={setAlertSettings}
          liveOn={liveOn}
          theme={theme}
          onTheme={setTheme}
          offline={offline}
          onOffline={toggleOffline}
          onInsights={() => {
            setShowSettings(false)
            setTab('insights')
          }}
          onClose={() => setShowSettings(false)}
        />
      )}
      {showReceive && selected && (
        <ReceiveModal
          address={selected.address}
          id={selected.id}
          label={selected.label}
          network={network}
          tokens={tokens}
          onClose={() => setShowReceive(false)}
        />
      )}
      {showPalette && (
        <Palette
          commands={[
            ...TABS.map((t): RunnableCommand => ({ id: `tab:${t}`, group: 'go to', title: t, run: () => setTab(t) })),
            ...keys.map((k): RunnableCommand => ({
              id: `key:${k.id}`,
              group: 'select',
              title: `#${k.id}${k.label ? ` ${k.label}` : ''}`,
              hint: short(k.address),
              keywords: k.address,
              run: () => setSelectedId(k.id)
            })),
            ...(selected
              ? [
                  { id: 'copy', group: 'action', title: `copy address #${selected.id}`, hint: short(selected.address), run: () => copy(selected.address) },
                  { id: 'receive', group: 'action', title: 'receive: show qr code', keywords: 'qr deposit', run: () => setShowReceive(true) }
                ]
              : []),
            ...contacts.map((c): RunnableCommand => ({
              id: `contact:${c.id}`,
              group: 'contact',
              title: `copy ${c.label}`,
              hint: short(c.address),
              keywords: `${c.address} ${c.note}`,
              run: () => navigator.clipboard.writeText(c.address)
            })),
            { id: 'settings', group: 'open', title: 'settings', keywords: 'review alerts privacy labels prices theme offline thresholds', run: () => setShowSettings(true) },
            { id: 'contacts', group: 'open', title: 'contacts', keywords: 'address book', run: () => setContactsModal({}) },
            { id: 'tokens', group: 'open', title: 'tokens', run: () => setShowTokens(true) },
            { id: 'nodes', group: 'open', title: 'nodes', run: () => setShowNodes(true) },
            ...(Object.keys(NETWORK_LABELS) as NetworkId[])
              .filter((n) => n !== network)
              .map((n): RunnableCommand => ({ id: `net:${n}`, group: 'network', title: `switch to ${n}`, run: () => switchNetwork(n) })),
            { id: 'theme', group: 'action', title: `toggle theme (${theme === 'dark' ? 'light' : 'dark'})`, keywords: 'dark light', run: () => setTheme((t) => (t === 'dark' ? 'light' : 'dark')) },
            { id: 'refresh', group: 'action', title: 'refresh balances', run: () => refresh() },
            { id: 'live', group: 'action', title: `live mode ${liveOn ? 'off' : 'on'}`, run: () => setLiveOn((v) => !v) }
          ]}
          onClose={() => setShowPalette(false)}
        />
      )}
      {reviewing && (
        <ReviewModal
          label={reviewing.label}
          review={reviewing.review}
          network={network}
          onDecision={(ok) => {
            reviewing.resolve(ok)
            setReviewing(undefined)
          }}
        />
      )}
      {confirm && (
        <div className="modal-backdrop">
          <div className="modal confirm">
            <div className="modal-head danger-head">confirm mainnet transaction</div>
            <div className="modal-body">
              <p>This broadcasts a real transaction on mainnet:</p>
              <pre>{confirm.label}</pre>
              <div className="actions">
                <button
                  className="ghost"
                  onClick={() => {
                    confirm.resolve(false)
                    setConfirm(undefined)
                  }}
                >
                  cancel
                </button>
                <button
                  className="danger"
                  onClick={() => {
                    confirm.resolve(true)
                    setConfirm(undefined)
                  }}
                >
                  confirm and send
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
    </TxContext.Provider>
  )
}

/** Non-zero token balances for the compact sidebar line: at most two, built-in USDT first. */
const sidebarTokens = (b: Balances) => (b.tokens ?? []).filter((x) => x.balance).slice(0, 2)

/** One log line for a tx seen by live mode. */
function LiveLine({ h, url, keys }: { h: LiveActivity; url?: string; keys: PublicKey[] }) {
  const k = keys.find((x) => x.address === h.address)
  const other = h.counterparty ? keys.find((x) => x.address === h.counterparty) : undefined
  const moves = h.amount !== undefined && ['Transfer', 'TransferAsset', 'TriggerSmart'].includes(h.type)
  const verb = moves ? (h.direction === 'in' ? 'received' : 'sent') : h.type.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  return (
    <>
      <span className="live-tag">live</span>
      <span className="log-label">
        {k ? `#${k.id}` : short(h.address)} {h.direction === 'in' ? '←' : '→'} {verb}
        {h.amount !== undefined && (
          <span className={h.direction === 'in' ? 'ok' : ''}>
            {' '}
            {h.direction === 'in' ? '+' : '−'}
            {fmt(h.amount, 6)} {h.unit}
          </span>
        )}
        {h.counterparty && (
          <span className="muted">
            {' '}
            {h.direction === 'in' ? 'from' : 'to'} {other ? `#${other.id}` : short(h.counterparty)}
          </span>
        )}
      </span>
      <span className="muted">block {h.block.toLocaleString('en-US')}</span>
      {h.result && h.result !== 'SUCCESS' && <span className="error">{h.result.toLowerCase()}</span>}
      {url && (
        <a href={url} target="_blank" rel="noreferrer">
          {short(h.txid)}
        </a>
      )}
    </>
  )
}

/** One log line for a live alert (W6). */
function AlertLine({ a, keys }: { a: LiveAlert; keys: PublicKey[] }) {
  const k = keys.find((x) => x.address === a.address)
  return (
    <>
      <span className={`alert-tag ${a.severity}`}>alert {a.severity}</span>
      <span className="log-label">
        {k ? `#${k.id}` : short(a.address)} {a.rule}: {a.message}
      </span>
      <span className="muted">{short(a.txid)}</span>
    </>
  )
}
