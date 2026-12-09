/**
 * Request / response protocol between the main process and the history engine process (ADR 0047). Both sides run
 * an `RpcPeer` over a message channel (Electron `utilityProcess` / `process.parentPort`): calls carry an id and are
 * answered by exactly one reply; a call may stream string chunks before its reply (CSV export); events are one-way.
 * Messages are plain structured-clone data. Errors cross as message + name only (never stacks or arguments).
 */

export type RpcMessage =
  | { t: 'call'; id: number; method: string; args: unknown[] }
  | { t: 'reply'; id: number; ok: true; value: unknown }
  | { t: 'reply'; id: number; ok: false; error: string; name?: string }
  | { t: 'chunk'; id: number; data: string }
  | { t: 'event'; name: string; payload: unknown }

export interface CallContext {
  /** stream a piece of a large string result ahead of the reply */
  chunk(data: string): void
}

export type RpcHandler = (args: unknown[], ctx: CallContext) => unknown

interface Pending {
  resolve(v: unknown): void
  reject(e: Error): void
  chunks?: string[]
}

/** Error from the other side (message and name preserved). */
export class RpcError extends Error {
  constructor(message: string, name?: string) {
    super(message)
    if (name) this.name = name
  }
}

export class RpcPeer {
  private next = 1
  private pending = new Map<number, Pending>()

  constructor(
    private send: (m: RpcMessage) => void,
    private handlers: Record<string, RpcHandler> = {},
    private onEvent: (name: string, payload: unknown) => void = () => undefined
  ) {}

  /**
   * Call `method` on the other side. With `stream`, string chunks sent before the reply are collected and the reply
   * value (if it is undefined) becomes their concatenation.
   */
  call<T>(method: string, args: unknown[] = [], opts: { stream?: boolean } = {}): Promise<T> {
    const id = this.next++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, chunks: opts.stream ? [] : undefined })
      try {
        this.send({ t: 'call', id, method, args })
      } catch (e: any) {
        this.pending.delete(id)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  emit(name: string, payload?: unknown): void {
    this.send({ t: 'event', name, payload })
  }

  /** Calls waiting for a reply. */
  get inFlight(): number {
    return this.pending.size
  }

  /** Reject every waiting call (the other side is gone). */
  failAll(error: Error): void {
    const all = [...this.pending.values()]
    this.pending.clear()
    for (const p of all) p.reject(error)
  }

  /** Handle one message from the other side. */
  receive(m: RpcMessage): void {
    if (!m || typeof m !== 'object') return
    switch (m.t) {
      case 'call':
        void this.answer(m.id, m.method, m.args)
        return
      case 'chunk': {
        this.pending.get(m.id)?.chunks?.push(m.data)
        return
      }
      case 'reply': {
        const p = this.pending.get(m.id)
        if (!p) return
        this.pending.delete(m.id)
        if (m.ok) p.resolve(p.chunks && m.value === undefined ? p.chunks.join('') : m.value)
        else p.reject(new RpcError(m.error, m.name))
        return
      }
      case 'event':
        this.onEvent(m.name, m.payload)
        return
    }
  }

  private async answer(id: number, method: string, args: unknown[]): Promise<void> {
    const h = Object.prototype.hasOwnProperty.call(this.handlers, method) ? this.handlers[method] : undefined
    try {
      if (!h) throw new Error(`Unknown method: ${method}`)
      const value = await h(Array.isArray(args) ? args : [], { chunk: (data) => this.send({ t: 'chunk', id, data }) })
      this.send({ t: 'reply', id, ok: true, value })
    } catch (e: any) {
      const error = typeof e?.message === 'string' ? e.message : String(e)
      const name = typeof e?.name === 'string' && e.name !== 'Error' ? e.name : undefined
      try {
        this.send({ t: 'reply', id, ok: false, error, name })
      } catch {
        // the channel is gone: the caller's side fails its pending calls itself
      }
    }
  }
}
