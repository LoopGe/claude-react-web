// Host-side event validator for transcript proposals. This is the trust
// boundary: an importer may fabricate content, but it may not smuggle a
// header, a session-control event, a non-contiguous sequence, or an event
// shape the native replay would reject. Validation is whole-proposal: the
// first violation refuses everything, so a caller never publishes a prefix.

import { parseEventLineV3 } from '../providers/native/session-log/format.js'
import type { NativeSessionEvent } from '../providers/native/vocabulary/session-event.js'

/** History-bearing event types only. Header / approval / permission /
 *  queue-control / status events are host lifecycle, not importable history. */
const ALLOWED_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'tool/result',
  'session/compact',
])

/** Hard ceiling; a proposal larger than this is refused before any write. */
export const MAX_IMPORTED_EVENTS = 200_000

export type TranscriptValidation =
  | { ok: true; events: NativeSessionEvent[] }
  | { ok: false; reason: string; index?: number }

function refuse(reason: string, index?: number): TranscriptValidation {
  return { ok: false, reason, ...(index === undefined ? {} : { index }) }
}

/** Validate a proposal and renumber/normalize it to a contiguous v3 sequence.
 *  Adapters may return events with or without `seq`; a supplied `seq` must
 *  match its array position, so silently reordered arrays are refused rather
 *  than published under the wrong ordinals. */
export function validateTranscriptEvents(input: readonly unknown[], sessionId: string): TranscriptValidation {
  if (!Array.isArray(input)) return refuse('events must be an array')
  if (input.length > MAX_IMPORTED_EVENTS) {
    return refuse(`too many events (${input.length} > ${MAX_IMPORTED_EVENTS})`, MAX_IMPORTED_EVENTS)
  }
  const events: NativeSessionEvent[] = []
  for (let i = 0; i < input.length; i++) {
    const raw = input[i]
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return refuse('event must be an object', i)
    }
    const record = raw as Record<string, unknown>
    const type = record.type
    if (typeof type !== 'string') return refuse('event type must be a string', i)
    if (!ALLOWED_EVENT_TYPES.has(type)) {
      return refuse(`event type '${type}' is not importable history`, i)
    }
    if (record.seq !== undefined && record.seq !== i) {
      return refuse(`event seq mismatch: expected ${i}, got ${String(record.seq)}`, i)
    }
    // The parser owns the authoritative schema check. Serialize/re-parse is
    // deliberate: it exercises the same envelope/content validation a real
    // log read uses, including unknown-field rejection.
    try {
      events.push(parseEventLineV3({ ...record, seq: i }, i, sessionId, `import:${sessionId}`))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return refuse(message, i)
    }
  }
  return { ok: true, events }
}
