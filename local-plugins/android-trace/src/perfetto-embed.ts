// Official Perfetto UI embedding handshake: the parent pings
// `{ perfetto: { type: 'PING' } }` until the embedded page answers
// `{ perfetto: { type: 'PONG' } }`. Extracted so the protocol is unit-tested
// without loading the remote page.

export interface PerfettoHandshakeOptions {
  post(message: unknown): void
  pingIntervalMs?: number
  timeoutMs?: number
}

export interface PerfettoHandshake {
  /** Resolves on PONG; rejects on timeout. */
  promise: Promise<void>
  /** Feed every `message` event's `data` here; non-PONG payloads are ignored. */
  onMessage(data: unknown): void
  /** Stop pinging (panel unmount). Leaves the promise pending. */
  stop(): void
}

export function createPerfettoHandshake(opts: PerfettoHandshakeOptions): PerfettoHandshake {
  let stopped = false
  let resolvePromise!: () => void
  let rejectPromise!: (err: Error) => void
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })

  const ping = () => {
    if (!stopped) opts.post({ perfetto: { type: 'PING' } })
  }
  ping()
  const interval = setInterval(ping, opts.pingIntervalMs ?? 100)
  const timeout = setTimeout(() => {
    stop()
    rejectPromise(new Error('embedded Perfetto UI did not respond to PING'))
  }, opts.timeoutMs ?? 15_000)

  function stop(): void {
    if (stopped) return
    stopped = true
    clearInterval(interval)
    clearTimeout(timeout)
  }

  return {
    promise,
    onMessage(data: unknown) {
      if (stopped) return
      const type = (data as { perfetto?: { type?: unknown } } | null)?.perfetto?.type
      if (type === 'PONG') {
        stop()
        resolvePromise()
      }
    },
    stop,
  }
}