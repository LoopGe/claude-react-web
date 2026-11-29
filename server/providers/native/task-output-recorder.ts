// Durable spool recorder for one native task run (shell / monitor).
//
// One recorder per record, created in `runForeground` and fed by the same
// `ctx.onOutput` tap that feeds the live ring. It owns a streaming decoder per
// channel from the run's FIRST byte and two modes:
//
// 1. Buffered (foreground): keep the newest ≤ 256 KiB of decoded chunks in
//    memory, dropping the head like the ring does. No disk I/O at all — an
//    ordinary foreground Bash call, which is the overwhelming majority, pays
//    only bounded RAM and disappears at settle.
// 2. Durable (after detach): write the buffered chunks out, then stream every
//    further chunk into the run's segment writer.
//
// The handoff is NOT a decode boundary because the decoders never restart: a
// multi-byte character split across the switch decodes whole on the later
// chunk. (Seeding from the ring with fresh decoders would mint U+FFFD at the
// switch — that is the design this avoids.)
//
// The run directory is created with the first chunk actually written, so a
// backgrounded run that prints nothing leaves no directory and reads answer
// `available: false`.
//
// The producer is never awaited and never blocked: `push` is synchronous and
// only appends to a bounded array. Flushes hand the batch to the writer, whose
// own queue does the I/O (see server/task-output-store.ts).

import { TextDecoder } from 'node:util'
import {
  TASK_OUTPUT_PENDING_BYTES,
  TASK_OUTPUT_PRE_DETACH_BYTES,
  TASK_OUTPUT_WRITE_BATCH_BYTES,
  type TaskOutputChannel,
  type TaskOutputChunk,
} from '../../../shared/task-output.js'
import type { TaskOutputRunWriter } from '../../task-output-store.js'

/** Adjacent same-channel chunks merge up to this span (the ring's rule), so a
 *  byte-at-a-time writer does not produce one JSONL record per byte. */
const MERGE_SPAN_BYTES = 4 * 1024

/** Trailing flush of the write queue. `unref`'d: a pending batch must not keep
 *  the process alive. */
const FLUSH_MS = 100

export class TaskOutputRecorder {
  private readonly decoders: Record<TaskOutputChannel, TextDecoder> = {
    stdout: new TextDecoder('utf-8', { fatal: false }),
    stderr: new TextDecoder('utf-8', { fatal: false }),
  }
  private nextAt = 0
  /** Pre-detach tail (newest ≤ `TASK_OUTPUT_PRE_DETACH_BYTES`). */
  private buffer: TaskOutputChunk[] = []
  private bufferBytes = 0
  /** Chunks awaiting a disk write (durable mode only). */
  private pending: TaskOutputChunk[] = []
  private pendingBytes = 0
  /** Bytes dropped from the FRONT of `pending` under sustained backpressure. */
  private droppedBytes = 0
  private writer: TaskOutputRunWriter | null = null
  private durable = false
  private finished = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly openWriter: () => TaskOutputRunWriter | null) {}

  get isDurable(): boolean {
    return this.durable
  }

  get total(): number {
    return this.nextAt
  }

  /** Append one raw pipe chunk. Same `at` axis as the ring: one run-level
   *  counter both channels consume. Ignored once finalized. */
  push(channel: TaskOutputChannel, bytes: Uint8Array): void {
    if (this.finished || bytes.byteLength === 0) return
    const text = this.decoders[channel].decode(bytes, { stream: true })
    const chunk: TaskOutputChunk = { at: this.nextAt, bytes: bytes.byteLength, channel, text }
    this.nextAt += bytes.byteLength
    if (this.durable) this.pushPending(chunk)
    else this.pushBuffered(chunk)
  }

  /** Switch to durable mode once. The buffered tail is written first (so the
   *  pre-detach replay is on disk immediately), then the stream continues. */
  startDurable(): void {
    if (this.durable || this.finished) return
    this.durable = true
    const buffered = this.buffer
    this.buffer = []
    this.bufferBytes = 0
    for (const chunk of buffered) this.pushPending(chunk)
    if (this.pending.length > 0) this.flush()
  }

  /** End the run: drain the decoders into zero-byte trailing chunks (their
   *  bytes are already counted — the ring's `close()` rule), flush, and let the
   *  writer write `meta.json`. A run that settles while still buffered is
   *  discarded: nothing was written, so there is nothing to clean. Never
   *  rejects. */
  async finalize(opts: { exitCode?: number } = {}): Promise<void> {
    if (this.finished) return
    this.finished = true
    this.clearTimer()
    const tails: TaskOutputChunk[] = []
    for (const channel of ['stdout', 'stderr'] as const) {
      const rest = this.decoders[channel].decode()
      if (rest !== '') tails.push({ at: this.nextAt, bytes: 0, channel, text: rest })
    }
    if (!this.durable) {
      this.buffer = []
      this.bufferBytes = 0
      return
    }
    for (const chunk of tails) this.pushPending(chunk)
    this.flush()
    const writer = this.writer
    if (!writer) return
    await writer.finalize({ exitCode: opts.exitCode, droppedBytes: this.droppedBytes })
  }

  private pushBuffered(chunk: TaskOutputChunk): void {
    this.bufferBytes += chunk.bytes
    mergeInto(this.buffer, chunk)
    while (this.bufferBytes > TASK_OUTPUT_PRE_DETACH_BYTES) {
      const dropped = this.buffer.shift()
      if (!dropped) break
      this.bufferBytes -= dropped.bytes
    }
  }

  private pushPending(chunk: TaskOutputChunk): void {
    this.pendingBytes += chunk.bytes
    mergeInto(this.pending, chunk)
    // Bounded queue, tail fidelity over completeness: the hole left by a
    // dropped batch is self-describing through `at`, so a reader still sees
    // exactly where the missing bytes were.
    while (this.pendingBytes > TASK_OUTPUT_PENDING_BYTES) {
      const dropped = this.pending.shift()
      if (!dropped) break
      this.pendingBytes -= dropped.bytes
      this.droppedBytes += dropped.bytes
    }
    if (this.pendingBytes >= TASK_OUTPUT_WRITE_BATCH_BYTES) this.flush()
    else this.armTimer()
  }

  private flush(): void {
    this.clearTimer()
    if (this.pending.length === 0) return
    const batch = this.pending
    this.pending = []
    this.pendingBytes = 0
    if (!this.writer) this.writer = this.openWriter()
    this.writer?.append(batch)
  }

  private armTimer(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, FLUSH_MS)
    this.timer.unref?.()
  }

  private clearTimer(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
  }
}

/** Replace the tail with a merged copy when it is the same channel and stays
 *  within the merge span; a published chunk is never mutated. A zero-byte
 *  chunk (the decoder flush at close) always stands alone: its `at === total`
 *  position is the marker a reader uses to place that leftover text. */
function mergeInto(list: TaskOutputChunk[], chunk: TaskOutputChunk): void {
  const tail = list[list.length - 1]
  if (chunk.bytes > 0 && tail && tail.channel === chunk.channel && tail.bytes + chunk.bytes <= MERGE_SPAN_BYTES) {
    list[list.length - 1] = {
      at: tail.at,
      bytes: tail.bytes + chunk.bytes,
      channel: tail.channel,
      text: tail.text + chunk.text,
    }
    return
  }
  list.push(chunk)
}
