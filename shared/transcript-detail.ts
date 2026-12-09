// Shared transcript detail levels. The server validates the persisted value;
// the client maps it to a presentation policy (see
// src/components/message-list/transcript-presentation.tsx).
//
// Compact  — fold completed work immediately; intermediate replies fold too.
// Standard — fold completed work after a short hold; reasoning preview.
// Detailed — completed work starts open; still user-collapsible.
// Classic  — the pre-Work-Run layout: no Work Run grouping, tool groups still fold.
// Verbose  — no Work Run grouping; tool rows are flat.

export const TRANSCRIPT_DETAIL_MODES = [
  'compact',
  'standard',
  'detailed',
  'classic',
  'verbose',
] as const

export type TranscriptDetailMode = typeof TRANSCRIPT_DETAIL_MODES[number]

export const DEFAULT_TRANSCRIPT_DETAIL: TranscriptDetailMode = 'standard'

export function isTranscriptDetailMode(value: unknown): value is TranscriptDetailMode {
  return typeof value === 'string'
    && (TRANSCRIPT_DETAIL_MODES as readonly string[]).includes(value)
}