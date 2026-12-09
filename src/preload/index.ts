import { contextBridge, ipcRenderer } from 'electron'

const channels = [
  'listKeys', 'vaultStatus', 'vaultCreate', 'vaultUnlock', 'vaultLock', 'vaultChangePassword',
  'listMnemonics', 'createMnemonic', 'importMnemonic', 'deriveNext', 'deriveAt', 'createRandomKey',
  'importPrivateKey', 'addWatchOnly', 'importKeysFile', 'renameKey', 'deleteKey',
  'revealPrivateKey', 'revealMnemonic',
  'listNodes', 'saveNode', 'deleteNode', 'selectNode', 'testNode', 'checkNode',
  'getNetwork', 'setNetwork', 'balances', 'listSRs', 'srRewards', 'getPermissions',
  'sendTrx', 'sendToken', 'listTokens', 'addToken', 'removeToken', 'stake', 'unstake', 'withdrawUnfrozen', 'vote', 'cancelUnstakes', 'delegationInfo', 'getMemoFee', 'estimateTx', 'rewardInfo', 'claimRewards', 'liveSet', 'alertsConfigure', 'prices', 'historyQuery', 'historyAnomalies', 'historyExport', 'advice', 'historySync', 'historyStop', 'historyClear', 'balanceHistory', 'txReceipt', 'inspectTx', 'getOffline', 'setOffline', 'buildUnsigned', 'saveTxFile', 'openTxFile', 'signTx', 'broadcastTx', 'inboxList', 'inboxAdd', 'inboxRemove', 'delegate', 'undelegate',
  'updatePermissions', 'explorerUrl', 'contractRead', 'contractCall', 'contractAbi', 'approvals',
  'listContacts', 'saveContact', 'deleteContact', 'checkRecipient', 'intelConfigure',
  'pqStatus', 'pqAudit', 'pqGenerateRecipient', 'pqSaveText', 'pqExportBackup', 'pqPickBackup', 'pqTestBackup',
  'pqRestoreBackup', 'pqCreateCommitment', 'pqGetCommitment', 'pqDeleteCommitment', 'pqExportCommitment',
  'pqVerifyCommitment', 'pqVerifyCommitmentFile'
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

contextBridge.exposeInMainWorld('api', api)
