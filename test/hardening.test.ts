import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// scratch data files so tokens / nodes never touch the real data folder
const scratch = mkdtempSync(join(tmpdir(), 'hardening-test-'))
process.env.KEYS_FILE = join(scratch, 'keys.json')
process.env.TOKENS_FILE = join(scratch, 'tokens.json')
process.env.NODES_FILE = join(scratch, 'nodes.json')
import { confirmInfo } from '../src/main/confirmSummary'
import { externalUrlAllowed } from '../src/main/networks'
import { insecureHttp } from '../src/shared/redact'

const OWNER = '41' + 'a'.repeat(40)
const MAIN_USDT = '41a614f803b6fd780986a42c78ec9c7f77e6ded13c' // TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t
const tx = (type: string, value: any) => ({ raw_data: { contract: [{ type, parameter: { value: { owner_address: OWNER, ...value } } }] } })
const word = (n: bigint) => n.toString(16).padStart(64, '0')

describe('confirmInfo', () => {
  it('skips testnets and non-gated types', () => {
    expect(confirmInfo(tx('TransferContract', { to_address: OWNER, amount: 1 }), 'shasta')).toBeUndefined()
    expect(confirmInfo(tx('FreezeBalanceV2Contract', { frozen_balance: 1 }), 'mainnet')).toBeUndefined()
  })
  it('describes a TRX send on mainnet', () => {
    const i = confirmInfo(tx('TransferContract', { to_address: OWNER, amount: 2_500_000 }), 'mainnet')!
    expect(i.title).toBe('Send TRX')
    expect(i.lines).toContain('amount: 2.5 TRX')
  })
  it('decodes TRC20 transfer and flags unlimited approve', () => {
    const to = '00'.repeat(12) + 'b'.repeat(40)
    const t = confirmInfo(tx('TriggerSmartContract', { contract_address: MAIN_USDT, data: 'a9059cbb' + to + word(1_500_000n) }), 'mainnet')!
    expect(t.title).toBe('Send TRC20 token')
    expect(t.lines.some((l) => l.startsWith('amount: 1.5 USDT'))).toBe(true)
    const a = confirmInfo(tx('TriggerSmartContract', { contract_address: MAIN_USDT, data: '095ea7b3' + to + word(2n ** 256n - 1n) }), 'mainnet')!
    expect(a.title).toBe('Approve token spending')
    expect(a.lines).toContain('allowance: UNLIMITED')
  })
  it('asks for permission updates', () => {
    const i = confirmInfo(tx('AccountPermissionUpdateContract', { owner: { permission_name: 'owner', threshold: 1, keys: [{ address: OWNER, weight: 1 }] } }), 'mainnet')!
    expect(i.title).toBe('Update account permissions')
    expect(i.lines.some((l) => l.startsWith('owner: owner: threshold 1'))).toBe(true)
  })
})

describe('external links and http nodes', () => {
  it('only https explorer hosts may open', () => {
    expect(externalUrlAllowed('https://tronscan.org/#/transaction/abc')).toBe(true)
    expect(externalUrlAllowed('https://shasta.tronscan.org/#/transaction/abc')).toBe(true)
    expect(externalUrlAllowed('http://tronscan.org/')).toBe(false)
    expect(externalUrlAllowed('https://evil.example/')).toBe(false)
    expect(externalUrlAllowed('file:///etc/passwd')).toBe(false)
    expect(externalUrlAllowed('smb://host/share')).toBe(false)
  })
  it('flags http on non-local hosts only', () => {
    expect(insecureHttp('http://10.0.0.5:8090')).toBe(true)
    expect(insecureHttp('http://127.0.0.1:8090')).toBe(false)
    expect(insecureHttp('http://localhost:8090')).toBe(false)
    expect(insecureHttp('https://go.getblock.io/{key}')).toBe(false)
  })
})
