/** Protocol-neutral streaming IR. The turn loop (loop.ts) consumes ONLY
 *  these; each protocol adapter (P1: anthropic-stream.ts) translates its
 *  wire events into this shape. `raw` carries the protocol-native event for
 *  stream_event UI passthrough — the loop must never branch on it.
 *
 *  Deliberately imports NOTHING: this file lands in Task 2, before frames.ts
 *  (Task 3), and must typecheck alone. Usage is a self-contained partial. */
export type CanonicalUsagePartial = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export type CanonicalBlockStart =
  | { type: 'text' }
  | { type: 'thinking' }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: string; name: string }

export type CanonicalDelta =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'signature'; signature: string }
  | { type: 'tool_input'; json: string }

export type CanonicalEvent = (
  | { kind: 'message_start'; usage?: CanonicalUsagePartial }
  | { kind: 'block_start'; index: number; block: CanonicalBlockStart }
  | { kind: 'block_delta'; index: number; delta: CanonicalDelta }
  | { kind: 'block_end'; index: number }
  | { kind: 'message_end'; stopReason: string | null; usage?: CanonicalUsagePartial }
  /** Emitted by a restart-capable adapter when the response body is dropped
   *  mid-stream (after some events were already yielded) and the request is
   *  re-issued: it tells the sole streaming consumer (runTurn) to DISCARD the
   *  partial round's accumulators before the replayed `message_start` arrives.
   *  It is never a content event and must never reach the client as a
   *  raw-stream-event. Adapters only emit it when the caller opted in. */
  | { kind: 'restart' }
) & { raw?: unknown }
