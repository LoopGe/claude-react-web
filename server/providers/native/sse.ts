// server/providers/native/sse.ts
/** Minimal SSE parser: yields `{ event, data }` pairs from a byte stream.
 *  Handles CRLF, comment lines, and events split across chunks. */
import { SliceBudget } from '../../cooperative-yield.js'

export interface SseEvent {
  event: string
  data: unknown
}

export interface SseStreamOptions {
  /** Literal data payloads that are stream sentinels rather than JSON —
   *  OpenAI's `[DONE]`. Returned as the raw string; any other non-JSON data
   *  still throws 'invalid sse data'. */
  rawSentinels?: readonly string[]
  /** Coalesce adjacent `content_block_delta` events that arrive in the SAME
   *  read chunk into one event per (index, delta type) run. A read-chunk
   *  boundary always flushes, so no event is held back waiting for a timer
   *  and first-token latency is unchanged. */
  coalesceContentDeltas?: boolean
  /** Upper bound on the concatenated payload of one merged delta (default
   *  16 KiB). A merge that would exceed it starts a new event instead. */
  coalesceMaxChars?: number
}

const DELTA_PAYLOAD_FIELD = {
  text_delta: 'text',
  thinking_delta: 'thinking',
  signature_delta: 'signature',
  input_json_delta: 'partial_json',
} as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Merge `next` into `prev` when both are plain content_block_delta frames for
 *  the same block and delta kind. Returns false when the pair is not mergeable
 *  (the caller then keeps `next` as its own event). */
function mergeDeltaEvent(prev: SseEvent, next: SseEvent, maxChars: number): boolean {
  if (prev.event !== 'content_block_delta' || next.event !== 'content_block_delta') return false
  if (!isRecord(prev.data) || !isRecord(next.data)) return false
  if (prev.data.type !== 'content_block_delta' || next.data.type !== 'content_block_delta') return false
  if (typeof prev.data.index !== 'number' || prev.data.index !== next.data.index) return false
  const pd = prev.data.delta
  const nd = next.data.delta
  if (!isRecord(pd) || !isRecord(nd)) return false
  if (typeof pd.type !== 'string' || pd.type !== nd.type) return false
  const field = DELTA_PAYLOAD_FIELD[pd.type as keyof typeof DELTA_PAYLOAD_FIELD]
  if (!field) return false
  // Only merge plain frames: any extra top-level or delta fields whose
  // differing values would be dropped keep the events separate.
  if (
    Object.keys(prev.data).length !== 3
    || Object.keys(next.data).length !== 3
    || !('type' in prev.data) || !('index' in prev.data) || !('delta' in prev.data)
    || Object.keys(pd).length !== 2 || Object.keys(nd).length !== 2
    || !('type' in pd) || !(field in pd) || !(field in nd)
  ) return false
  const a = pd[field]
  const b = nd[field]
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a.length + b.length > maxChars) return false
  prev.data = { ...prev.data, delta: { ...pd, [field]: a + b } }
  return true
}

export async function* parseSseStream(body: ReadableStream<Uint8Array>, opts?: SseStreamOptions): AsyncIterable<SseEvent> {
  const decoder = new TextDecoder()
  const sliceBudget = new SliceBudget()
  const coalesce = opts?.coalesceContentDeltas === true
  const coalesceMaxChars = opts?.coalesceMaxChars ?? 16_384
  // Read via getReader()/read() rather than `for await (… of body)`: the DOM-lib
  // ReadableStream (this module is pulled into the browser tsconfig through a
  // src test's transitive import) has no [Symbol.asyncIterator], so the async
  // iterator form fails TS2504 there. The reader loop is portable across the
  // DOM and Node libs and behavior-identical.
  const reader = body.getReader()
  let buffer = ''
  let eventName = ''
  let dataLines: string[] = []
  try {
    for (;;) {
      const waitStartedAt = Date.now()
      const { done, value } = await reader.read()
      if (done || value === undefined) break
      sliceBudget.resetAfterWait(Date.now() - waitStartedAt)
      buffer += decoder.decode(value, { stream: true })
      // Events completed by this chunk, after optional delta coalescing. They
      // are yielded before the next read() so a stream that pauses never has
      // a completed event sitting in memory.
      const events: SseEvent[] = []
      let idx: number
      while ((idx = buffer.search(/\r?\n/)) >= 0) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + (buffer[idx] === '\r' ? 2 : 1))
        if (line.startsWith(':')) continue
        if (line.startsWith('event:')) eventName = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
        else if (line === '') {
          if (dataLines.length > 0) {
            const raw = dataLines.join('\n')
            let data: unknown
            try {
              data = JSON.parse(raw)
            } catch {
              if (opts?.rawSentinels?.includes(raw)) data = raw
              else throw new Error('invalid sse data')
            }
            const ev: SseEvent = { event: eventName, data }
            const prev = events[events.length - 1]
            if (!coalesce || !prev || !mergeDeltaEvent(prev, ev, coalesceMaxChars)) events.push(ev)
          }
          eventName = ''
          dataLines = []
        }
      }
      for (const ev of events) {
        await sliceBudget.beforeWork()
        yield ev
      }
    }
  } finally {
    reader.releaseLock()
  }
}
