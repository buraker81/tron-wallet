import './dataDir' // first: fixes the data folder before any module reads it
import { app, BrowserWindow, ipcMain, Menu, nativeTheme, session, shell } from 'electron'
import { dirname, join } from 'node:path'
import os from 'node:os'
import { performance } from 'node:perf_hooks'
import { existsSync, mkdirSync } from 'node:fs'
import icon from '../../resources/icon.png?asset'
import { getAddress, listKeys, keysPath, loadFileKeys } from './key'
import * as vault from './vault'
import * as groups from './groups'
import * as backup from './backup'
import * as tron from './tron'
import * as nodes from './nodes'
import * as multisig from './multisig'
import * as ledger from './ledger'
import * as inbox from './inbox'
import { estimateTx } from './estimate'
import * as hist from './history'
import * as historyCache from './historyCache'
import * as insights from './insights'
import * as rental from './rental'
import { srRewards } from './srRewards'
import { fresh } from './requestCache'
import { withPriority, type Priority } from './ratelimit'
import { flushStateCache, stateCacheSlice } from './stateCache'
import * as live from './live'
import * as alerts from './alerts'
import * as reminders from './reminders'
import * as prices from './prices'
import * as tokens from './tokens'
import { contractAbi, contractReadFresh } from './contract'
import { approvals } from './approvals'
import { checkup } from './checkup'
import * as policies from './policies'
import { onNetworkChange, tw } from './client'
import { approveTxSet } from './confirm'
import * as autoSweep from './autoSweep'
import { clearApprovals, revokeApproval } from './txApproval'
import { governance } from './governance'
import * as messages from './messages'
import { lookupTx } from './txlookup'
import * as contacts from './contacts'
import * as contactsIo from './contactsIo'
import * as accounting from './accounting'
import * as portfolio from './portfolio'
import * as recurring from './recurring'
import * as invoices from './invoices'
import * as nft from './nft'
import { checkRecipient } from './safety'
import { configureIntel, historyLabels } from './intel'
import { externalUrlAllowed } from './networks'
import { redactSecrets } from '../shared/redact'
import * as cold from './cold'
import { allowPermission } from './cameraPermission'
import { initOffline, offlineStatus, setOffline } from './offline'
import { recordIpc, snapshot, resetDiagnostics, startSampler } from './diagnostics'
import { IPC_SCHEMAS, IpcValidationError, senderAllowed, validateChannel } from './ipcSchema'

/** Startup marks (epoch ms), read by bench/startup.mjs through Playwright's app.evaluate. Cheap, always on. */
const startupMarks: Record<string, number> = { mainLoaded: Date.now() }
;(globalThis as any).__startupMarks = startupMarks
const mark = (name: string): void => {
  startupMarks[name] = Date.now()
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1200,
    height: 820,
    title: 'Tron Wallet',
    // Windows / Linux taskbar icon in dev (packaged builds use the installer's .ico); macOS uses the bundle icon
    ...(process.platform === 'darwin' ? {} : { icon }),
    // W42: created hidden and shown once the page has painted its first frame (themed by main.tsx before render), so
    // there is no white flash in dark theme; backgroundColor (the --bg of the OS theme) covers resizes and reloads
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#131312' : '#f4f3ee',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      // explicit (W35, ADR 0033): these are the defaults today, pinned so a future change can't loosen them silently
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false
    }
  })
  mark('windowCreated')
  win.once('ready-to-show', () => {
    mark('readyToShow')
    win.show()
  })
  // never leave the app invisible if the first paint doesn't come (failed load, hung renderer)
  const showLate = setTimeout(() => !win.isDestroyed() && !win.isVisible() && win.show(), 5000)
  win.once('closed', () => clearTimeout(showLate))
  win.webContents.once('did-finish-load', () => mark('didFinishLoad'))
  const appUrl = process.env.ELECTRON_RENDERER_URL
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (externalUrlAllowed(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  // the window never navigates away from the app (dev server origin, or the packaged file)
  const sameApp = (url: string): boolean => {
    try {
      return appUrl ? new URL(url).origin === new URL(appUrl).origin : url.startsWith('file://')
    } catch {
      return false
    }
  }
  const block = (e: { preventDefault: () => void }, url: string): void => {
    if (!sameApp(url)) {
      e.preventDefault()
      if (externalUrlAllowed(url)) shell.openExternal(url)
    }
  }
  win.webContents.on('will-navigate', (e, url) => block(e, url))
  win.webContents.on('will-redirect', (e, url) => block(e, url))
  if (appUrl) win.loadURL(appUrl)
  else win.loadFile(join(__dirname, '../renderer/index.html'))
}

/**
 * Deny every permission except one (W11, ADR 0011 section 6): the camera (video only, no audio) for the app's own
 * renderer page, used by "scan with camera" in sign-tx. The policy lives in cameraPermission.ts (tested).
 */
function denyPermissions(): void {
  const rendererUrl = process.env.ELECTRON_RENDERER_URL
  const s = session.defaultSession
  s.setPermissionRequestHandler((_wc, permission, cb, details) => cb(allowPermission(permission, details as any, rendererUrl)))
  s.setPermissionCheckHandler((_wc, permission, _origin, details) =>
    allowPermission(permission, { mediaTypes: [(details as any).mediaType].filter(Boolean), requestingUrl: (details as any).requestingUrl }, rendererUrl)
  )
}

/** Folder holding keys.json, nodes.json, tokens.json, contacts.json, vault.json, cache.sqlite (userData when packaged). */
function openDataFolder(): void {
  const dir = dirname(keysPath())
  mkdirSync(dir, { recursive: true })
  shell.openPath(dir)
}

function setMenu(): void {
  const isMac = process.platform === 'darwin'
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(isMac ? [{ role: 'appMenu' as const }] : []),
      {
        label: 'File',
        submenu: [
          { label: 'Open data folder', click: openDataFolder },
          { type: 'separator' },
          isMac ? { role: 'close' } : { role: 'quit' }
        ]
      },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' }
    ])
  )
}

// Wrap handlers so errors reach the renderer as readable messages. Every channel needs a schema in ipcSchema.ts:
// the renderer is untrusted, so arguments are validated here before the handler runs (W35, ADR 0033).
/**
 * Queue class of provider requests made by a channel (ADR 0048). Everything not listed is `normal`. A caller can still
 * pass an explicit class (`balances`).
 */
const CHANNEL_PRIORITY: Record<string, Priority> = {
  // user actions: building, estimating, signing, broadcasting, checking a recipient
  sendTrx: 'high', sendToken: 'high', stake: 'high', unstake: 'high', withdrawUnfrozen: 'high', vote: 'high',
  cancelUnstakes: 'high', delegate: 'high', undelegate: 'high', claimRewards: 'high', updatePermissions: 'high',
  estimateTx: 'high', buildUnsigned: 'high', signTx: 'high', broadcastTx: 'high', contractCall: 'high', sendNft: 'high',
  rentEnergy: 'high', returnEnergy: 'high', activateAccount: 'high', setAccountName: 'high', checkRecipient: 'high',
  // background work
  prices: 'low', checkNode: 'low', remindersFor: 'low', historySync: 'low', checkup: 'low', recurringSettle: 'low',
  portfolioHistory: 'low', nftHoldings: 'low'
}

function handle(channel: string, fn: (...args: any[]) => any): void {
  if (!IPC_SCHEMAS[channel]) {
    // a channel without a schema must not be reachable; in development fail loudly so it gets one
    if (!app.isPackaged) throw new Error(`IPC channel "${channel}" has no schema in src/main/ipcSchema.ts`)
    ipcMain.handle(channel, () => ({ ok: false, error: 'Request refused' }))
    return
  }
  ipcMain.handle(channel, async (e, ...args) => {
    // W48: duration of the whole call, channel name only (never the arguments); the panel's own channels are skipped
    const t0 = performance.now()
    try {
      return await run(e, args)
    } finally {
      if (channel !== 'diagnostics' && channel !== 'resetDiagnostics') recordIpc(channel, performance.now() - t0)
    }
  })
  async function run(e: Electron.IpcMainInvokeEvent, args: unknown[]) {
    if (!senderAllowed(e.senderFrame?.url, e.senderFrame === e.sender.mainFrame, process.env.ELECTRON_RENDERER_URL)) {
      console.warn(`[ipc] ${channel}: refused, sender is not the app window`)
      return { ok: false, error: 'Request refused' }
    }
    try {
      let clean: unknown[]
      try {
        clean = validateChannel(channel, args)
      } catch (err) {
        if (err instanceof IpcValidationError) {
          console.warn(`[ipc] ${channel}: rejected, ${err.message}`)
          return { ok: false, error: `Invalid request: ${err.message}` }
        }
        throw err
      }
      const prio = CHANNEL_PRIORITY[channel]
      return { ok: true, data: await (prio ? withPriority(prio, async () => fn(...clean)) : fn(...clean)) }
    } catch (err: any) {
      let error = err?.message ?? String(err)
      try {
        error = redactSecrets(error, nodes.secrets()) // API keys can sit in request URLs inside error text
      } catch {
        /* nodes.json unreadable: nothing to redact with */
      }
      return { ok: false, error }
    }
  }
}

app.whenReady().then(() => {
  mark('appReady')
  if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(icon) // dev: the packaged bundle has its own
  denyPermissions()
  initOffline() // before any window or request: a saved offline mode is active from the first call
  vault.initVault(
    () => vault.vaultPath(keysPath()),
    () => {
      if (!vault.isUnlocked()) clearApprovals() // ADR 0049: a run approved before the lock does not survive it
      BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('vault-changed'))
    }
  )
  onNetworkChange(() => clearApprovals())

  startSampler()
  // ADR 0047: the history engine runs in its own process; start it now so the first history call finds it ready
  historyCache.startHistoryEngine()
  handle('diagnostics', async () => {
    const engine = await historyCache.engineDiagnostics()
    return snapshot({
      env: {
        app: app.getVersion(),
        electron: process.versions.electron ?? '',
        node: process.versions.node,
        chrome: process.versions.chrome ?? '',
        platform: process.platform,
        release: os.release(),
        arch: process.arch,
        cpus: os.cpus().length
      },
      index: engine.index,
      uptimeSec: process.uptime(),
      engine
    })
  })
  handle('resetDiagnostics', async () => {
    resetDiagnostics()
    await historyCache.engineResetDiagnostics()
  })
  handle('listKeys', () => {
    const path = keysPath()
    try {
      const keys = listKeys()
      const fileMissing = !existsSync(path) && !vault.status().exists
      return { keys, path, error: fileMissing ? `No keys.json at ${path} and no vault yet` : undefined }
    } catch (e: any) {
      return { keys: [], error: e.message, path }
    }
  })
  handle('vaultStatus', vault.status)
  handle('vaultCreate', vault.create)
  handle('vaultUnlock', vault.unlock)
  handle('vaultLock', vault.lock)
  handle('vaultSetAutoLock', vault.setAutoLock)
  handle('vaultChangePassword', vault.changePassword)
  handle('listMnemonics', vault.listMnemonics)
  handle('createMnemonic', vault.createMnemonic)
  handle('importMnemonic', vault.importMnemonic)
  handle('deriveNext', vault.deriveNext)
  handle('deriveAt', vault.deriveAt)
  handle('createRandomKey', vault.createRandomKey)
  handle('importPrivateKey', vault.importPrivateKey)
  handle('addWatchOnly', vault.addWatchOnly)
  ledger.setPromptSink((p) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('ledger-prompt', p)))
  handle('ledgerStatus', ledger.status)
  handle('ledgerList', ledger.list)
  handle('ledgerAdd', ledger.addKey)
  handle('importKeysFile', () => vault.importFromFile(loadFileKeys()))
  handle('renameKey', vault.renameKey)
  handle('setKeyGroup', groups.setKeyGroup)
  handle('renameGroup', groups.renameGroup)
  handle('deleteGroup', groups.deleteGroup)
  handle('createGroupKeys', groups.createGroupKeys)
  handle('renameKeys', groups.renameKeys)
  handle('setKeysGroup', groups.setKeysGroup)
  handle('approveTxSet', approveTxSet)
  handle('revokeTxSet', revokeApproval)
  handle('autoSweepState', autoSweep.autoSweepState)
  handle('autoSweepSave', autoSweep.autoSweepSave)
  handle('autoSweepDelete', autoSweep.autoSweepDelete)
  handle('autoSweepArm', autoSweep.autoSweepArm)
  handle('autoSweepDisarm', autoSweep.autoSweepDisarm)
  handle('autoSweepScan', autoSweep.autoSweepScan)
  handle('autoSweepReclaim', autoSweep.autoSweepReclaim)
  handle('deleteKey', vault.deleteKey)
  handle('revealPrivateKey', vault.revealPrivateKey)
  handle('revealMnemonic', vault.revealMnemonic)
  handle('backupExport', backup.backupExport)
  handle('backupCounts', backup.backupCounts)
  handle('backupPick', backup.backupPick)
  handle('backupPreview', backup.backupPreview)
  handle('backupRestore', backup.backupRestore)
  handle('listNodes', nodes.listNodes)
  handle('saveNode', nodes.saveNode)
  handle('deleteNode', nodes.deleteNode)
  handle('selectNode', nodes.selectNode)
  handle('testNode', nodes.testNode)
  handle('checkNode', nodes.checkNode)
  handle('getNetwork', tron.getNetwork)
  handle('setNetwork', tron.setNetwork)
  handle('balances', (address: string, force?: boolean, priority?: Priority) => {
    const read = () => (force ? fresh(() => tron.balances(address)) : tron.balances(address))
    return priority ? withPriority(priority, read) : read()
  })
  // last-known public state for display (ADR 0048): a file read, no node access, works offline
  handle('stateCache', () => stateCacheSlice(tron.getNetwork()))
  handle('listSRs', tron.listSRs)
  handle('srRewards', (force?: boolean) => srRewards(force))
  handle('getPermissions', tron.getPermissions)
  handle('sendTrx', tron.sendTrx)
  handle('sendToken', tron.sendToken)
  handle('listTokens', tokens.listTokens)
  handle('addToken', tokens.addToken)
  handle('removeToken', tokens.removeToken)
  handle('stake', tron.stake)
  handle('unstake', tron.unstake)
  handle('withdrawUnfrozen', tron.withdrawUnfrozen)
  handle('vote', tron.vote)
  handle('cancelUnstakes', tron.cancelUnstakes)
  handle('delegationInfo', tron.delegationInfo)
  handle('stakeRatios', tron.stakeRatios)
  handle('getMemoFee', multisig.getMemoFee)
  handle('estimateTx', estimateTx)
  handle('rewardInfo', tron.rewardInfo)
  handle('claimRewards', tron.claimRewards)
  handle('liveSet', live.setLive)
  handle('alertsConfigure', alerts.configureAlerts)
  handle('remindersFor', reminders.remindersFor)
  handle('prices', () => prices.getPrices())
  handle('historyQuery', historyCache.historyQuery)
  handle('historySummary', historyCache.historySummary)
  handle('historyAnomalies', historyCache.historyAnomalies)
  handle('counterparties', historyCache.counterparties)
  handle('historyExport', historyCache.historyExport)
  handle('portfolioHistory', portfolio.portfolioHistory)
  handle('accountingPreview', accounting.accountingPreview)
  handle('accountingExport', accounting.accountingExport)
  handle('advice', insights.advice)
  handle('checkup', checkup)
  handle('policyStatus', policies.policyStatus)
  handle('policySave', policies.policySave)
  handle('policyCancelPending', policies.policyCancelPending)
  handle('policyCheck', async (action: any, id: number, args: any[], opts: any) => {
    if (!tron.BUILDERS[action as keyof typeof tron.BUILDERS]) throw new Error(`Unknown action: ${action}`)
    return policies.checkTx(await tron.BUILDERS[action as keyof typeof tron.BUILDERS](tw(), getAddress(id), args ?? [], opts))
  })
  handle('historySync', historyCache.syncHistory)
  handle('historyStop', historyCache.stopHistorySync)
  handle('historyClear', historyCache.clearHistory)
  handle('balanceHistory', historyCache.balanceHistoryCached)
  handle('chainDays', hist.chainDays)
  handle('txReceipt', hist.txReceipt)
  handle('lookupTx', lookupTx)
  handle('inspectTx', multisig.inspectTx)
  handle('getOffline', offlineStatus)
  handle('setOffline', setOffline)
  handle('buildUnsigned', cold.buildUnsigned)
  handle('saveTxFile', cold.saveTxFile)
  handle('openTxFile', cold.openTxFile)
  handle('signTx', multisig.signTx)
  handle('broadcastTx', multisig.broadcastTx)
  handle('inboxList', inbox.inboxList)
  handle('inboxAdd', inbox.inboxAdd)
  handle('inboxRemove', inbox.inboxRemove)
  handle('delegate', tron.delegate)
  handle('undelegate', tron.undelegate)
  handle('updatePermissions', tron.updatePermissions)
  handle('explorerUrl', tron.explorerUrl)
  handle('contractRead', contractReadFresh)
  handle('contractAbi', contractAbi)
  handle('contractCall', tron.contractCall)
  handle('approvals', approvals)
  handle('governance', governance)
  handle('signMessage', messages.signMessage)
  handle('verifyMessage', messages.verifyMessage)
  handle('accountInfo', messages.accountInfo)
  handle('setAccountName', tron.setAccountName)
  handle('activateAccount', tron.activateAccount)
  handle('listContacts', contacts.listContacts)
  handle('saveContact', contacts.saveContact)
  handle('deleteContact', contacts.deleteContact)
  handle('contactsExport', contactsIo.contactsExport)
  handle('contactsImportPick', contactsIo.contactsImportPick)
  handle('contactsImportApply', contactsIo.contactsImportApply)
  handle('recurringList', recurring.recurringList)
  handle('recurringSave', recurring.recurringSave)
  handle('recurringDelete', recurring.recurringDelete)
  handle('recurringSettle', recurring.recurringSettle)
  handle('invoiceList', invoices.invoiceList)
  handle('invoiceSave', invoices.invoiceSave)
  handle('invoiceDelete', invoices.invoiceDelete)
  handle('invoiceAttach', invoices.invoiceAttach)
  handle('invoiceMarkPaid', invoices.invoiceMarkPaid)
  handle('invoiceExport', invoices.invoiceExport)
  handle('checkRecipient', checkRecipient)
  handle('intelConfigure', configureIntel)
  handle('nftCollections', nft.listCollections)
  handle('nftAddCollection', nft.addCollection)
  handle('nftRemoveCollection', nft.removeCollection)
  handle('nftSetIds', nft.setManualIds)
  handle('nftHoldings', nft.holdings)
  handle('nftMetadata', nft.metadata)
  handle('nftImage', nft.image)
  handle('nftConfigure', nft.configureNft)
  handle('sendNft', tron.sendNft)
  handle('rentEnergy', tron.rentEnergy)
  handle('returnEnergy', tron.returnEnergy)
  handle('rentalInfo', rental.rentalInfo)
  handle('historyLabels', historyLabels)

  mark('handlersRegistered')
  setMenu()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', flushStateCache)

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
