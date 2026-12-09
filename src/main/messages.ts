/**
 * TIP-191 message signing (W22, docs/decisions/0022-messages.md). Private keys stay in this process. Signing and
 * verifying are local (no node); only `accountInfo` reads the chain.
 */
import { Trx } from 'tronweb'
import { getKey, listKeys } from './key'
import { signMessageOnDevice } from './ledger'
import { tw } from './client'
import { checkMessage, decodeAccountName, MESSAGE_STANDARD, normalizeSignature, verdictOf } from '../shared/messages'
import type { AccountInfo, SignedMessageResult, VerifyResult } from '../shared/types'

/** Sign `message` (UTF-8, byte for byte) with the key #id. Fails for watch-only keys and a locked vault. */
export async function signMessage(id: number, message: string): Promise<SignedMessageResult> {
  const bad = checkMessage(String(message ?? ''))
  if (bad) throw new Error(bad)
  const ledger = listKeys().find((k) => k.id === id && k.source === 'ledger' && k.ledger)
  if (ledger) {
    const signature = await signMessageOnDevice(message, ledger.address, ledger.ledger!.path)
    return { address: ledger.address, message, signature, standard: MESSAGE_STANDARD }
  }
  const key = getKey(id) // throws: unknown id, locked vault, watch-only
  const signature = Trx.signMessageV2(message, key.privateKey)
  return { address: key.address, message, signature, standard: MESSAGE_STANDARD }
}

/** Recover the signer of a TIP-191 signature; `expected` = the address that is claimed to have signed. */
export function verifyMessage(message: string, signature: string, expected?: string): VerifyResult {
  const bad = checkMessage(String(message ?? ''))
  if (bad) return { verdict: 'invalid', error: bad }
  const sig = normalizeSignature(String(signature ?? ''))
  if (!sig) return { verdict: 'invalid', error: 'signature must be 65 bytes of hex (130 characters)' }
  let recovered: string
  try {
    recovered = Trx.verifyMessageV2(message, sig)
  } catch (e: any) {
    return { verdict: 'invalid', error: `signature cannot be recovered (${e?.message ?? e})` }
  }
  return { verdict: verdictOf(recovered, expected), recovered, ...(expected?.trim() ? { expected: expected.trim() } : {}) }
}

/** Activation state and the name of an account (names can be set once, see the `setAccountName` builder). */
export async function accountInfo(address: string): Promise<AccountInfo> {
  const a: any = await tw().trx.getAccount(address)
  const activated = !!a && Object.keys(a).length > 0
  return { address, activated, name: activated ? decodeAccountName(a.account_name) : '' }
}
