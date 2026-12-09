// W50 / ADR 0047: the main <-> history engine protocol (src/shared/rpc.ts) and the input push (historyInputs.ts).
import { describe, expect, it } from 'vitest'
import { RpcPeer, type RpcMessage } from '../src/shared/rpc'
import { changedParts, knownBlacklistedIn, SENDER_TTL_MS } from '../src/shared/historyInputs'

/** two peers wired back to back; messages go through structuredClone and a microtask, like a real channel */
function pair(handlersB: ConstructorParameters<typeof RpcPeer>[1], handlersA: ConstructorParameters<typeof RpcPeer>[1] = {}) {
  const events: [string, unknown][] = []
  let a!: RpcPeer
  let b!: RpcPeer
  let open = true
  const wire = (to: () => RpcPeer) => (m: RpcMessage) => {
    if (!open) throw new Error('channel closed')
    const copy = structuredClone(m)
    queueMicrotask(() => to().receive(copy))
  }
  a = new RpcPeer(wire(() => b), handlersA, (n, p) => events.push([n, p]))
  b = new RpcPeer(wire(() => a), handlersB)
  return { a, b, events, close: () => (open = false) }
}

describe('RpcPeer', () => {
  it('answers calls by id, in any order', async () => {
    const { a } = pair({
      slow: async ([x]) => {
        await new Promise((r) => setTimeout(r, 20))
        return (x as number) * 2
      },
      fast: ([x]) => (x as number) + 1
    })
    const [s, f] = await Promise.all([a.call('slow', [5]), a.call('fast', [5])])
    expect(s).toBe(10)
    expect(f).toBe(6)
    expect(a.inFlight).toBe(0)
  })

  it('passes errors as message and name, unknown methods fail', async () => {
    class RateLimitError extends Error {
      name = 'RateLimitError'
    }
    const { a } = pair({
      boom: () => {
        throw new RateLimitError('Rate limited by host')
      }
    })
    await expect(a.call('boom')).rejects.toMatchObject({ message: 'Rate limited by host', name: 'RateLimitError' })
    await expect(a.call('nope')).rejects.toThrow('Unknown method: nope')
    await expect(a.call('toString')).rejects.toThrow('Unknown method: toString') // no prototype lookups
  })

  it('streams chunks before the reply and joins them', async () => {
    const { a } = pair({
      csv: async (_args, ctx) => {
        for (const p of ['h\n', 'a\n', 'b\n']) {
          ctx.chunk(p)
          await new Promise((r) => setTimeout(r, 1))
        }
        return undefined
      }
    })
    expect(await a.call('csv', [], { stream: true })).toBe('h\na\nb\n')
  })

  it('both sides can call each other while a call is pending (engine asks main to fetch)', async () => {
    let peerB: RpcPeer
    const p = pair(
      {
        sync: async () => {
          const page = await peerB.call<string>('fetchPage', ['x'])
          return `got ${page}`
        }
      },
      { fetchPage: ([x]) => `page-${x}` }
    )
    peerB = p.b
    expect(await p.a.call('sync')).toBe('got page-x')
  })

  it('events are one-way', async () => {
    const { a, b, events } = pair({})
    b.emit('progress', { added: 3 })
    await new Promise((r) => setTimeout(r, 0))
    expect(events).toEqual([['progress', { added: 3 }]])
    expect(a.inFlight).toBe(0)
  })

  it('failAll rejects every pending call (the engine process died)', async () => {
    const { a } = pair({ hang: () => new Promise(() => undefined) })
    const calls = [a.call('hang'), a.call('hang')]
    await new Promise((r) => setTimeout(r, 0))
    expect(a.inFlight).toBe(2)
    a.failAll(new Error('restarting'))
    for (const c of calls) await expect(c).rejects.toThrow('restarting')
    expect(a.inFlight).toBe(0)
  })

  it('a send that throws rejects the call at once', async () => {
    const { a, close } = pair({ x: () => 1 })
    close()
    await expect(a.call('x')).rejects.toThrow('channel closed')
    expect(a.inFlight).toBe(0)
  })
})

describe('history engine inputs', () => {
  it('pushes only the parts that changed', () => {
    const sent = {}
    const first = changedParts({ network: 'shasta', own: ['TA'], labels: { network: 'shasta', entries: [['TA', 'key #1']] } }, sent)
    expect(Object.keys(first).sort()).toEqual(['labels', 'network', 'own'])
    expect(changedParts({ network: 'shasta', own: ['TA'] }, sent)).toEqual({})
    expect(changedParts({ network: 'mainnet', own: ['TA'] }, sent)).toEqual({ network: 'mainnet' })
    // a part not gathered this time is not sent and not forgotten
    expect(changedParts({ labels: { network: 'shasta', entries: [['TA', 'key #1']] } }, sent)).toEqual({})
  })

  it('blacklist hits are matched per network + contract and expire', () => {
    const now = 1_000_000_000
    const hits = new Map([
      ['shasta:TUSDT:TBAD', now - 1000],
      ['shasta:TUSDT:TOLD', now - SENDER_TTL_MS - 1],
      ['mainnet:TUSDT:TOTHER', now]
    ])
    expect(knownBlacklistedIn(hits, 'shasta', 'TUSDT', ['TBAD', 'TOLD', 'TOTHER', 'TOK'], now)).toEqual(['TBAD'])
    expect(knownBlacklistedIn(new Map(), 'shasta', 'TUSDT', ['TBAD'], now)).toEqual([])
  })
})
