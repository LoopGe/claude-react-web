// server/subagent-transcript-hub.ts
//
// The HOST wire vocabulary for real-time subagent transcript streaming: the
// frame a subscriber receives and the subscription handle. The transport
// (ws.ts / frame-bridge.ts) and the provider-side source speak these types;
// the neutral core is banned from importing them (see
// providers/native/vocabulary/neutrality.test.ts).
//
// The producer is the provider's own source: native's
// NativeSubagentTranscriptSource projects the neutral subagent log onto this
// contract and owns the live subscription lifecycle.

import type { SubagentTranscriptSource } from './subagent-transcript-source.js'

export interface SubagentTranscriptFrame {
  sessionId: string
  agentId: string
  reset: boolean
  frames: unknown[]
}

export interface SubagentTranscriptSub {
  iterable: AsyncIterable<SubagentTranscriptFrame>
  unsubscribe: () => void
}

/** A transcript source with a teardown hook — the shape the WS transport
 *  holds for the process lifetime. */
export interface SubagentTranscriptHub extends SubagentTranscriptSource {
  close(): void
}
