import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  IPC_SCHEMAS, IpcValidationError, MAX_DEPTH, arr, obj, optional, str, validateChannel, senderAllowed, guardArgs, address, record, num
} from '../src/main/ipcSchema'

const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const B = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
const TXID = 'a'.repeat(64)
const PW = 'correct horse'
const JSON_TX = JSON.stringify({ txID: TXID, raw_data: {}, raw_data_hex: '0a' })
const call = { contract: B, signature: 'transfer(address,uint256)', values: [A, '1'], callValue: '0', feeLimit: '100' }
const owner = { type: 0, permission_name: 'owner', threshold: 1, keys: [{ address: A, weight: 1 }] }
const active = { type: 2, permission_name: 'active', threshold: 2, operations: '7fff1fc0033e0300000000000000000000000000000000000000000000000000', keys: [{ address: A, weight: 1 }, { address: B, weight: 1 }] }
const filters = { kinds: ['transfer'], direction: 'all', result: 'all', search: '', token: '' }
const anomaly = { dustTrx: 1, largeFactor: 5 }
const policy = { perTxMax: { TRX: '100' }, dailyMax: { [`trc20:${B}`]: '1000.5' }, confirmAbove: {}, allowlistOnly: false, newRecipientHours: 24, coolDownHours: 24 }
const node = { id: '', name: 'my node', network: 'shasta', fullHost: 'https://api.shasta.trongrid.io', apiKey: 'k', apiKeyIn: 'header', apiKeyHeader: 'TRON-PRO-API-KEY' }
const opts = { permissionId: 2, signers: [0, 1], note: 'memo', expireMinutes: 60 }

/** The calls the renderer makes (see mockApi.ts and the components): accepted examples per channel. */
const VALID: Record<string, unknown[][]> = {
  listKeys: [[]], vaultStatus: [[]], vaultCreate: [[PW]], vaultUnlock: [[PW]], vaultLock: [[]], vaultSetAutoLock: [[15]],
  vaultChangePassword: [[PW, 'new password']], listMnemonics: [[]],
  createMnemonic: [['seed', 12], ['seed', 24, 'pass']], importMnemonic: [['seed', 'abandon abandon about'], ['seed', 'abandon about', 'p']],
  deriveNext: [['ab12cd34ef56', 3], ['ab12cd34ef56', 1, 'hd']], deriveAt: [['ab12cd34ef56', 7], ['ab12cd34ef56', 7, 'label']],
  createRandomKey: [['rnd']], importPrivateKey: [['imp', 'a'.repeat(64)], ['imp', '0x' + 'B'.repeat(64)]], addWatchOnly: [['w', A]],
  ledgerStatus: [[]], ledgerList: [[0, 5]], ledgerAdd: [[0, 'ledger']], importKeysFile: [[]], renameKey: [[3, 'new']], setKeyGroup: [[3, 'cold'], [3, '']], renameGroup: [['cold', 'vault']], deleteGroup: [['cold']], deleteKey: [[3]],
  createGroupKeys: [['ab12cd34ef56', 20, 'airdrop-a', 'airdrop-a']], renameKeys: [[[{ id: 3, label: 'drop 01' }]], [[]]], setKeysGroup: [[[3, 4], 'drop'], [[3], '']],
  approveTxSet: [[{ purpose: 'distribute to group drop', items: [{ from: A, to: B, asset: 'trx', amount: '10.5' }, { from: A, to: B, asset: 'shasta:trc20:' + B, amount: '3' }] }]], revokeTxSet: [['AbC-12_x']],
  revealPrivateKey: [[3, PW]], revealMnemonic: [['ab12cd34ef56', PW]],
  backupExport: [[{ mnemonicIds: ['ab12cd34ef56'], keyIds: [1, 2], contacts: true, recurring: true, nodes: true, nodeKeys: false, policies: true }, PW, 'backup pw']], backupCounts: [[]], backupPick: [[]],
  backupPreview: [['bp']], backupRestore: [['bp', PW], ['bp', PW, { wallet: true, nodes: true, nodeKeys: true }]],
  listNodes: [[]], saveNode: [[node], [{ ...node, id: 'u-1', builtin: false, apiKeyIn: 'url' }]], deleteNode: [['u-1']],
  selectNode: [['shasta', 'trongrid-shasta']], testNode: [[node]], checkNode: [['u-1']], getNetwork: [[]], setNetwork: [['nile']],
  balances: [[A], ['T typed so far'], [A, false, 'high']], stateCache: [[]], listSRs: [[]], srRewards: [[], [true]], getPermissions: [[A]], delegationInfo: [[A]], stakeRatios: [[A]], getMemoFee: [[]],
  rewardInfo: [[A]], prices: [[]], txReceipt: [[TXID]], lookupTx: [[TXID], ['https://shasta.tronscan.org/#/transaction/' + TXID]],
  explorerUrl: [[TXID], ['']],
  contractRead: [[call, A], [call, A, 'uint256,string', [{ name: 'a', type: 'tuple', components: [{ name: 'b', type: 'uint256' }] }]]],
  contractAbi: [[B], [B, true]], approvals: [[A], [A, [{ token: B, spender: A }], true]], governance: [[A], [A, true]],
  accountInfo: [[A]], checkup: [[], [true]], advice: [[A]],
  checkRecipient: [[A, B, 'trx'], [A, 'not an address yet', 'token', B]], getOffline: [[]], diagnostics: [[]], resetDiagnostics: [[]],
  listTokens: [[]], addToken: [['shasta', B], ['shasta', '1000655']], removeToken: [['shasta:trc20:' + B]],
  nftCollections: [[]], nftAddCollection: [[B]], nftRemoveCollection: [['nile', B]], nftSetIds: [[B, ['1', '22']]],
  nftHoldings: [[A], [A, true]], nftMetadata: [[B, '12', false]], nftImage: [['data:image/png;base64,AAAA']],
  nftConfigure: [[{ loadImages: false, indexer: true, ipfsGateway: 'https://ipfs.io/ipfs/' }]],
  historyQuery: [[A, { days: 30, filters, page: 0, pageSize: 50, tokens: [{ contract: B, balance: null }, { contract: '1000655', balance: 12.5 }], anomaly }]],
  historySummary: [[A, 30], [A, 1000]],
  historyAnomalies: [[A, 30], [A, 30, anomaly]], counterparties: [[A, { days: 0, by: 'count', limit: 25 }], [A, { days: 90, by: 'usdt', limit: 100 }]], historyExport: [[A, { days: 30, filters, anomaly }], [A, { days: 30, filters }]],
  portfolioHistory: [['90d', true]],
  accountingPreview: [[A, { from: '2025-01-01', to: '2025-12-31' }]], accountingExport: [[A, { from: '2025-01-01', to: '2025-12-31' }]],
  historySync: [[A], [A, { allReceipts: true }]], historyStop: [[A]], historyClear: [[A]], balanceHistory: [[A, 30]], chainDays: [[A, 30]], historyLabels: [[[A, B]]],
  liveSet: [[true, [A, B]], [false, []]], alertsConfigure: [[{ rules: { dust: false, sweep: true }, quiet: false }]],
  remindersFor: [[[A], true], [[A]]], intelConfigure: [[{ publicLabels: true }]],
  policyStatus: [[A]], policySave: [[A, policy, PW]], policyCancelPending: [[A]],
  policyCheck: [['sendTrx', 0, [B, 1.5], undefined], ['sendToken', 1, ['shasta:trc20:' + B, A, '12.5'], opts]],
  listContacts: [[]],
  saveContact: [[{ label: 'bob', address: B, network: 'any', note: '', tags: ['cex'] }], [{ id: 'c1', label: 'bob', address: B, network: 'shasta', note: 'x' }]],
  deleteContact: [['c1']], contactsExport: [['csv'], ['json']], contactsImportPick: [[]], contactsImportApply: [[[0, 2, 5]]],
  recurringList: [[]],
  recurringSave: [
    [{ label: 'rent', network: 'shasta', from: A, to: B, token: 'trx', amount: '10', memo: '', schedule: { type: 'monthly', day: 1 }, startDate: '2026-01-01' }],
    [{ id: 'r1', label: 'rent', network: 'shasta', from: A, to: B, token: B, amount: '10.5', memo: 'm', schedule: { type: 'every', days: 14, anchor: '2026-01-01' }, startDate: '2026-01-01' }],
    [{ label: 'w', network: 'nile', from: A, to: B, token: '1000655', amount: '1', memo: '', schedule: { type: 'weekly', weekday: 3 }, startDate: '2026-01-01' }]
  ],
  recurringDelete: [['r1']], recurringSettle: [['r1', '2026-02-01', 'paid']],
  autoSweepState: [[]],
  autoSweepSave: [[{
    network: 'shasta', group: 'deposits', destination: A, assets: ['trx', 'shasta:trc20:usdt'], min: { trx: '1', 'shasta:trc20:usdt': '0.5' },
    settleSec: 120, gas: 'zero-trx', payerId: 1, lend: true, waitTimeoutMin: 60, onTimeout: 'alert',
    caps: { topupTrx: 200, activations: 20, lendTrx: 20000 }, scanMin: 5
  }]],
  autoSweepDelete: [['shasta:deposits']], autoSweepArm: [['shasta:my group']], autoSweepDisarm: [['shasta:deposits']],
  autoSweepScan: [['shasta:deposits']], autoSweepReclaim: [['shasta:deposits']],
  invoiceList: [[]], invoiceExport: [[]], invoiceDelete: [['inv_1']], invoiceMarkPaid: [['inv_1', true]],
  invoiceAttach: [['inv_1', 'a'.repeat(64), true]],
  invoiceSave: [[{ label: 'order', network: 'shasta', address: A, token: 'trx', amount: '12.5', memo: 'INV-1', expireMinutes: 60 }]],
  sendTrx: [[0, B, 1.5], [0, B, 1, opts]], sendToken: [[0, 'shasta:trc20:' + B, A, '12.5', opts]],
  stake: [[0, 100, 'ENERGY']], unstake: [[0, 5.5, 'BANDWIDTH', opts]], withdrawUnfrozen: [[0], [0, opts]], cancelUnstakes: [[0]], claimRewards: [[0, opts]],
  delegate: [[0, B, 10, 'ENERGY', 0], [0, B, 10, 'ENERGY', 28800, opts]], undelegate: [[0, B, 10, 'ENERGY']],
  vote: [[0, { [A]: 10, [B]: 20 }, opts]], updatePermissions: [[0, owner, [active], opts]], contractCall: [[0, call, opts]],
  rentEnergy: [[0, B, '10000000', 7, opts]], returnEnergy: [[0, B, '10000000', opts]], rentalInfo: [[A], [A, [B]]],
  sendNft: [[0, B, A, '42', opts]], setAccountName: [[0, 'my name']], activateAccount: [[0, B]],
  signMessage: [[0, 'hello']], verifyMessage: [['hello', '0x' + 'a'.repeat(130)], ['hello', '0x' + 'a'.repeat(130), A]],
  signTx: [[JSON_TX, [0, 1]]], broadcastTx: [[JSON_TX]], inspectTx: [[JSON_TX]],
  estimateTx: [['sendTrx', 0, [B, 1.5]], ['sendToken', 0, ['shasta:trc20:' + B, A, '1'], opts], ['stake', 0, [100, 'ENERGY']], ['unstake', 0, [1, 'BANDWIDTH']],
    ['withdrawUnfrozen', 0, []], ['cancelUnstakes', 0, []], ['delegate', 0, [B, 1, 'ENERGY', 0]], ['undelegate', 0, [B, 1, 'ENERGY']], ['vote', 0, [{ [A]: 1 }]],
    ['claimRewards', 0, []], ['updatePermissions', 0, [owner, [active]]], ['contractCall', 0, [call]], ['setAccountName', 0, ['n']],
    ['activateAccount', 0, [B]], ['sendNft', 0, [B, A, '1']], ['rentEnergy', 0, [B, '10000000', 7]], ['returnEnergy', 0, [B, '10000000']]],
  buildUnsigned: [['sendTrx', 0, [B, 1], opts, 'label'], ['sendToken', 0, ['1000655', B, '1'], undefined, 'label']],
  saveTxFile: [['tx.json', JSON_TX]], openTxFile: [[]], setOffline: [[true]], inboxList: [[], [true]],
  inboxAdd: [[JSON_TX, 'run'], [JSON_TX, 'envelope', 'label']], inboxRemove: [[TXID]]
}

const idx = readFileSync('src/main/index.ts', 'utf8')
const preload = readFileSync('src/preload/index.ts', 'utf8')
const handled = [...idx.matchAll(/^\s*handle\('([A-Za-z]+)'/gm)].map((m) => m[1])
const preloadChannels = [...preload.slice(preload.indexOf('const channels'), preload.indexOf('const api')).matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1])

describe('channel coverage', () => {
  it('every handle() in index.ts has a schema, and every schema a handler', () => {
    expect(handled.length).toBeGreaterThan(100)
    expect(handled.filter((c) => !IPC_SCHEMAS[c])).toEqual([])
    expect(Object.keys(IPC_SCHEMAS).filter((c) => !handled.includes(c))).toEqual([])
  })
  it('the preload list, the handlers and the schemas are the same set', () => {
    expect([...preloadChannels].sort()).toEqual([...handled].sort())
  })
  it('every channel has a valid example here', () => {
    expect(Object.keys(IPC_SCHEMAS).filter((c) => !VALID[c])).toEqual([])
  })
})

describe('accepts the real call shapes', () => {
  for (const [ch, calls] of Object.entries(VALID)) {
    it(ch, () => {
      for (const args of calls) expect(() => validateChannel(ch, args), JSON.stringify(args).slice(0, 120)).not.toThrow()
    })
  }
  it('returns the cleaned arguments (unchanged for valid input)', () => {
    expect(validateChannel('sendTrx', [0, B, 1.5, opts])).toEqual([0, B, 1.5, opts])
    expect(validateChannel('sendTrx', [0, B, 1.5])).toEqual([0, B, 1.5, undefined])
    expect(validateChannel('sendTrx', [0, B, 1.5, null])[3]).toBeUndefined()
  })
})

describe('rejects junk', () => {
  it('extra arguments reject on every channel', () => {
    for (const [ch, schemas] of Object.entries(IPC_SCHEMAS)) {
      const extra = Array.from({ length: schemas.length + 1 }, () => 'x')
      expect(() => validateChannel(ch, extra), ch).toThrow(IpcValidationError)
    }
  })
  it('a typed position never takes an object, list, boolean, NaN or a huge string of another type', () => {
    const junk: unknown[] = [{ a: 1 }, ['x'], true, NaN, Infinity, 'x'.repeat(3_000_000)]
    for (const [ch, schemas] of Object.entries(IPC_SCHEMAS)) {
      const good = VALID[ch][0]
      for (let i = 0; i < Math.min(good.length, schemas.length); i++) {
        for (const bad of junk) {
          // only reject-expected when the example value is not already of that kind
          if (typeof bad === typeof good[i] && Array.isArray(bad) === Array.isArray(good[i])) continue
          const args = [...good]
          args[i] = bad
          expect(() => validateChannel(ch, args), `${ch} arg${i}`).toThrow(IpcValidationError)
        }
      }
    }
  })
  it('rejects an oversized string in a free text field', () => {
    expect(() => validateChannel('renameKey', [1, 'x'.repeat(201)])).toThrow(/longer than/)
    expect(() => validateChannel('sendTrx', [0, B, 1, { note: 'x'.repeat(2001) }])).toThrow(IpcValidationError)
    expect(() => validateChannel('inspectTx', ['x'.repeat(2_600_000)])).toThrow(IpcValidationError)
  })
  it('rejects bad formats', () => {
    expect(() => validateChannel('getPermissions', ['T123'])).toThrow(/TRON address/)
    expect(() => validateChannel('getPermissions', [A + '0'])).toThrow(IpcValidationError)
    expect(() => validateChannel('txReceipt', ['zz'.repeat(32)])).toThrow(IpcValidationError)
    expect(() => validateChannel('sendToken', [0, 't', A, '1e3'])).toThrow(IpcValidationError)
    expect(() => validateChannel('sendToken', [0, 't', A, '-1'])).toThrow(IpcValidationError)
    expect(() => validateChannel('sendTrx', [0, B, -1])).toThrow(IpcValidationError)
    expect(() => validateChannel('sendTrx', [0, B, 2e12])).toThrow(IpcValidationError)
    expect(() => validateChannel('sendTrx', [-1, B, 1])).toThrow(IpcValidationError)
    expect(() => validateChannel('sendTrx', [1.5, B, 1])).toThrow(IpcValidationError)
    expect(() => validateChannel('stake', [0, 1, 'CPU'])).toThrow(IpcValidationError)
    expect(() => validateChannel('setNetwork', ['ethereum'])).toThrow(IpcValidationError)
    expect(() => validateChannel('importPrivateKey', ['x', 'abc'])).toThrow(IpcValidationError)
    expect(() => validateChannel('sendTrx', [0, B, 1, { permissionId: 1, evil: true }])).toThrow(/unknown field/)
    expect(() => validateChannel('sendTrx', [0, B, 1, { expireMinutes: 100_000 }])).toThrow(IpcValidationError)
    expect(() => validateChannel('recurringSettle', ['r', '2026-1-1', 'paid'])).toThrow(IpcValidationError)
    expect(() => validateChannel('createMnemonic', ['n', 13])).toThrow(IpcValidationError)
  })
  it('validates per-action args of estimateTx / policyCheck / buildUnsigned', () => {
    expect(() => validateChannel('estimateTx', ['nope', 0, []])).toThrow(IpcValidationError)
    expect(() => validateChannel('estimateTx', ['sendTrx', 0, [B]])).toThrow(IpcValidationError)
    expect(() => validateChannel('estimateTx', ['sendTrx', 0, [B, 1, 'extra']])).toThrow(IpcValidationError)
    expect(() => validateChannel('estimateTx', ['sendTrx', 0, 'x'])).toThrow(IpcValidationError)
    expect(() => validateChannel('policyCheck', ['stake', 0, ['x', 'ENERGY']])).toThrow(IpcValidationError)
    expect(() => validateChannel('buildUnsigned', ['sendTrx', 0, [B, 'one'], undefined, 'l'])).toThrow(IpcValidationError)
  })
  it('rejects too many votes and bad vote keys', () => {
    const many = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [A.slice(0, 30) + String(1000 + i), 1]))
    expect(() => validateChannel('vote', [0, many])).toThrow(IpcValidationError)
    expect(() => validateChannel('vote', [0, { notanaddress: 1 }])).toThrow(IpcValidationError)
  })
})

describe('prototype pollution and odd objects', () => {
  it('rejects __proto__ / constructor / prototype keys at any depth', () => {
    const evil = JSON.parse('{"__proto__": {"polluted": true}}')
    expect(() => validateChannel('sendTrx', [0, B, 1, evil])).toThrow(/forbidden key/)
    expect(() => validateChannel('vote', [0, JSON.parse(`{"__proto__": 1, "${A}": 1}`)])).toThrow(/forbidden key/)
    expect(() => validateChannel('saveContact', [{ label: 'x', address: B, network: 'any', note: '', constructor: { prototype: {} } }])).toThrow(IpcValidationError)
    expect(() => validateChannel('updatePermissions', [0, { ...owner, keys: [JSON.parse('{"prototype": 1}')] }, []])).toThrow(IpcValidationError)
    expect(({} as any).polluted).toBeUndefined()
  })
  it('rejects non-plain objects, nesting bombs and huge lists', () => {
    expect(() => guardArgs([new Date()])).toThrow(/plain object/)
    expect(() => guardArgs([new Map()])).toThrow(IpcValidationError)
    let deep: unknown = 1
    for (let i = 0; i < MAX_DEPTH + 2; i++) deep = [deep]
    expect(() => guardArgs([deep])).toThrow(/deeply/)
    expect(() => guardArgs([() => 1])).toThrow(IpcValidationError)
    expect(() => validateChannel('liveSet', [true, Array(501).fill(A)])).toThrow(IpcValidationError)
    expect(() => guardArgs([Array.from({ length: 60_000 }, () => 1)])).toThrow(/too many/)
  })
  it('anomaly params from localStorage: unknown keys are dropped, not fatal', () => {
    expect(validateChannel('historyAnomalies', [A, 30, { dustTrx: 2, oldKey: 1 }])[2]).toEqual({ dustTrx: 2 })
  })
  it('obj builds a fresh object from known keys only', () => {
    const s = obj({ a: str(), b: optional(num()) })
    const input = { a: 'x' }
    const out = s(input, 'v')
    expect(out).toEqual({ a: 'x' })
    expect(out).not.toBe(input)
    expect(() => s({ a: 'x', c: 1 }, 'v')).toThrow(/unknown field/)
    expect(() => s([], 'v')).toThrow(IpcValidationError)
  })
  it('messages never echo the value (passwords, keys)', () => {
    try {
      validateChannel('importPrivateKey', ['x', 'SECRET-NOT-A-KEY'])
      expect.unreachable()
    } catch (e: any) {
      expect(e.message).not.toContain('SECRET')
    }
    expect(() => arr(str())('nope', 'p')).toThrow(IpcValidationError)
    expect(() => record(address, num())({ x: 1 }, 'p')).toThrow(IpcValidationError)
  })
})

describe('senderAllowed', () => {
  it('dev: only the dev server origin, main frame', () => {
    expect(senderAllowed('http://localhost:5173/', true, 'http://localhost:5173')).toBe(true)
    expect(senderAllowed('http://localhost:5173/#/x', true, 'http://localhost:5173')).toBe(true)
    expect(senderAllowed('http://localhost:5173/', false, 'http://localhost:5173')).toBe(false)
    expect(senderAllowed('https://evil.example/', true, 'http://localhost:5173')).toBe(false)
    expect(senderAllowed('http://localhost:5174/', true, 'http://localhost:5173')).toBe(false)
    expect(senderAllowed(undefined, true, 'http://localhost:5173')).toBe(false)
  })
  it('packaged: only file:// main frames', () => {
    expect(senderAllowed('file:///app/out/renderer/index.html', true, undefined)).toBe(true)
    expect(senderAllowed('https://evil.example/', true, undefined)).toBe(false)
    expect(senderAllowed('not a url', true, undefined)).toBe(false)
  })
})
