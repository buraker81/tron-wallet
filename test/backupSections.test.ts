/** W41: optional backup sections (ADR 0023). Each "machine" is a fresh module graph with its own data files. */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'backup-sections-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const VPW = 'vault password 1'
const BPW = 'backup password long'
const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const B = 'TT2RHcg9JRU3LFx8sPukc9UizBYF8D44U2'
const C = 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7'
const PK = '0123456789abcdef'.repeat(4)
const KEY = 'secret-api-key-123'

let n = 0
async function machine() {
  const dir = join(root, `m${++n}`)
  mkdirSync(dir)
  for (const [k, f] of Object.entries({
    KEYS_FILE: 'keys.json', CONTACTS_FILE: 'contacts.json', RECURRING_FILE: 'recurring.json', INVOICES_FILE: 'invoices.json',
    NFTS_FILE: 'nfts.json', TOKENS_FILE: 'tokens.json', NODES_FILE: 'nodes.json'
  })) process.env[k] = join(dir, f)
  vi.resetModules()
  const vault = await import('../src/main/vault')
  vault.initVault(() => join(dir, 'vault.json'), () => {})
  await vault.create(VPW)
  vault.importPrivateKey('imp', PK) // something in the wallet part
  return {
    vault,
    core: await import('../src/main/backupCore'),
    recurring: await import('../src/main/recurring'),
    invoices: await import('../src/main/invoices'),
    nft: await import('../src/main/nft'),
    tokens: await import('../src/main/tokens'),
    nodes: await import('../src/main/nodes'),
    policies: await import('../src/main/policies'),
    pol: await import('../src/shared/policies')
  }
}
type M = Awaited<ReturnType<typeof machine>>

const template = (id: string) => ({
  id, label: 'rent', network: 'shasta', from: A, to: B, token: 'trx', amount: '10', memo: '',
  schedule: { type: 'monthly', day: 1 }, startDate: '2026-01-01', createdAt: 1, settled: { '2026-02-01': { kind: 'skipped', at: 5 } }
})
const invoice = (id: string) => ({
  id, label: 'order 1', network: 'shasta', address: A, token: 'trx', decimals: 6, symbol: 'TRX', amount: '5', memo: 'ref',
  createdAt: 1, expiresAt: 0, attached: []
})
const collection = { network: 'shasta', address: C, name: 'Cats', symbol: 'CAT', ids: ['1', '2'] }
const token = { id: `shasta:trc20:${C}`, network: 'shasta', type: 'trc20', address: C, symbol: 'MBB', name: 'Mbb', decimals: 18 }
const node = (extra: object = {}) => ({ id: 'x', name: 'my node', network: 'shasta', fullHost: 'https://node.example.com', apiKeyIn: 'header', ...extra })
const builtinNode = (apiKey: string) => ({ id: 'trongrid-shasta', builtin: true, name: 'TronGrid Shasta', network: 'shasta', fullHost: 'https://api.shasta.trongrid.io', apiKey })
const tight = (m: M, perTx: string, cool = 24) => ({ current: m.pol.sanitizePolicy({ perTxMax: { TRX: perTx }, coolDownHours: cool }) })

/** a machine with one item in every section */
async function full(): Promise<M> {
  const m = await machine()
  m.recurring.importRecurring([template('r_1')], true)
  m.invoices.importInvoices([invoice('inv_1')], true)
  m.nft.importCollections([collection], true)
  m.tokens.importTokens([token], true)
  m.nodes.importNodes([node({ apiKey: KEY }), builtinNode('builtin-key')], true, true)
  m.vault.writePolicies({ [`shasta:${A}`]: tight(m, '10') })
  return m
}

const ALL = { mnemonicIds: [], keyIds: [], contacts: false, recurring: true, invoices: true, nfts: true, tokens: true, nodes: true, policies: true }
const NO_SECTIONS = { recurring: false, invoices: false, nfts: false, tokens: false, nodes: false }

describe('backup sections', { timeout: 120_000 }, () => {
  it('round trips every section into a fresh machine', async () => {
    const a = await full()
    const b = await a.core.buildBackup({ ...ALL, nodeKeys: true }, VPW, BPW)
    expect(b.sections).toEqual({ recurring: 1, invoices: 1, nfts: 1, tokens: 1, nodes: 2, policies: 1 })

    const z = await machine()
    const pv = await z.core.previewBackup(b.text, BPW)
    expect(pv.sections).toMatchObject({
      recurring: { total: 1, existing: 0 }, invoices: { total: 1, existing: 0 }, nfts: { total: 1, existing: 0 },
      tokens: { total: 1, existing: 0 }, nodes: { total: 2, existing: 0, secrets: 2 }, policies: { total: 1, existing: 0, scheduled: 0 }
    })
    expect(z.recurring.exportRecurring()).toEqual([]) // preview wrote nothing
    const r = await z.core.restoreBackup(b.text, BPW, VPW, { nodeKeys: true })
    expect(r.sections).toEqual({ recurring: 1, invoices: 1, nfts: 1, tokens: 1, nodes: 2, policies: 1 })
    expect(z.recurring.exportRecurring()).toEqual(a.recurring.exportRecurring())
    expect(z.invoices.exportInvoices()).toEqual(a.invoices.exportInvoices())
    expect(z.nft.exportCollections()).toEqual([collection])
    expect(z.tokens.exportTokens()).toEqual([token])
    expect(z.nodes.exportNodes(true).find((x) => !x.builtin)).toMatchObject({ name: 'my node', fullHost: 'https://node.example.com', apiKey: KEY })
    expect(z.nodes.exportNodes(true).find((x) => x.builtin)?.apiKey).toBe('builtin-key')
    expect(z.policies.exportPolicies()).toEqual(a.policies.exportPolicies())
  })

  it('skips what exists and never overwrites', async () => {
    const a = await full()
    const b = await a.core.buildBackup({ ...ALL, nodeKeys: true }, VPW, BPW)
    const pv = await a.core.previewBackup(b.text, BPW)
    for (const id of ['recurring', 'invoices', 'nfts', 'tokens', 'policies'] as const) expect(pv.sections![id]).toMatchObject({ total: 1, existing: 1 })
    expect(pv.sections!.nodes).toMatchObject({ total: 2, existing: 2 })
    const r = await a.core.restoreBackup(b.text, BPW, VPW, { nodeKeys: true })
    expect(r.sections).toEqual({ recurring: 0, invoices: 0, nfts: 0, tokens: 0, nodes: 0, policies: 0 })
    expect(r.skipped).toBe(7)
    expect(a.recurring.exportRecurring()).toHaveLength(1)
    expect(a.nodes.exportNodes(true)).toHaveLength(2)
  })

  it('an old backup without sections still restores', async () => {
    const a = await full()
    const b = await a.core.buildBackup({ mnemonicIds: [], keyIds: a.vault.listVaultKeys().map((k) => k.id), contacts: false }, VPW, BPW)
    expect(b.sections).toEqual({})
    const data = await a.core.open(b.text, BPW)
    for (const id of ['recurring', 'invoices', 'nfts', 'tokens', 'nodes', 'policies']) expect(id in data).toBe(false)
    const z = await machine()
    z.vault.deleteKey(z.vault.listVaultKeys()[0].id)
    const r = await z.core.restoreBackup(b.text, BPW, VPW)
    expect(r).toEqual({ seeds: 0, keys: 1, contacts: 0, skipped: 0 })
    expect((await z.core.previewBackup(b.text, BPW)).sections).toBeUndefined()
  })

  it('only ticked sections are applied', async () => {
    const a = await full()
    const b = await a.core.buildBackup(ALL, VPW, BPW)
    const z = await machine()
    const r = await z.core.restoreBackup(b.text, BPW, VPW, { wallet: false, recurring: false, nodes: false, policies: false })
    expect(r.sections).toEqual({ invoices: 1, nfts: 1, tokens: 1 })
    expect(z.recurring.exportRecurring()).toEqual([])
    expect(z.nodes.exportNodes(false)).toEqual([])
    expect(z.policies.exportPolicies()).toEqual({})
    const none = { wallet: false, recurring: false, invoices: false, nfts: false, tokens: false, nodes: false, policies: false, contacts: false }
    await expect(z.core.restoreBackup(b.text, BPW, VPW, none)).rejects.toThrow(/Nothing selected/)
  })

  it('an invalid item in a section rejects the whole restore and writes nothing', async () => {
    const a = await full()
    const good = await a.core.open((await a.core.buildBackup({ ...ALL, nodeKeys: true }, VPW, BPW)).text, BPW)
    const bad: Record<string, (d: any) => void> = {
      recurring: (d) => (d.recurring[0].network = 'moon'),
      invoices: (d) => (d.invoices[0].address = 'nope'),
      nfts: (d) => (d.nfts[0].address = 'nope'),
      tokens: (d) => (d.tokens[0].decimals = 99),
      nodes: (d) => (d.nodes[0].fullHost = 'ftp://x'),
      builtinId: (d) => (d.nodes.find((x: any) => x.builtin).id = 'other'),
      policies: (d) => (d.policies[`shasta:${A}`].current.perTxMax = { TRX: '-5' }),
      policyAccount: (d) => (d.policies['nowhere:x'] = d.policies[`shasta:${A}`])
    }
    for (const [name, mutate] of Object.entries(bad)) {
      const d = JSON.parse(JSON.stringify(good))
      d.keys = [] // keep the wallet part trivially valid so only the section can fail
      d.mnemonics = []
      mutate(d)
      const z = await machine()
      const text = await z.core.seal(d, BPW)
      await expect(z.core.restoreBackup(text, BPW, VPW), name).rejects.toThrow()
      expect(z.invoices.exportInvoices(), name).toEqual([])
      expect(z.tokens.exportTokens(), name).toEqual([])
      expect(z.recurring.exportRecurring(), name).toEqual([])
      expect(z.nft.exportCollections(), name).toEqual([])
      expect(z.nodes.exportNodes(true), name).toEqual([])
      expect(z.vault.readPolicies(), name).toEqual({})
    }
    // a section of the wrong container type is malformed
    const z = await machine()
    const d = JSON.parse(JSON.stringify(good))
    d.nodes = {}
    await expect(z.core.open(await z.core.seal(d, BPW), BPW)).rejects.toThrow(/malformed/)
  })

  it('a changed ciphertext does not open (the sections are authenticated)', async () => {
    const a = await full()
    const f = JSON.parse((await a.core.buildBackup(ALL, VPW, BPW)).text)
    const raw = Buffer.from(f.data, 'base64')
    raw[raw.length - 3] ^= 1
    f.data = raw.toString('base64')
    await expect(a.core.open(JSON.stringify(f), BPW)).rejects.toThrow('Wrong password')
  })

  describe('node API keys', () => {
    it('are absent from the file unless ticked', async () => {
      const a = await full()
      const plain = await a.core.open((await a.core.buildBackup({ ...ALL, nodeKeys: false }, VPW, BPW)).text, BPW)
      expect(plain.nodes).toHaveLength(1) // the built-in only carried a key
      expect(JSON.stringify(plain)).not.toContain(KEY)
      expect(JSON.stringify(plain)).not.toContain('builtin-key')
      expect(JSON.stringify(plain)).not.toContain('"apiKey"')
      a.vault._resetFailures()
      const keyed = await a.core.open((await a.core.buildBackup({ ...ALL, nodeKeys: true }, VPW, BPW)).text, BPW)
      expect(JSON.stringify(keyed)).toContain(KEY)
    })

    it('are not restored unless ticked at restore, even when the file has them', async () => {
      const a = await full()
      const text = (await a.core.buildBackup({ ...ALL, nodeKeys: true }, VPW, BPW)).text
      const z = await machine()
      await z.core.restoreBackup(text, BPW, VPW) // nodeKeys unticked
      const nodes = z.nodes.exportNodes(true)
      expect(nodes).toHaveLength(1)
      expect(nodes[0]).toMatchObject({ name: 'my node' })
      expect(nodes[0].apiKey).toBeUndefined()
    })

    it('a built-in node that already has a key keeps it', async () => {
      const a = await full()
      const text = (await a.core.buildBackup({ ...ALL, nodeKeys: true }, VPW, BPW)).text
      const z = await machine()
      z.nodes.importNodes([builtinNode('mine')], true, true)
      await z.core.restoreBackup(text, BPW, VPW, { nodeKeys: true })
      expect(z.nodes.exportNodes(true).find((x) => x.builtin)?.apiKey).toBe('mine')
    })
  })

  describe('policies', () => {
    const acc = `shasta:${A}`

    it('an account without a policy gets the imported one at once', async () => {
      const a = await full()
      const text = (await a.core.buildBackup(ALL, VPW, BPW)).text
      const z = await machine()
      await z.core.restoreBackup(text, BPW, VPW)
      const st = z.vault.readPolicies()![acc]
      expect(st.current.perTxMax).toEqual({ TRX: '10' })
      expect(st.pending).toBeUndefined()
    })

    it('a looser imported policy is scheduled through the cool-down, the stricter parts apply now', async () => {
      const a = await machine()
      a.vault.writePolicies({
        [acc]: { current: a.pol.sanitizePolicy({ perTxMax: { TRX: '100' }, dailyMax: { TRX: '1000' }, coolDownHours: 24 }) }
      })
      const text = (await a.core.buildBackup({ ...ALL, ...NO_SECTIONS }, VPW, BPW)).text

      const z = await machine()
      // the other machine is stricter on the per-tx limit, looser on daily, and has a 48 h cool-down
      z.vault.writePolicies({
        [acc]: { current: z.pol.sanitizePolicy({ perTxMax: { TRX: '50' }, dailyMax: { TRX: '5000' }, coolDownHours: 48 }) }
      })
      const pv = await z.core.previewBackup(text, BPW)
      expect(pv.sections!.policies).toMatchObject({ total: 1, existing: 0, scheduled: 1 })
      const before = Date.now()
      await z.core.restoreBackup(text, BPW, VPW)
      const st = z.vault.readPolicies()![acc]
      expect(st.current.perTxMax).toEqual({ TRX: '50' }) // not loosened to 100
      expect(st.current.dailyMax).toEqual({ TRX: '1000' }) // stricter: applied now
      expect(st.pending?.next.perTxMax).toEqual({ TRX: '100' })
      expect(st.pending!.effectiveAt - st.pending!.requestedAt).toBe(48 * 3_600_000) // the account's own cool-down
      expect(st.pending!.requestedAt).toBeGreaterThanOrEqual(before)
    })

    it('an equal policy is skipped', async () => {
      const a = await machine()
      a.vault.writePolicies({ [acc]: tight(a, '10') })
      const text = (await a.core.buildBackup({ ...ALL, ...NO_SECTIONS }, VPW, BPW)).text
      const before = a.vault.readPolicies()![acc]
      const r = await a.core.restoreBackup(text, BPW, VPW)
      expect(r.sections).toEqual({ policies: 0 })
      expect(a.vault.readPolicies()![acc]).toEqual(before)
    })

    it('a scheduled loosening is not exported', async () => {
      const a = await machine()
      a.vault.writePolicies({ [acc]: { ...tight(a, '10'), pending: { next: a.pol.sanitizePolicy({ perTxMax: { TRX: '999' } }), requestedAt: 1, effectiveAt: Date.now() + 1e9 } } })
      expect(a.policies.exportPolicies()[acc]).toEqual(tight(a, '10'))
    })
  })

  it('empty sections are not written and an all-empty selection is refused', async () => {
    const m = await machine()
    const b = await m.core.buildBackup({ ...ALL, keyIds: m.vault.listVaultKeys().map((k) => k.id) }, VPW, BPW)
    expect(b.sections).toEqual({})
    await expect(m.core.buildBackup(ALL, VPW, BPW)).rejects.toThrow(/Nothing selected/)
    expect(m.core.backupCounts()).toEqual({ recurring: 0, invoices: 0, nfts: 0, tokens: 0, nodes: 0, nodeKeys: 0, policies: 0, groups: 0 })
  })
})
