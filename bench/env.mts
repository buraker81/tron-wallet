// Scratch data files for the benchmark: never touches the real keys / nodes / vault / cache.
// Everything lives in bench/.data (ignored by version control); delete the folder to rebuild the synthetic cache.
import { mkdirSync, existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'

export const GENESIS = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
export const DATA = process.env.BENCH_DATA || join(dirname(fileURLToPath(import.meta.url)), '.data')
mkdirSync(DATA, { recursive: true })
const keys = join(DATA, 'keys.json')
// key 1 = the genesis address with a random (wrong) private key: it only makes the address "own", it never signs
if (!existsSync(keys)) writeFileSync(keys, JSON.stringify([{ id: 1, address: GENESIS, privateKey: randomBytes(32).toString('hex') }]))
process.env.KEYS_FILE = keys
process.env.NODES_FILE = join(DATA, 'nodes.json')
process.env.VAULT_FILE = join(DATA, 'vault.json')
process.env.TOKENS_FILE = join(DATA, 'tokens.json')
process.env.CONTACTS_FILE = join(DATA, 'contacts.json')
process.env.CACHE_FILE = join(DATA, 'cache.sqlite')
