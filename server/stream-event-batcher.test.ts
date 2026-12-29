import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  STREAM_EVENT_BATCH_MAX_CHARS,
  STREAM_EVENT_BATCH_MAX_ITEMS,
  STREAM_EVENT_BATCH_WINDOW_MS,
  createStreamEventBatcher,
} from './stream-event-batcher.js'
import type { FrameSink } from './frame-bridge-helpers.js'

function fakeSink() {
  return {
    send: vi.fn(),
    sendRaw: vi.fn(),
    close: vi.fn(),
  } satisfies FrameSink
}

const streamEvent = (text: string, uuid = 'u1') => ({
  type: 'stream_event',
  uuid,
  parent_tool_use_id: null,
  receivedAt: 123,
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
})

describe('createStreamEventBatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('ignores non-stream_event messages', () => {
    const sink = fakeSink()
    const batcher = createStreamEventBatcher('s1', sink, () => false)
    expect(batcher.push({ type: 'assistant', uuid: 'a1' })).toBe(false)
    expect(batcher.push({ type: 'stream_event' })).toBe(false)
    batcher.flush('barrier')
    expect(sink.sendRaw).not.toHaveBeenCalled()
  })

  it('batches stream_event items and flushes them as one stream-events frame', () => {
    const sink = fakeSink()
    const batcher = createStreamEventBatcher('s1', sink, () => false)
    expect(batcher.push(streamEvent('a', 'u1'))).toBe(true)
    expect(batcher.push(streamEvent('b', 'u2'))).toBe(true)
    expect(sink.sendRaw).not.toHaveBeenCalled()

    batcher.flush('barrier')
    expect(sink.sendRaw).toHaveBeenCalledTimes(1)
    const [raw, kind] = sink.sendRaw.mock.calls[0] as [string, string]
    expect(kind).toBe('stream-events')
    expect(JSON.parse(raw)).toEqual({
      kind: 'stream-events',
      sessionId: 's1',
      items: [
        {
          parent_tool_use_id: null,
          uuid: 'u1',
          receivedAt: 123,
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'a' } },
        },
        {
          parent_tool_use_id: null,
          uuid: 'u2',
          receivedAt: 123,
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'b' } },
        },
      ],
    })
  })

  it('flushes on the animation-frame window timer', () => {
    const sink = fakeSink()
    const batcher = createStreamEventBatcher('s1', sink, () => false)
    batcher.push(streamEvent('a'))
    vi.advanceTimersByTime(STREAM_EVENT_BATCH_WINDOW_MS - 1)
    expect(sink.sendRaw).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(sink.sendRaw).toHaveBeenCalledTimes(1)
  })

  it('flushes at the item-count cap', () => {
    const sink = fakeSink()
    const batcher = createStreamEventBatcher('s1', sink, () => false)
    for (let i = 0; i < STREAM_EVENT_BATCH_MAX_ITEMS; i++) batcher.push(streamEvent(`x${i}`))
    expect(sink.sendRaw).toHaveBeenCalledTimes(1)
    const frame = JSON.parse((sink.sendRaw.mock.calls[0] as [string])[0]) as { items: unknown[] }
    expect(frame.items).toHaveLength(STREAM_EVENT_BATCH_MAX_ITEMS)
  })

  it('flushes at the char cap', () => {
    const sink = fakeSink()
    const batcher = createStreamEventBatcher('s1', sink, () => false)
    batcher.push(streamEvent('x'.repeat(STREAM_EVENT_BATCH_MAX_CHARS)))
    expect(sink.sendRaw).toHaveBeenCalledTimes(1)
  })

  it('drops pending items on teardown flush and dispose', () => {
    const sink = fakeSink()
    const batcher = createStreamEventBatcher('s1', sink, () => false)
    batcher.push(streamEvent('a'))
    batcher.flush('teardown')
    vi.advanceTimersByTime(STREAM_EVENT_BATCH_WINDOW_MS)
    expect(sink.sendRaw).not.toHaveBeenCalled()

    batcher.push(streamEvent('b'))
    batcher.dispose()
    vi.advanceTimersByTime(STREAM_EVENT_BATCH_WINDOW_MS)
    expect(sink.sendRaw).not.toHaveBeenCalled()
  })

  it('consumes but does not buffer when the session channel is stopped', () => {
    const sink = fakeSink()
    const batcher = createStreamEventBatcher('s1', sink, () => true)
    expect(batcher.push(streamEvent('a'))).toBe(true)
    batcher.flush('barrier')
    expect(sink.sendRaw).not.toHaveBeenCalled()
  })
})
