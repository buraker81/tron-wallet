import { describe, expect, it } from 'vitest'
import { addChunk, crc32, emptyAssembly, encodeChunks, parseChunk, type Assembly } from '../src/shared/qrChunks'
import { envelopeFileName, unwrapTx, wrapTx } from '../src/shared/coldEnvelope'

const feed = (frames: string[]) => {
  let state: Assembly = emptyAssembly()
  let last: ReturnType<typeof addChunk> | undefined
  for (const f of frames) {
    last = addChunk(state, f)
    state = last.state
  }
  return last!
}

describe('crc32', () => {
  it('matches the standard check value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe('cbf43926')
  })
})

describe('qr chunks', () => {
  const payload = JSON.stringify({ a: 'x'.repeat(1500), memo: 'héllo ✓' })

  it('round-trips in order', () => {
    const frames = encodeChunks(payload, 200)
    expect(frames.length).toBeGreaterThan(3)
    const r = feed(frames)
    expect(r.status).toBe('done')
    if (r.status === 'done') expect(r.payload).toBe(payload)
  })

  it('round-trips shuffled with repeats', () => {
    const frames = encodeChunks(payload, 120)
    const mixed = [...frames].reverse().concat(frames.slice(2, 5), frames)
    const r = feed(mixed.slice(0, frames.length))
    expect(r.status).toBe('done')
    const r2 = feed(mixed)
    expect(r2.status).toBe('done')
    if (r2.status === 'done') expect(r2.payload).toBe(payload)
  })

  it('single frame payload still has a header', () => {
    const frames = encodeChunks('hi')
    expect(frames).toHaveLength(1)
    expect(frames[0].startsWith('tw1:1/1:')).toBe(true)
    expect(feed(frames).status).toBe('done')
  })

  it('reports progress and counts repeated frames as not fresh', () => {
    const frames = encodeChunks(payload, 400)
    let s = addChunk(emptyAssembly(), frames[0])
    expect(s).toMatchObject({ status: 'progress', have: 1, n: frames.length, fresh: true })
    s = addChunk(s.state, frames[0])
    expect(s).toMatchObject({ status: 'progress', have: 1, fresh: false })
  })

  it('ignores junk and frames of another transfer', () => {
    const a = encodeChunks('A'.repeat(900), 100)
    const b = encodeChunks('B'.repeat(900), 100)
    let s = addChunk(emptyAssembly(), a[0])
    expect(addChunk(s.state, 'https://example.com')).toMatchObject({ status: 'ignored', reason: 'not a tw1 frame' })
    s = addChunk(s.state, b[1])
    expect(s).toMatchObject({ status: 'ignored', reason: 'other transfer' })
    expect(s.state.crc).toBe(parseChunk(a[0])!.crc)
  })

  it('detects a corrupted frame through the checksum', () => {
    const frames = encodeChunks(payload, 300)
    const bad = frames.map((f, i) => (i === 1 ? f.slice(0, -2) + (f.endsWith('AA') ? 'BB' : 'AA') : f))
    expect(feed(bad).status).toBe('error')
  })

  it('rejects malformed headers', () => {
    expect(parseChunk('tw1:0/3:00000000:abc')).toBeUndefined()
    expect(parseChunk('tw1:4/3:00000000:abc')).toBeUndefined()
    expect(parseChunk('tw1:1/3:xyz:abc')).toBeUndefined()
    expect(parseChunk('tw1:1/3:0000000g:abc')).toBeUndefined()
  })
})

describe('cold envelope', () => {
  const tx = { txID: 'abcdef0123456789', raw_data: { contract: [{}] }, raw_data_hex: '00' }

  it('wraps and unwraps', () => {
    const env = wrapTx(tx, 'unsigned', 'shasta', 'send 1 trx', 1)
    expect(envelopeFileName(env)).toBe('tron-tx-abcdef01-unsigned.json')
    const u = unwrapTx(JSON.stringify(env))
    expect(u).toMatchObject({ network: 'shasta', stage: 'unsigned', label: 'send 1 trx' })
    expect(JSON.parse(u.txJson)).toEqual(tx)
  })

  it('passes a bare tx through and rejects bad input', () => {
    const bare = JSON.stringify(tx)
    expect(unwrapTx(bare)).toEqual({ txJson: bare })
    expect(() => unwrapTx('nope')).toThrow('Not valid JSON')
    expect(() => unwrapTx(JSON.stringify({ type: 'tron-wallet-tx', version: 2, tx }))).toThrow('version')
    expect(() => unwrapTx(JSON.stringify({ type: 'tron-wallet-tx', version: 1 }))).toThrow('no transaction')
  })
})
