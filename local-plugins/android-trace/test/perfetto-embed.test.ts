import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPerfettoHandshake } from '../src/perfetto-embed.js'

describe('createPerfettoHandshake', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('pings immediately, repeats on the interval, and stops after PONG', async () => {
    vi.useFakeTimers()
    const posts: unknown[] = []
    const handshake = createPerfettoHandshake({
      post: (message) => posts.push(message),
      pingIntervalMs: 100,
      timeoutMs: 1_000,
    })
    expect(posts).toEqual([{ perfetto: { type: 'PING' } }])

    vi.advanceTimersByTime(200)
    expect(posts).toHaveLength(3)

    // Non-PONG messages are ignored.
    handshake.onMessage({ perfetto: { type: 'OTHER' } })
    expect(posts).toHaveLength(3)

    handshake.onMessage({ perfetto: { type: 'PONG' } })
    await expect(handshake.promise).resolves.toBeUndefined()
    vi.advanceTimersByTime(500)
    expect(posts).toHaveLength(3)
  })

  it('rejects when the embedded page never answers', async () => {
    vi.useFakeTimers()
    const handshake = createPerfettoHandshake({
      post: () => {},
      pingIntervalMs: 100,
      timeoutMs: 1_000,
    })
    const expectation = expect(handshake.promise).rejects.toThrow(/did not respond/)
    vi.advanceTimersByTime(1_000)
    await expectation
  })

  it('stop() halts pinging and leaves the promise pending', async () => {
    vi.useFakeTimers()
    const posts: unknown[] = []
    const handshake = createPerfettoHandshake({
      post: (message) => posts.push(message),
      pingIntervalMs: 100,
      timeoutMs: 1_000,
    })
    handshake.stop()
    vi.advanceTimersByTime(500)
    expect(posts).toHaveLength(1)
    handshake.onMessage({ perfetto: { type: 'PONG' } })
  })
})