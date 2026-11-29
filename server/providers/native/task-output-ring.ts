// Bounded live-output ring for one native task run (shell / monitor).
//
// The native provider owns the child process pipes, so stdout/stderr bytes
// arrive while the command runs — the exact capability the frozen
// task-output proposal (`docs/superpowers/specs/2026-11-14-task-output-…`)
// keeps waiting on from the Claude CLI. This is the tail-scale subset of
// that model: one ring per run, absolute byte offsets on a SINGLE run-level
// axis, an explicit `earliest` / `lossy` story, and nothing else.
//
// Offsets: `at` is the absolute byte offset of the chunk's first raw byte on
// the run-level axis shared by BOTH channels (each push consumes the next
// range regardless of channel). That makes the merged view totally ordered
// and lets a reader tell "between at and earliest = contiguous" from "below
// earliest = gone" without a decoded-length ↔ raw-byte mapping.
//
// Decoding: one streaming TextDecoder per channel, so a multi-byte character
// split across two pipe chunks is emitted once, whole, on the later chunk.
// A chunk whose decode yields nothing (a partial code point) still advances
// the byte axis — `text` may be '' while `bytes` is 1.
//
// Immutability: published chunks are never mutated. Merging replaces the
// tail chunk with a new object, so a snapshot handed to a subscriber keeps
// meaning exactly what it meant when it was read.

import { TextDecoder } from 'node:util'
import { DEFAULT_TASK_OUTPUT_RING_BYTES } from '../../../shared/task-output.js'
import type { TaskOutputChannel, TaskOutputChunk, TaskOutputSnapshot } from '../../../shared/task-output.js'

/** Adjacent same-channel bytes merge up to this span, so a byte-at-a-time
 *  writer (`yes`, a progress ticker) does not create one object per byte. */
const MERGE_SPAN_BYTES = 4 * 1024

/** Chunk-count backstop. The byte capacity alone is not enough when both
 *  channels interleave in tiny pieces (1 byte each alternates forever, so no
 *  neighbour ever merges): over this count the OLDEST chunk is dropped and
 *  `earliest` advances. Dropping is honest; merging across a gap is not. */
const MAX_CHUNKS = 4096

export class TaskOutputRing {
  private readonly chunks: TaskOutputChunk[] = []
  private readonly decoders: Record<TaskOutputChannel, TextDecoder> = {
    stdout: new TextDecoder('utf-8', { fatal: false }),
    stderr: new TextDecoder('utf-8', { fatal: false }),
  }
  private keptBytes = 0
  private nextAt = 0
  private closed = false

  constructor(private readonly capacityBytes: number = DEFAULT_TASK_OUTPUT_RING_BYTES) {}

  get total(): number {
    return this.nextAt
  }

  get earliest(): number {
    return this.chunks[0]?.at ?? this.nextAt
  }

  /** Append one raw pipe chunk. Ignored after {@link close}: the run's stream
   *  is finished, and a late byte would land after the closed frame. */
  push(channel: TaskOutputChannel, bytes: Uint8Array): void {
    if (this.closed || bytes.byteLength === 0) return
    const text = this.decoders[channel].decode(bytes, { stream: true })
    const at = this.nextAt
    const length = bytes.byteLength
    this.nextAt += length
    this.keptBytes += length

    const tail = this.chunks[this.chunks.length - 1]
    if (tail && tail.channel === channel && tail.bytes + length <= MERGE_SPAN_BYTES) {
      // Replace, never mutate: `tail` may already belong to a snapshot a
      // subscriber is holding.
      this.chunks[this.chunks.length - 1] = {
        at: tail.at,
        bytes: tail.bytes + length,
        channel,
        text: tail.text + text,
      }
    } else {
      this.chunks.push({ at, bytes: length, channel, text })
    }
    this.dropUntilWithinBudget()
  }

  /** Non-consuming read of everything retained at or after `from` (default:
  *  the whole retained tail). Never waits, never blocks a producer.
  *
  *  - `from < earliest` → `lossy: true`; bytes in `[from, earliest)` are gone.
  *  - `from > total` → `cursorAhead: true`, no chunks: a future offset must
  *    re-anchor instead of being parked (that is how a silent gap forms). */
  readFrom(from?: number): TaskOutputSnapshot {
    const earliest = this.earliest
    const total = this.nextAt
    const anchor = from ?? earliest
    if (anchor > total) {
      return { earliest, total, chunks: [], lossy: false, cursorAhead: true }
    }
    const start = Math.max(anchor, earliest)
    const chunks = this.chunks.filter((chunk) => (
      // A straddling chunk (the anchor landed inside it) is returned whole:
      // the client cursor only ever sits on a chunk boundary, so this is the
      // recovery case, not the steady state.
      chunk.at + chunk.bytes > start ||
      // A zero-byte trailing chunk (decoder flush at close) sits exactly at
      // `total` and carries text that belongs to the previous chunk's bytes.
      (chunk.bytes === 0 && chunk.at >= start)
    ))
    return {
      earliest,
      total,
      chunks: chunks.map((chunk) => ({ ...chunk })),
      lossy: anchor < earliest,
      cursorAhead: false,
    }
  }

  /** End the stream: drain each decoder's trailing state into a zero-byte
  *  chunk (its bytes were already counted) and refuse further pushes. */
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const channel of ['stdout', 'stderr'] as const) {
      const rest = this.decoders[channel].decode()
      if (rest === '') continue
      this.chunks.push({ at: this.nextAt, bytes: 0, channel, text: rest })
    }
  }

  get isClosed(): boolean {
    return this.closed
  }

  private dropUntilWithinBudget(): void {
    while (this.keptBytes > this.capacityBytes || this.chunks.length > MAX_CHUNKS) {
      const dropped = this.chunks.shift()
      if (!dropped) return
      this.keptBytes -= dropped.bytes
    }
  }
}
