// Shared live-task-output vocabulary (native provider → Tasks panel).
//
// The native provider keeps a bounded per-run tail of a background shell's
// stdout/stderr (see `server/providers/native/task-output-ring.ts`). This
// module holds the wire-neutral shapes both sides share — the ring snapshot,
// the subscription delta, the channel name — plus the budgets that bound
// them. Nothing here is persisted: the tail exists for a live viewer and is
// freed with the task record.
//
// Offsets are absolute RAW BYTE offsets on one run-level axis shared by both
// channels. `bytes` lets a reader advance its cursor without decoding
// anything (a chunk's text may be empty when it ended mid-code-point).

export const TASK_OUTPUT_CHANNELS = ['stdout', 'stderr'] as const
export type TaskOutputChannel = (typeof TASK_OUTPUT_CHANNELS)[number]

/** Bytes a run's ring retains (dropped head-first beyond this). */
export const DEFAULT_TASK_OUTPUT_RING_BYTES = 256 * 1024

/** Bytes one incremental delta frame may carry. A burst is coalesced to its
 *  newest span; the skipped middle is already outside a tail view's interest
 *  and is reported as `lossy`. */
export const TASK_OUTPUT_FRAME_BYTES = 32 * 1024

/** Bytes the `reset` snapshot may carry (the client keeps ≤128 KiB UTF-16
 *  anyway, so a bigger snapshot only costs transport). */
export const TASK_OUTPUT_SNAPSHOT_BYTES = 128 * 1024

export interface TaskOutputChunk {
  /** Absolute run-level byte offset of this chunk's first byte. */
  at: number
  /** Raw byte span. 0 only for the decoder-flush tail at close. */
  bytes: number
  channel: TaskOutputChannel
  /** Decoded UTF-8 for this span; '' when the span ended mid-code-point. */
  text: string
}

export interface TaskOutputSnapshot {
  earliest: number
  total: number
  chunks: TaskOutputChunk[]
  /** The requested anchor was below `earliest`: bytes before it are gone. */
  lossy: boolean
  /** The requested anchor was beyond `total`: the reader must re-anchor. */
  cursorAhead: boolean
}

/** One subscription item: a full snapshot (`reset: true`) or an increment.
 *  `closed: true` is the run's final item — the text stays on screen, only
 *  the live indicator ends. */
export interface TaskOutputDelta {
  reset: boolean
  earliest: number
  total: number
  /** A gap the client must mark: bytes between its cursor and `earliest`,
  *  or a burst coalesced out of this frame. */
  lossy?: boolean
  closed?: boolean
  chunks: TaskOutputChunk[]
}

/** Keep the newest chunks whose cumulative raw span fits `maxBytes` (always
 *  at least the last chunk). `trimmed` reports whether anything was dropped —
 *  the caller turns that into a `lossy` marker. */
export function trimTaskOutputChunks(
  chunks: readonly TaskOutputChunk[],
  maxBytes: number,
): { chunks: TaskOutputChunk[]; trimmed: boolean } {
  let kept = 0
  let start = chunks.length
  for (let i = chunks.length - 1; i >= 0; i--) {
    const bytes = chunks[i].bytes
    if (start !== chunks.length && kept + bytes > maxBytes) break
    kept += bytes
    start = i
  }
  return { chunks: chunks.slice(start), trimmed: start > 0 }
}
