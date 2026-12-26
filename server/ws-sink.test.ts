// Unit tests for WsWriteQueue's queueing/backpressure/overflow semantics.
//
// The drain is made deterministic with a fake WebSocket whose
// `bufferedAmount` sits above BACKPRESSURE_HIGH: the first enqueued frame is
// handed to `send` (recorded) but its completion callback is withheld, so
// the drain parks inside the backpressure await and everything enqueued
// afterwards stays queued until the test releases it.

import { describe, expect, it } from 'vitest'
import type { WebSocket } from 'ws'
import { WsFrameSink, WsWriteQueue } from './ws-sink.js'

const tick = (): Promise<void> => new Promise<void>((r) => setImmediate(r))

/** Fake ws whose socket buffer is permanently full until `unblock()`.
 *  `send` records the wire and withholds completion callbacks so the drain
 *  stalls deterministically after the first frame. */
function makeBlockedWs() {
  const sent: string[] = []
  const closeCalls: Array<{ code?: number; reason?: string }> = []
  const heldCbs: Array<() => void> = []
  const ws = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 2_000_000,
    sent,
    closeCalls,
    send(data: string, cb?: () => void) {
      sent.push(data)
      if (cb) heldCbs.push(cb)
    },
    close(code?: number, reason?: string) {
      closeCalls.push({ code, reason })
    },
    on() {},
    off() {},
    unblock() {
      ws.bufferedAmount = 0
    },
    async releaseAll() {
      ws.bufferedAmount = 0
      const cbs = heldCbs.splice(0)
      for (const cb of cbs) cb()
      // Let the drain continuation run to quiescence.
      for (let i = 0; i < 20; i++) await tick()
    },
  }
  return ws
}

function makeQueue(ws = makeBlockedWs()) {
  return { ws, queue: new WsWriteQueue(ws as unknown as WebSocket) }
}

describe('WsWriteQueue', () => {
  it('delivers frames in FIFO order while blocked on backpressure, then drains the remainder', async () => {
    const { ws, queue } = makeQueue()
    queue.enqueueRaw('F1', 'message') // escapes: handed to send, cb withheld
    queue.enqueueRaw('F2', 'message') // queued
    queue.enqueueRaw('F3', 'message') // queued
    expect(ws.sent).toEqual(['F1'])

    await ws.releaseAll()
    expect(ws.sent).toEqual(['F1', 'F2', 'F3'])
    expect(ws.closeCalls).toHaveLength(0)
  })

  it('delivers the observed tasks snapshot that exceeded the old 8M ceiling', () => {
    const { ws, queue } = makeQueue()
    const snapshot = 'x'.repeat(8_018_020)
    queue.enqueueRaw(snapshot, 'tasks-snapshot')
    expect(ws.closeCalls).toHaveLength(0)
    expect(ws.sent).toEqual([snapshot])
  })

  it('delivers the observed tasks snapshot that exceeded the 16M ceiling', () => {
    const { ws, queue } = makeQueue()
    const snapshot = 'x'.repeat(18_241_480)
    queue.enqueueRaw(snapshot, 'tasks-snapshot')
    expect(ws.closeCalls).toHaveLength(0)
    expect(ws.sent).toEqual([snapshot])
  })

  it('exceeding MAX_QUEUE_CHARS force-closes the socket (slow-client overflow path)', () => {
    const { ws, queue } = makeQueue()
    const big = 'x'.repeat(64_000_001)
    queue.enqueueRaw(big, 'message')
    expect(ws.closeCalls).toHaveLength(1)
    expect(ws.closeCalls[0]!.code).toBe(1011)
    // Enqueue after the overflow-triggered stop is silently dropped.
    queue.enqueueRaw('never', 'message')
    expect(ws.sent).toHaveLength(0)
  })

  it('frames just under the cap do not close', () => {
    const { ws, queue } = makeQueue()
    queue.enqueueRaw('y'.repeat(63_999_999), 'message')
    expect(ws.closeCalls).toHaveLength(0)
  })

  it('cancelling a drain waiter removes it from the pending set', async () => {
    const { ws, queue } = makeQueue()
    queue.enqueueRaw('F1', 'message')
    queue.enqueueRaw('x'.repeat(2_000_000), 'tasks-snapshot-chunk')
    const abort = new AbortController()
    const waiting = queue.waitForDrain(abort.signal)
    const waiters = queue as unknown as { drainWaiters: Set<() => void> }
    expect(waiters.drainWaiters.size).toBe(1)
    abort.abort()
    await waiting
    expect(waiters.drainWaiters.size).toBe(0)
    await ws.releaseAll()
  })

  it('stops and closes instead of rejecting when a socket send throws', async () => {
    const { ws, queue } = makeQueue()
    ws.send = () => { throw new Error('socket closing') }
    queue.enqueueRaw('F1', 'message')
    queue.enqueueRaw('F2', 'message')
    await tick()
    expect(ws.closeCalls).toEqual([{ code: 1011, reason: 'write failed' }])
    queue.enqueueRaw('never', 'message')
    expect(ws.sent).toEqual([])
  })

  it('stop() drops the queued backlog and rejects later enqueues', async () => {
    const { ws, queue } = makeQueue()
    queue.enqueueRaw('F1', 'message')
    queue.enqueueRaw('F2', 'message')
    queue.stop()
    await ws.releaseAll()
    expect(ws.sent).toEqual(['F1'])
    queue.enqueueRaw('F3', 'message')
    await tick()
    expect(ws.sent).toEqual(['F1'])
  })

  it('enqueue is dropped when the socket is not OPEN (existing semantics)', () => {
    const { ws, queue } = makeQueue()
    ws.readyState = 3 // CLOSED
    queue.enqueueRaw('never', 'message')
    expect(ws.sent).toHaveLength(0)
  })
})

describe('WsFrameSink.sendBinary', () => {
  function makeSink() {
    const sent: Array<{ data: unknown; options?: unknown }> = []
    const ws = {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send(data: unknown, options?: unknown) {
        sent.push({ data, options })
      },
      close() {},
      on() {},
      off() {},
    }
    const sink = new WsFrameSink(ws as unknown as WebSocket)
    return { ws, sent, sink }
  }

  it('sends the Uint8Array directly with binary: true, bypassing the string queue', () => {
    const { sent, sink } = makeSink()
    const frame = new Uint8Array([1, 2, 3, 4])
    expect(sink.sendBinary(frame)).toBe(true)
    expect(sent).toEqual([{ data: frame, options: { binary: true } }])
  })

  it('drops when the socket bufferedAmount is above the backpressure threshold', () => {
    const { ws, sent, sink } = makeSink()
    ws.bufferedAmount = 1_000_001
    expect(sink.sendBinary(new Uint8Array([1]))).toBe(false)
    expect(sent).toHaveLength(0)
    // Exactly at the threshold is still accepted (strictly greater drops).
    ws.bufferedAmount = 1_000_000
    expect(sink.sendBinary(new Uint8Array([1]))).toBe(true)
  })

  it('returns false when the socket is not OPEN or the sink is closed', () => {
    const { ws, sent, sink } = makeSink()
    ws.readyState = 3
    expect(sink.sendBinary(new Uint8Array([1]))).toBe(false)
    ws.readyState = 1
    expect(sink.sendBinary(new Uint8Array([1]))).toBe(true)
    sink.close()
    expect(sink.sendBinary(new Uint8Array([1]))).toBe(false)
    expect(sent).toHaveLength(1)
  })

  it('returns false instead of throwing when ws.send throws', () => {
    const { ws, sink } = makeSink()
    ws.send = () => { throw new Error('closing') }
    expect(sink.sendBinary(new Uint8Array([1]))).toBe(false)
  })
})
