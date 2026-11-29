// Shared live-task-output vocabulary (native provider → Tasks panel).
//
// The native provider keeps a bounded per-run tail of a background shell's
// stdout/stderr (see `server/providers/native/task-output-ring.ts`) and, once
// the run is backgrounded, a bounded on-disk spool of the same chunks (see
// `server/task-output-store.ts`). This module holds the shapes both sides
// share — the ring snapshot, the subscription delta, the paged read, the
// channel name — plus the budgets that bound them.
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

// ---------------------------------------------------------------------------
// Phase 2 — durable spool budgets.
//
// Deliberately one notch under the 2026-11-14 model (64 MiB/run,
// 256 MiB/session, process-wide ledger): Phase 2 has no ledger and no eviction
// bandwidth budget, so a laptop session must not be able to park half a
// gigabyte under `~/.claude-react-web` because five chatty watchers ran.
// They are constants, so Phase 3 can raise them together with the ledger.

/** Retained bytes per run (head-first eviction, by segment). */
export const TASK_OUTPUT_RUN_BYTES = 16 * 1024 * 1024

/** Retained bytes per session across all runs (evicts finalized runs first). */
export const TASK_OUTPUT_SESSION_BYTES = 64 * 1024 * 1024

/** Raw span per segment file; a segment is never rewritten, only deleted. */
export const TASK_OUTPUT_SEGMENT_BYTES = 1024 * 1024

/** Default page budget of one read (client "Load earlier"). */
export const TASK_OUTPUT_PAGE_BYTES = 128 * 1024

/** Hard ceiling for a caller-requested page budget. */
export const TASK_OUTPUT_PAGE_MAX_BYTES = 512 * 1024

/** Record-count backstop of one page, so 1-byte chunks cannot explode it. */
export const TASK_OUTPUT_PAGE_MAX_CHUNKS = 2048

/** Bytes a recorder buffers before detach (see `task-output-recorder.ts`). */
export const TASK_OUTPUT_PRE_DETACH_BYTES = 256 * 1024

/** Pending writer bytes that force an immediate flush (else the 100 ms timer). */
export const TASK_OUTPUT_WRITE_BATCH_BYTES = 256 * 1024

/** Ceiling on un-flushed chunks; past it the OLDEST pending chunk is dropped. */
export const TASK_OUTPUT_PENDING_BYTES = 512 * 1024

/** One page of a run's durable spool — the answer to a "load earlier" read. */
export interface TaskOutputPage {
  available: true
  taskId: string
  /** First retained `at`; 0 means nothing was dropped from the head. */
  earliest: number
  /** Next unassigned `at` (the run's raw-byte length as far as the spool knows). */
  total: number
  /** `at` of the first returned chunk; equals the requested `before` when empty. */
  pageStart: number
  /** Ascending, each `at` below `before`, within the page budget. */
  chunks: TaskOutputChunk[]
  /** `earliest > 0`: bytes older than that are gone from the spool. */
  pruned: boolean
  /** The run finalized (`meta.json` was written). */
  complete: boolean
  exitCode?: number
  /** Bytes the writer dropped under sustained backpressure. */
  droppedBytes?: number
  /** Terminal write failure (ENOSPC, revoked directory, …). */
  error?: string
}

/** No run directory: never spooled, or already evicted. */
export interface TaskOutputUnavailable {
  available: false
  taskId: string
  reason: 'none'
}

export type TaskOutputRead = TaskOutputPage | TaskOutputUnavailable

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
