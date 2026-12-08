/**
 * Recipient check for send forms: gathers own keys, contacts, past recipients (history cache) and on-chain facts
 * (activated? contract?) and hands them to the pure rules in shared/sendSafety.ts. Never throws for chain problems:
 * unknown facts just produce no finding.
 */
import { TronWeb } from 'tronweb'
import { listKeys } from './key'
import { contactsFor } from './contacts'
import { pastRecipients } from './historyCache'
import { tw } from './client'
import { assessRecipient, looksLikeAddress, type SendKind } from '../shared/sendSafety'
import type { RecipientCheck, RecipientFacts } from '../shared/types'

const UNKNOWN: RecipientFacts = { activated: null, isContract: null }

async function chainFacts(to: string): Promise<RecipientFacts> {
  const t = tw()
  const [acct, contract] = await Promise.all([
    t.trx.getAccount(to).then((a: any) => !!a && Object.keys(a).length > 0, () => null),
    t.trx.getContract(to).then(
      (c: any) => !!c && !!(c.bytecode || c.contract_address),
      () => null
    )
  ])
  return { activated: acct, isContract: contract }
}

export async function checkRecipient(from: string, toInput: string, kind: SendKind = 'trx'): Promise<RecipientCheck> {
  const to = String(toInput ?? '').trim()
  const checksumOk = looksLikeAddress(to) ? TronWeb.isAddress(to) : undefined
  const [facts, past] = await Promise.all([
    checksumOk ? chainFacts(to).catch(() => UNKNOWN) : UNKNOWN,
    pastRecipients(from).catch(() => ({ addresses: [] as string[], known: false }))
  ])
  const findings = assessRecipient({
    to,
    from,
    kind,
    own: listKeys().map((k) => ({ address: k.address, label: k.label ?? `#${k.id}` })),
    contacts: contactsFor().map((c) => ({ address: c.address, label: c.label })),
    past: past.addresses,
    historyKnown: past.known,
    facts,
    checksumOk
  })
  return { to, facts, findings, historyKnown: past.known }
}
