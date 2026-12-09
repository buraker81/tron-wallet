import { describe, expect, it } from 'vitest'
import {
  checkLiveActivity,
  freshAlerts,
  isRuleOn,
  noteArrival,
  notifiable,
  notificationText,
  type LiveAlertContext,
  type LiveAlertSettings
} from '../src/shared/liveAlerts'
import type { LiveActivity } from '../src/shared/types'

const ME = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const FRIEND = 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL'
// same first 3 / last 4 characters as FRIEND
const FAKE = 'TNPe' + 'X'.repeat(26) + 'YqeL'
const STRANGER = 'TGNzrfuE14gMxBNwNVdzwFaMLHbm16rrKd'

const base = (p: Partial<LiveActivity>): LiveActivity => ({
  network: 'mainnet',
  block: 1,
  time: 1_000_000,
  txid: 'tx1',
  type: 'Transfer',
  address: ME,
  direction: 'in',
  counterparty: STRANGER,
  amount: 10,
  unit: 'trx',
  result: 'SUCCESS',
  owner: STRANGER,
  ...p
})

const ctx = (p: Partial<LiveAlertContext> = {}): LiveAlertContext => ({
  own: [ME],
  contacts: [FRIEND],
  pastRecipients: [],
  historyKnown: true,
  medians: {},
  recentIn: [],
  sentByApp: () => false,
  ...p
})

const rules = (a: LiveActivity, c = ctx()) => checkLiveActivity(a, c).map((x) => x.rule)

describe('lookalike', () => {
  it('fixture has a real lookalike of the contact', () => {
    expect(FAKE.length).toBe(FRIEND.length)
  })

  it('flags an incoming tx from a lookalike of a contact', () => {
    const [a] = checkLiveActivity(base({ counterparty: FAKE, owner: FAKE, amount: 0.000001 }), ctx())
    expect(a.rule).toBe('poisoning')
    expect(a.severity).toBe('high')
    expect(a.message).toContain(FRIEND)
  })

  it('does not flag the real contact or an unrelated address', () => {
    expect(rules(base({ counterparty: FRIEND, owner: FRIEND }))).toEqual([])
    expect(rules(base({ amount: 5 }))).toEqual([])
  })

  it('uses past recipients as trusted addresses', () => {
    expect(rules(base({ counterparty: FAKE, owner: FAKE, amount: 5 }), ctx({ contacts: [], pastRecipients: [FRIEND] }))).toContain('poisoning')
  })
})

describe('zero-value', () => {
  it('flags a zero token transfer started by someone else', () => {
    const a = base({ type: 'TriggerSmart', amount: undefined, unit: undefined, zero: true })
    expect(rules(a)).toEqual(['zero-value'])
  })

  it('ignores a zero transfer the address started itself', () => {
    expect(rules(base({ zero: true, owner: ME, direction: 'out' }), ctx({ sentByApp: () => true }))).toEqual([])
  })
})

describe('dust', () => {
  it('flags tiny incoming TRX from a stranger', () => {
    expect(rules(base({ amount: 0.000001 }))).toEqual(['dust'])
    expect(rules(base({ amount: 0.05, unit: 'usdt' }))).toEqual(['dust'])
  })

  it('does not flag normal amounts, trusted senders, or an unsynced history', () => {
    expect(rules(base({ amount: 1.5 }))).toEqual([])
    expect(rules(base({ amount: 0.01, counterparty: FRIEND, owner: FRIEND }))).toEqual([])
    expect(rules(base({ amount: 0.01 }), ctx({ historyKnown: false }))).toEqual([])
    expect(rules(base({ amount: 0.01, counterparty: ME, owner: ME }), ctx())).toEqual([])
  })

  it('skips failed txs', () => {
    expect(rules(base({ amount: 0.01, result: 'REVERT' }))).toEqual([])
  })
})

describe('external-out', () => {
  const out = (p: Partial<LiveActivity> = {}) =>
    base({ direction: 'out', owner: ME, counterparty: FRIEND, amount: 50, ...p })

  it('flags a send the app did not broadcast', () => {
    const [a] = checkLiveActivity(out(), ctx())
    expect(a.rule).toBe('external-out')
    expect(a.severity).toBe('high')
    expect(a.key).toBe(`tx1:${ME}:external-out`)
  })

  it('is quiet for txs this app sent', () => {
    expect(rules(out(), ctx({ sentByApp: (t) => t === 'tx1' }))).toEqual([])
  })

  it('also covers txs without an amount, e.g. a permission update', () => {
    const [a] = checkLiveActivity(out({ type: 'AccountPermissionUpdate', amount: undefined, unit: undefined, counterparty: undefined }), ctx())
    expect(a.message).toContain('permissions')
  })

  it('does not fire for a tx someone else started', () => {
    expect(rules(base({ direction: 'out', owner: STRANGER, amount: 5 }))).toEqual([])
  })
})

describe('large-out', () => {
  const sent = (p: Partial<LiveActivity> = {}) => base({ direction: 'out', owner: ME, counterparty: FRIEND, amount: 5000, ...p })
  const c = (p: Partial<LiveAlertContext> = {}) =>
    ctx({ sentByApp: () => true, medians: { trx: { median: 100, count: 10 } }, ...p })

  it('flags an outflow far above the median', () => {
    const [a] = checkLiveActivity(sent(), c())
    expect(a.rule).toBe('large-out')
    expect(a.severity).toBe('medium')
  })

  it('is high for a new recipient', () => {
    const [a] = checkLiveActivity(sent({ counterparty: STRANGER }), c())
    expect(a.severity).toBe('high')
    expect(a.message).toContain('new address')
  })

  it('needs enough history and a big enough amount', () => {
    expect(rules(sent(), c({ medians: { trx: { median: 100, count: 2 } } }))).toEqual([])
    expect(rules(sent({ amount: 400 }), c())).toEqual([])
    expect(rules(sent({ amount: 60 }), c())).toEqual([])
  })
})

describe('sweep', () => {
  it('flags funds leaving soon after arriving at a stranger', () => {
    const c = ctx({ sentByApp: () => true })
    noteArrival(c.recentIn, base({ amount: 200, time: 1_000_000 }))
    const out = base({ direction: 'out', owner: ME, counterparty: STRANGER, amount: 199, time: 1_030_000, txid: 'tx2' })
    expect(rules(out, c)).toContain('sweep')
  })

  it('ignores slow moves, own destinations and small shares', () => {
    const c = ctx({ sentByApp: () => true })
    noteArrival(c.recentIn, base({ amount: 200, time: 1_000_000 }))
    expect(rules(base({ direction: 'out', owner: ME, counterparty: STRANGER, amount: 199, time: 1_500_000 }), c)).not.toContain('sweep')
    expect(rules(base({ direction: 'out', owner: ME, counterparty: FRIEND, amount: 199, time: 1_030_000 }), c)).not.toContain('sweep')
    expect(rules(base({ direction: 'out', owner: ME, counterparty: STRANGER, amount: 50, time: 1_030_000 }), c)).not.toContain('sweep')
  })

  it('noteArrival drops old arrivals and ignores failed / self-started txs', () => {
    const list: LiveAlertContext['recentIn'] = []
    noteArrival(list, base({ time: 1_000_000 }))
    noteArrival(list, base({ time: 1_000_500, result: 'REVERT' }))
    noteArrival(list, base({ time: 1_000_600, owner: ME }))
    expect(list).toHaveLength(1)
    noteArrival(list, base({ time: 2_000_000, amount: 0 }))
    expect(list).toHaveLength(0)
  })
})

describe('settings, dedupe, notifications', () => {
  const alerts = checkLiveActivity(base({ counterparty: FAKE, owner: FAKE, amount: 5 }), ctx())
  const on: LiveAlertSettings = { rules: {}, quiet: false }

  it('rules default to on and can be switched off', () => {
    expect(isRuleOn(on, 'dust')).toBe(true)
    expect(isRuleOn({ rules: { dust: false }, quiet: false }, 'dust')).toBe(false)
  })

  it('freshAlerts drops disabled rules and repeats', () => {
    const seen = new Set<string>()
    expect(freshAlerts(alerts, { rules: { poisoning: false }, quiet: false }, seen)).toEqual([])
    expect(freshAlerts(alerts, on, seen).map((x) => x.rule)).toContain('poisoning')
    expect(freshAlerts(alerts, on, seen)).toEqual([])
  })

  it('freshAlerts bounds the seen set', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 10; i++) freshAlerts([{ ...alerts[0], key: `k${i}` }], on, seen, 5)
    expect(seen.size).toBe(5)
    expect(seen.has('k9')).toBe(true)
    expect(seen.has('k0')).toBe(false)
  })

  it('quiet mode notifies nothing; focus keeps only high', () => {
    const low = checkLiveActivity(base({ amount: 0.000001 }), ctx())
    expect(low[0].severity).toBe('low')
    expect(notifiable(alerts, { rules: {}, quiet: true }, false)).toEqual([])
    expect(notifiable([...alerts, ...low], on, false)).toHaveLength(alerts.length + low.length)
    expect(notifiable([...alerts, ...low], on, true)).toHaveLength(alerts.length)
  })

  it('notification text summarises several alerts', () => {
    expect(notificationText(alerts).title).toContain('high alert')
    expect(notificationText([...alerts, ...alerts]).title).toContain('2 alerts')
  })
})

describe('fake-token', () => {
  const listed = [{ contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', symbol: 'USDT' }]
  it('flags a listed symbol from another contract', () => {
    const a = base({ type: 'USDT transfer', unit: 'usdt', tokenContract: 'TFakeContract1111111111111111111111' })
    expect(rules(a, ctx({ listed, tokenSymbol: 'usdt' }))).toContain('fake-token')
  })
  it('does not flag the real contract or other symbols', () => {
    expect(rules(base({ tokenContract: listed[0].contract }), ctx({ listed, tokenSymbol: 'USDT' }))).not.toContain('fake-token')
    expect(rules(base({ tokenContract: 'TOther' }), ctx({ listed, tokenSymbol: 'MEME' }))).not.toContain('fake-token')
  })
})

describe('watch-only addresses', () => {
  it("no external-out alert for a watch-only address's own sends", () => {
    const out = base({ direction: 'out', owner: ME, counterparty: FRIEND, amount: 50 })
    expect(rules(out, ctx({ watchOnly: true }))).not.toContain('external-out')
  })
  it('a watch-only counterparty is not trusted: dust from it is flagged', () => {
    const dust = base({ counterparty: STRANGER, owner: STRANGER, amount: 0.000001 })
    // STRANGER is watched, but `own` only holds signable keys
    expect(rules(dust, ctx({ own: [ME] }))).toContain('dust')
  })
})
