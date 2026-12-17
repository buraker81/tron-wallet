import { contextBridge, ipcRenderer } from 'electron'

const channels = [
  'listKeys', 'vaultStatus', 'vaultCreate', 'vaultUnlock', 'vaultLock', 'vaultSetAutoLock', 'vaultChangePassword',
  'listMnemonics', 'createMnemonic', 'importMnemonic', 'deriveNext', 'deriveAt', 'createRandomKey',
  'importPrivateKey', 'addWatchOnly', 'ledgerStatus', 'ledgerList', 'ledgerAdd', 'importKeysFile', 'renameKey', 'setKeyGroup', 'renameGroup', 'deleteGroup', 'createGroupKeys', 'renameKeys', 'setKeysGroup', 'approveTxSet', 'revokeTxSet', 'deleteKey',
  'revealPrivateKey', 'revealMnemonic', 'backupExport', 'backupCounts', 'backupPick', 'backupPreview', 'backupRestore',
  'listNodes', 'saveNode', 'deleteNode', 'selectNode', 'testNode', 'checkNode',
  'getNetwork', 'setNetwork', 'balances', 'stateCache', 'listSRs', 'srRewards', 'getPermissions',
  'sendTrx', 'sendToken', 'listTokens', 'addToken', 'removeToken', 'stake', 'unstake', 'withdrawUnfrozen', 'vote', 'cancelUnstakes', 'delegationInfo', 'stakeRatios', 'getMemoFee', 'estimateTx', 'rewardInfo', 'claimRewards', 'liveSet', 'alertsConfigure', 'remindersFor', 'prices', 'historyQuery', 'historySummary', 'historyAnomalies', 'counterparties', 'historyExport', 'portfolioHistory', 'accountingPreview', 'accountingExport', 'advice', 'historySync', 'historyStop', 'historyClear', 'balanceHistory', 'chainDays', 'txReceipt', 'inspectTx', 'getOffline', 'diagnostics', 'resetDiagnostics', 'setOffline', 'buildUnsigned', 'saveTxFile', 'openTxFile', 'signTx', 'broadcastTx', 'inboxList', 'inboxAdd', 'inboxRemove', 'delegate', 'undelegate',
  'updatePermissions', 'explorerUrl', 'contractRead', 'contractCall', 'contractAbi', 'approvals', 'governance', 'checkup', 'policyStatus', 'policySave', 'policyCancelPending', 'policyCheck', 'signMessage', 'verifyMessage', 'accountInfo', 'lookupTx', 'setAccountName', 'activateAccount',
  'listContacts', 'saveContact', 'deleteContact', 'contactsExport', 'contactsImportPick', 'contactsImportApply', 'recurringList', 'recurringSave', 'recurringDelete', 'recurringSettle', 'autoSweepState', 'autoSweepSave', 'autoSweepDelete', 'autoSweepArm', 'autoSweepDisarm', 'autoSweepScan', 'autoSweepReclaim', 'checkRecipient', 'intelConfigure', 'historyLabels',
  'invoiceList', 'invoiceSave', 'invoiceDelete', 'invoiceAttach', 'invoiceMarkPaid', 'invoiceExport',
  'nftCollections', 'nftAddCollection', 'nftRemoveCollection', 'nftSetIds', 'nftHoldings', 'nftMetadata', 'nftImage', 'nftConfigure', 'sendNft', 'rentEnergy', 'returnEnergy', 'rentalInfo',
]

const api: Record<string, (...args: any[]) => unknown> = {}
for (const ch of channels) {
  api[ch] = async (...args) => {
    const res = await ipcRenderer.invoke(ch, ...args)
    if (!res.ok) throw new Error(res.error)
    return res.data
  }
}

api.onVaultChanged = (cb: () => void) => {
  const listener = () => cb()
  ipcRenderer.on('vault-changed', listener)
  return () => ipcRenderer.removeListener('vault-changed', listener)
}

api.onHistoryProgress = (cb: (p: unknown) => void) => {
  const listener = (_e: unknown, p: unknown) => cb(p)
  ipcRenderer.on('history-progress', listener)
  return () => ipcRenderer.removeListener('history-progress', listener)
}

const subscribe = (channel: string) => (cb: (p: unknown) => void) => {
  const listener = (_e: unknown, p: unknown) => cb(p)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}
api.onLiveStatus = subscribe('live-status')
api.onLiveActivity = subscribe('live-activity')
api.onLiveGap = subscribe('live-gap')
api.onLiveAlert = subscribe('live-alert')
api.onLiveAlertOpen = subscribe('live-alert-open')
api.onLedgerPrompt = subscribe('ledger-prompt')
api.onHistoryEngine = subscribe('history-engine')
api.onAutoSweep = subscribe('autosweep-status')

contextBridge.exposeInMainWorld('api', api)
