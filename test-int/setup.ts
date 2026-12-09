// Scratch data files so the suite never touches the real keys / nodes / vault / cache.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

export const GENESIS = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
export const SHASTA_USDT = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'

const dir = mkdtempSync(join(tmpdir(), 'tron-wallet-int-'))
// id 1 = the genesis address with a random (wrong) private key: enough to build and estimate, never to sign
writeFileSync(join(dir, 'keys.json'), JSON.stringify([{ id: 1, address: GENESIS, privateKey: randomBytes(32).toString('hex') }]))
process.env.KEYS_FILE = join(dir, 'keys.json')
process.env.NODES_FILE = join(dir, 'nodes.json')
process.env.VAULT_FILE = join(dir, 'vault.json')
process.env.TOKENS_FILE = join(dir, 'tokens.json')
process.env.NFTS_FILE = join(dir, 'nfts.json')
process.env.CONTACTS_FILE = join(dir, 'contacts.json')
process.env.CACHE_FILE = join(dir, 'cache.sqlite')
export const SCRATCH = dir
