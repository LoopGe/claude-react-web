// Live stream-event batching for the frame bridge (capability streamEventsV1).
// Extracted from frame-bridge.ts as a standalone connection-scoped batcher so
// timing, caps and payload extraction are unit-testable without WebSocket
// plumbing.

import type { WsStreamEventItem, WsStreamEvents } from './ws-protocol.js'
import type { FrameSink } from './frame-bridge-helpers.js'
import { metrics } from './metrics.js'

// ?? Live stream-event batching (capability streamEventsV1)
// Ephemeral `stream_event` deltas are coalesced per connection/session into
// `stream-events` frames (see shared/ws-protocol.ts). One animation-frame
// window keeps first-token latency bounded while collapsing bursts; the
// count/bytes caps keep a single frame bounded. Legacy connections (no
// capability) keep the per-event `message` path untouched.

export const STREAM_EVENT_BATCH_WINDOW_MS = 16
export const STREAM_EVENT_BATCH_MAX_ITEMS = 16
export const STREAM_EVENT_BATCH_MAX_CHARS = 256 * 1024

export type StreamEventBatchFlushReason = 'window' | 'count' | 'bytes' | 'barrier' | 'teardown'

interface ExtractedStreamEvent {
  item: WsStreamEventItem
  chars: number
}

/** Extract the wire item for one SDK `stream_event` object; null = not a
 *  batchable stream event. */
function extractStreamEventItem(value: unknown): ExtractedStreamEvent | null {
  if (!value || typeof value !== 'object') return null
  const msg = value as {
    type?: unknown
    parent_tool_use_id?: unknown
    uuid?: unknown
    receivedAt?: unknown
    event?: unknown
  }
  if (msg.type !== 'stream_event' || !('event' in msg)) return null
  const item: WsStreamEventItem = {
    ...(typeof msg.parent_tool_use_id === 'string' || msg.parent_tool_use_id === null
      ? { parent_tool_use_id: msg.parent_tool_use_id }
      : {}),
    ...(typeof msg.uuid === 'string' ? { uuid: msg.uuid } : {}),
    ...(typeof msg.receivedAt === 'number' ? { receivedAt: msg.receivedAt } : {}),
    event: msg.event,
  }
  return { item, chars: estimateStreamEventChars(msg.event) }
}

/** Cheap payload-size estimate for the per-batch byte cap (avoids a
 *  JSON.stringify per event that would defeat the batch-serialization win). */
function estimateStreamEventChars(event: unknown): number {
  if (!event || typeof event !== 'object') return 64
  const ev = event as Record<string, unknown>
  let chars = 128
  const addStrings = (obj: unknown, keys: readonly string[]): void => {
    if (!obj || typeof obj !== 'object') return
    const rec = obj as Record<string, unknown>
    for (const key of keys) {
      const v = rec[key]
      if (typeof v === 'string') chars += v.length
    }
  }
  addStrings(ev.delta, ['text', 'thinking', 'partial_json', 'signature'])
  addStrings(ev.content_block, ['text', 'thinking', 'partial_json'])
  addStrings(ev.message, ['id'])
  return chars
}

export interface StreamEventBatcher {
  /** Buffer one SDK message when it is a batchable stream_event. Returns
   *  true when consumed into the batch (false = caller sends normally). */
  push(value: unknown): boolean
  /** Flush any pending batch now (no-op when empty). */
  flush(reason: StreamEventBatchFlushReason): void
  /** Drop pending items + timer without sending (teardown). */
  dispose(): void
}

export function createStreamEventBatcher(
  sessionId: string,
  sink: FrameSink,
  isStopped: () => boolean,
): StreamEventBatcher {
  let pending: WsStreamEventItem[] = []
  let pendingChars = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const flush = (reason: StreamEventBatchFlushReason): void => {
    clearTimer()
    if (pending.length === 0) return
    const items = pending
    pending = []
    pendingChars = 0
    if (reason === 'teardown' || isStopped()) return
    const started = performance.now()
    const frame: WsStreamEvents = { kind: 'stream-events', sessionId, items }
    const json = JSON.stringify(frame)
    metrics.observe('ws_stream_event_batch_serialize_ms', performance.now() - started)
    metrics.count('ws_stream_event_batches')
    metrics.count('ws_stream_event_batch_items', undefined, items.length)
    metrics.count('ws_stream_event_batch_flushes', { reason })
    metrics.observe('ws_stream_event_batch_size', items.length)
    sink.sendRaw(json, 'stream-events')
  }

  const arm = (): void => {
    if (timer !== null) return
    timer = setTimeout(() => {
      timer = null
      flush('window')
    }, STREAM_EVENT_BATCH_WINDOW_MS)
    // Never hold the process open solely to drain a batch timer.
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref()
    }
  }

  return {
    push(value) {
      const extracted = extractStreamEventItem(value)
      if (!extracted) return false
      if (isStopped()) return true
      if (pending.length === 0) arm()
      pending.push(extracted.item)
      pendingChars += extracted.chars
      if (pending.length >= STREAM_EVENT_BATCH_MAX_ITEMS) flush('count')
      else if (pendingChars >= STREAM_EVENT_BATCH_MAX_CHARS) flush('bytes')
      return true
    },
    flush,
    dispose() {
      clearTimer()
      pending = []
      pendingChars = 0
    },
  }
}
