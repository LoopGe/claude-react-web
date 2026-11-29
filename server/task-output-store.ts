// Durable per-run spool of a native background task's decoded output.
//
// One directory per run, directly under <stateDir>/task-outputs:
//
//   task-outputs/<sessionId>/<taskId>/000000000000000.jsonl
//   task-outputs/<sessionId>/<taskId>/0000000001048576.jsonl
//   task-outputs/<sessionId>/<taskId>/meta.json
//
// Each segment is append-only JSONL of decoded chunks
// (`{at,c,n,t}` — see shared/task-output.ts for the `at` axis), named by the
// `at` of its first record zero-padded to 15 digits, so lexical file order is
// offset order. Deleting a run's head is therefore an unlink of the oldest
// file, never a rewrite, and `total` never regresses.
//
// JSONL, not a framed binary format: a torn last line is a crash artifact,
// not corruption — the reader cuts at the last `\n` and skips it. Every
// record carries its own `at`, so a hole left by a dropped batch is visible
// from the data alone and needs no repair pass.
//
// Reads are byte-window pages served straight from these files, so a dormant
// or restarted session can answer them without ever waking a provider — the
// same rule `readTaskResult` follows for the capped result string.
//
// This module owns every spool path, the writer (segments + meta), retention
// (per run by segment, per session by run directory), and the reads. The
// native provider's `task-output-recorder` owns the decode/batch policy on
// top of a writer; nothing else may touch these files.

import { promises as fs } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomic } from './json-file-store.js'
import {
  TASK_OUTPUT_CHANNELS,
  TASK_OUTPUT_MODEL_PAGE_BYTES,
  TASK_OUTPUT_MODEL_PAGE_MAX_BYTES,
  TASK_OUTPUT_PAGE_BYTES,
  TASK_OUTPUT_PAGE_MAX_BYTES,
  TASK_OUTPUT_PAGE_MAX_CHUNKS,
  TASK_OUTPUT_RUN_BYTES,
  TASK_OUTPUT_SEGMENT_BYTES,
  TASK_OUTPUT_SESSION_BYTES,
  type TaskOutputChannel,
  type TaskOutputChunk,
  type TaskOutputFacts,
  type TaskOutputPage,
  type TaskOutputRead,
  type TaskOutputSlice,
  type TaskOutputUnavailable,
} from '../shared/task-output.js'

/** Every id that may become a path segment must pass this. Anything else is
 *  treated as "no spool" rather than sanitized — a hostile id must not be able
 *  to steer a path or a delete, and a sanitized one would silently alias. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/

const SEGMENT_FILE = /^([0-9]{15})\.jsonl$/
const SEGMENT_PAD = 15
const META_FILE = 'meta.json'

/** At most this many segment files are slurped for one page (1 MiB each). */
const READ_MAX_SEGMENTS = 4

/** Coalesce a burst of finalizes (a batch of quick background tasks) into one
 *  session-size pass instead of one directory walk per settle. */
const SESSION_PRUNE_DEBOUNCE_MS = 1000

interface SegmentFile {
  name: string
  /** `at` of this segment's first record (its 15-digit name). */
  start: number
}

interface SpoolRecord {
  at: number
  c: TaskOutputChannel
  n: number
  t: string
}

interface SpoolMeta {
  closed?: boolean
  finalizedAt?: number
  total?: number
  earliest?: number
  exitCode?: number
  droppedBytes?: number
  error?: string
}

export function isValidTaskOutputId(id: unknown): boolean {
  return typeof id === 'string' && SAFE_ID.test(id)
}

function segmentName(at: number): string {
  return `${String(at).padStart(SEGMENT_PAD, '0')}.jsonl`
}

/** Parse a segment body. Cuts at the last newline (a concurrent append can
 *  leave a partial line) and skips unparseable lines; every field is validated
 *  so a hand-edited file degrades to skipped records, not to a thrown read. */
function decodeSegment(raw: string): SpoolRecord[] {
  const cut = raw.lastIndexOf('\n')
  if (cut < 0) return []
  const out: SpoolRecord[] = []
  for (const line of raw.slice(0, cut).split('\n')) {
    if (line === '') continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof value !== 'object' || value === null) continue
    const rec = value as Partial<SpoolRecord>
    if (!Number.isSafeInteger(rec.at) || (rec.at as number) < 0) continue
    if (!Number.isSafeInteger(rec.n) || (rec.n as number) < 0) continue
    if (typeof rec.t !== 'string') continue
    if (!TASK_OUTPUT_CHANNELS.includes(rec.c as TaskOutputChannel)) continue
    out.push({ at: rec.at as number, c: rec.c as TaskOutputChannel, n: rec.n as number, t: rec.t })
  }
  return out
}

function clampBudget(bytes: number | undefined): number {
  if (bytes === undefined || !Number.isFinite(bytes)) return TASK_OUTPUT_PAGE_BYTES
  return Math.min(TASK_OUTPUT_PAGE_MAX_BYTES, Math.max(1, Math.floor(bytes)))
}

/** The model-facing page budget: far smaller than the panel's, clamped to both
 *  ends so a hostile `bytes` can neither return nothing nor a transcript-filling
 *  page. */
function clampModelBudget(bytes: number | undefined): number {
  if (bytes === undefined || !Number.isFinite(bytes)) return TASK_OUTPUT_MODEL_PAGE_BYTES
  return Math.min(TASK_OUTPUT_MODEL_PAGE_MAX_BYTES, Math.max(1, Math.floor(bytes)))
}

export interface TaskOutputStoreOptions {
  runBytes?: number
  segmentBytes?: number
  sessionBytes?: number
  sessionPruneDebounceMs?: number
}

/** One run's writer: serialized appends, segment rollover, per-run head
 *  eviction, and the one-shot `meta.json`. Construct via `TaskOutputStore`. */
export class TaskOutputRunWriter {
  private handle: FileHandle | null = null
  private readonly segments: Array<{ at: number; bytes: number }> = []
  /** Next unassigned `at` — the run's total as far as this writer knows. */
  private nextAt = 0
  private chain: Promise<void> = Promise.resolve()
  private closed = false
  private failure: string | null = null

  constructor(
    private readonly dir: string,
    private readonly opts: {
      segmentBytes: number
      runBytes: number
      /** Gate re-checked before the first mkdir and before every batch: a
       *  session deleted while chunks were pending must not resurrect its
       *  directory. */
      canWrite: () => boolean
      onFinalized: () => void
    },
  ) {}

  get error(): string | null {
    return this.failure
  }

  /** Producer-side entry: never throws, never awaits. Work is serialized on
   *  an internal chain so a slow disk only grows the chain, not the tool. */
  append(chunks: readonly TaskOutputChunk[]): void {
    if (this.closed || chunks.length === 0) return
    for (const chunk of chunks) {
      if (Number.isSafeInteger(chunk.at) && chunk.at + chunk.bytes > this.nextAt) {
        this.nextAt = chunk.at + chunk.bytes
      }
    }
    this.chain = this.chain.then(() => this.write(chunks), () => this.write(chunks))
  }

  /** Close the segments, write `meta.json` once, and settle the queue. Resolves
   *  after every queued append has landed, so a read right after settle sees
   *  the whole run. Never rejects. */
  finalize(meta: { exitCode?: number; droppedBytes?: number } = {}): Promise<void> {
    this.closed = true
    return this.chain
      .then(async () => {
        await this.closeHandle()
        if (this.segments.length === 0) return
        const payload: SpoolMeta = {
          closed: true,
          finalizedAt: Date.now(),
          total: this.nextAt,
          earliest: this.segments[0].at,
          ...(meta.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
          ...(meta.droppedBytes ? { droppedBytes: meta.droppedBytes } : {}),
          ...(this.failure ? { error: this.failure } : {}),
        }
        await writeAtomic(this.dir, join(this.dir, META_FILE), payload).catch(() => {})
      })
      .catch(() => {})
      .then(() => {
        this.opts.onFinalized()
      })
  }

  /** Drop the queue and the handle without a meta write (never used for a
   *  run that will be read; kept for teardown safety). */
  dispose(): Promise<void> {
    this.closed = true
    return this.chain.then(async () => this.closeHandle()).catch(() => {})
  }

  private async write(chunks: readonly TaskOutputChunk[]): Promise<void> {
    // `closed` only gates NEW appends (`append`): a batch queued before
    // finalize still has to land, and finalize awaits this chain.
    if (this.failure) return
    if (!this.opts.canWrite()) return
    try {
      for (const chunk of chunks) {
        const line = Buffer.from(
          JSON.stringify({ at: chunk.at, c: chunk.channel, n: chunk.bytes, t: chunk.text }) + '\n',
          'utf8',
        )
        if (!this.handle) {
          await this.openSegment(chunk.at)
        } else {
          const current = this.segments[this.segments.length - 1]
          if (current.bytes > 0 && current.bytes + line.length > this.opts.segmentBytes) {
            await this.rollSegment(chunk.at)
          }
        }
        const handle = this.handle
        if (!handle) continue
        await handle.write(line)
        this.segments[this.segments.length - 1].bytes += line.length
      }
      await this.enforceRunCap()
    } catch (err) {
      // A dead writer must not keep retrying (nor block the producer): mark it
      // and let `finalize` record the failure in meta.json. The live tail is
      // unaffected — the ring is a separate path.
      this.failure = err instanceof Error ? err.message : String(err)
      await this.closeHandle()
    }
  }

  private async openSegment(at: number): Promise<void> {
    if (this.segments.length === 0) await this.clearPredecessor()
    await fs.mkdir(this.dir, { recursive: true })
    this.handle = await fs.open(join(this.dir, segmentName(at)), 'a')
    this.segments.push({ at, bytes: 0 })
  }

  /** A re-used task id (a resumed monitor, a replayed tool call after a
   *  respawn) must not append into the previous run's segments: `at` is ONE
   *  run's axis, and a shared file would duplicate offsets and blend two runs
   *  into one page. This writer is the run directory's only producer, so
   *  anything already there is a predecessor — closed, or left behind by a
   *  crash — and is dropped before the first segment lands. */
  private async clearPredecessor(): Promise<void> {
    try {
      const names = await fs.readdir(this.dir)
      if (!names.some((name) => name === META_FILE || SEGMENT_FILE.test(name))) return
      await fs.rm(this.dir, { recursive: true, force: true })
    } catch {
      /* nothing there (ENOENT), or unreadable: the mkdir below decides */
    }
  }

  private async rollSegment(at: number): Promise<void> {
    await this.closeHandle()
    await this.openSegment(at)
  }

  private async closeHandle(): Promise<void> {
    const handle = this.handle
    this.handle = null
    if (!handle) return
    try {
      await handle.close()
    } catch {
      /* already closed / revoked */
    }
  }

  /** Head eviction, per run. The newest segment is never deleted and `total`
   *  is untouched, so the next read simply reports a later `earliest`. */
  private async enforceRunCap(): Promise<void> {
    let total = this.segments.reduce((sum, seg) => sum + seg.bytes, 0)
    while (this.segments.length > 1 && total > this.opts.runBytes) {
      const oldest = this.segments[0]
      await fs.rm(join(this.dir, segmentName(oldest.at)), { force: true }).catch(() => {})
      this.segments.shift()
      total -= oldest.bytes
    }
  }
}

export class TaskOutputStore {
  private readonly root: string | null
  private readonly runBytes: number
  private readonly segmentBytes: number
  private readonly sessionBytes: number
  private readonly pruneDebounceMs: number
  private readonly pruneTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Deleted sessions/runs stay tombstoned so a queued write (or a reconnect)
   *  cannot resurrect a directory the user just removed. */
  private readonly removedSessions = new Set<string>()
  private readonly removedRuns = new Set<string>()
  /** One orphan sweep per session per process (§C: no startup scan). */
  private readonly reconciled = new Set<string>()

  constructor(stateDir: string | undefined, opts: TaskOutputStoreOptions = {}) {
    this.root = stateDir ? join(stateDir, 'task-outputs') : null
    this.runBytes = opts.runBytes ?? TASK_OUTPUT_RUN_BYTES
    this.segmentBytes = opts.segmentBytes ?? TASK_OUTPUT_SEGMENT_BYTES
    this.sessionBytes = opts.sessionBytes ?? TASK_OUTPUT_SESSION_BYTES
    this.pruneDebounceMs = opts.sessionPruneDebounceMs ?? SESSION_PRUNE_DEBOUNCE_MS
  }

  get enabled(): boolean {
    return this.root !== null
  }

  /** A run's writer, or null when the spool is disabled / the ids are unsafe /
   *  the run was just deleted. */
  writer(sessionId: string, taskId: string): TaskOutputRunWriter | null {
    const root = this.root
    if (!root || !isValidTaskOutputId(sessionId) || !isValidTaskOutputId(taskId)) return null
    const runKey = this.runKey(sessionId, taskId)
    if (this.removedSessions.has(sessionId) || this.removedRuns.has(runKey)) return null
    return new TaskOutputRunWriter(join(root, sessionId, taskId), {
      segmentBytes: this.segmentBytes,
      runBytes: this.runBytes,
      canWrite: () => !this.removedSessions.has(sessionId) && !this.removedRuns.has(runKey),
      onFinalized: () => this.scheduleSessionPrune(sessionId),
    })
  }

  /** One page of a run's spool. Never throws: an unreadable / absent run is
   *  `available: false`, and a segment collected mid-read is skipped. */
  async read(
    sessionId: string,
    taskId: string,
    opts: { before?: number; bytes?: number } = {},
  ): Promise<TaskOutputRead> {
    const unavailable: TaskOutputRead = { available: false, taskId, reason: 'none' }
    const root = this.root
    if (!root || !isValidTaskOutputId(sessionId) || !isValidTaskOutputId(taskId)) return unavailable
    const dir = join(root, sessionId, taskId)
    const run = await this.openRun(dir)
    if (!run) return unavailable

    const { files, meta, total } = run
    const listingEarliest = run.earliest
    const before = Number.isSafeInteger(opts.before) && (opts.before as number) >= 0
      ? (opts.before as number)
      : total
    const budget = clampBudget(opts.bytes)

    const base: TaskOutputPage = {
      available: true,
      taskId,
      earliest: listingEarliest,
      total,
      pageStart: Math.min(before, total),
      chunks: [],
      pruned: listingEarliest > 0,
      complete: meta?.closed === true,
      ...(meta?.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
      ...(meta?.droppedBytes ? { droppedBytes: meta.droppedBytes } : {}),
      ...(meta?.error ? { error: meta.error } : {}),
    }
    if (before <= listingEarliest) return base

    // Newest segments first: the page needs the window below `before`, and one
    // extra segment covers a chunk that straddles the budget boundary.
    const chosen: SegmentFile[] = []
    let covered = 0
    for (let i = files.length - 1; i >= 0; i--) {
      const file = files[i]
      if (file.start >= before) continue
      chosen.unshift(file)
      const next = files[i + 1]?.start ?? total
      covered += Math.max(0, next - file.start)
      if (covered >= budget + this.segmentBytes || chosen.length >= READ_MAX_SEGMENTS) break
    }

    const records: SpoolRecord[] = []
    let foundEarliest = listingEarliest
    let sawSegment = false
    for (const file of chosen) {
      let raw: string
      try {
        raw = await fs.readFile(join(dir, file.name), 'utf8')
      } catch {
        continue
      }
      if (!sawSegment || file.start < foundEarliest) foundEarliest = file.start
      sawSegment = true
      for (const rec of decodeSegment(raw)) {
        // The zero-byte tail record at exactly `before` is included on purpose:
        // it carries the decoder flush for bytes the page already covers (the
        // same inclusion rule the ring's `readFrom` uses).
        if (rec.at < before || (rec.at === before && rec.n === 0)) records.push(rec)
      }
    }
    if (sawSegment && foundEarliest > base.earliest) {
      base.earliest = foundEarliest
      base.pruned = foundEarliest > 0
    }
    if (records.length === 0) return base

    // Newest window that fits the budget (always at least one chunk), with a
    // record-count backstop so 1-byte chunks cannot explode the frame.
    let kept = 0
    let start = records.length
    for (let i = records.length - 1; i >= 0; i--) {
      const rec = records[i]
      if (start !== records.length) {
        if (kept + rec.n > budget) break
        if (records.length - start >= TASK_OUTPUT_PAGE_MAX_CHUNKS) break
      }
      kept += rec.n
      start = i
    }
    const page: TaskOutputChunk[] = records.slice(start).map((rec) => ({
      at: rec.at,
      bytes: rec.n,
      channel: rec.c,
      text: rec.t,
    }))
    base.chunks = page
    base.pageStart = page[0].at
    return base
  }

  /** The metadata half of a run's spool — `total` / `earliest` / terminal
   *  facts without any chunk text. What the default `TaskOutput` reply reads to
   *  say where the rest of a truncated result lives. `null` when there is no
   *  spool (never backgrounded, disabled, or evicted). */
  async facts(sessionId: string, taskId: string): Promise<TaskOutputFacts | null> {
    const root = this.root
    if (!root || !isValidTaskOutputId(sessionId) || !isValidTaskOutputId(taskId)) return null
    const run = await this.openRun(join(root, sessionId, taskId))
    if (!run) return null
    return {
      earliest: run.earliest,
      total: run.total,
      complete: run.meta?.closed === true,
      ...(run.meta?.exitCode !== undefined ? { exitCode: run.meta.exitCode } : {}),
      ...(run.meta?.droppedBytes ? { droppedBytes: run.meta.droppedBytes } : {}),
      ...(run.meta?.error ? { error: run.meta.error } : {}),
    }
  }

  /** A model-facing page: the window at or after an explicit cursor. Never
   *  throws; a cursor the caller named is never relocated (see
   *  `TaskOutputSlice`). */
  async readFrom(
    sessionId: string,
    taskId: string,
    opts: { from?: number; bytes?: number } = {},
  ): Promise<TaskOutputSlice | TaskOutputUnavailable> {
    const unavailable: TaskOutputUnavailable = { available: false, taskId, reason: 'none' }
    const root = this.root
    if (!root || !isValidTaskOutputId(sessionId) || !isValidTaskOutputId(taskId)) return unavailable
    const dir = join(root, sessionId, taskId)
    const run = await this.openRun(dir)
    if (!run) return unavailable

    const requested = Number.isSafeInteger(opts.from) && (opts.from as number) >= 0
      ? (opts.from as number)
      : 0
    const budget = clampModelBudget(opts.bytes)
    const from = Math.max(requested, run.earliest)

    const base: TaskOutputSlice = {
      available: true,
      taskId,
      earliest: run.earliest,
      total: run.total,
      from,
      nextAt: from,
      chunks: [],
      pruned: requested < run.earliest,
      cursorAhead: requested > run.total,
      complete: run.meta?.closed === true,
      ...(run.meta?.exitCode !== undefined ? { exitCode: run.meta.exitCode } : {}),
      ...(run.meta?.droppedBytes ? { droppedBytes: run.meta.droppedBytes } : {}),
      ...(run.meta?.error ? { error: run.meta.error } : {}),
    }
    if (base.cursorAhead || from >= run.total) return base

    // Ascending from the segment that holds `from`. A page budget is 32 KiB
    // against 1 MiB segments, so one segment normally covers it; the segment
    // count stays capped so a dense 1-byte-chunk run cannot drag in more.
    const limitAt = from + budget
    const chosen: SegmentFile[] = []
    for (let i = 0; i < run.files.length; i++) {
      const file = run.files[i]
      const next = run.files[i + 1]?.start ?? run.total
      if (next <= from) continue
      if (file.start >= limitAt) break
      chosen.push(file)
      if (chosen.length >= READ_MAX_SEGMENTS) break
    }

    const records: SpoolRecord[] = []
    for (const file of chosen) {
      let raw: string
      try {
        raw = await fs.readFile(join(dir, file.name), 'utf8')
      } catch {
        continue
      }
      for (const rec of decodeSegment(raw)) {
        // A record straddling `from` is included whole: the text is already
        // decoded, so there is no byte-to-character cut to make, and dropping
        // it would lose bytes the caller asked for. The page then reports its
        // real start, and the footer's `nextAt` is the cursor to continue from.
        if (rec.at + rec.n <= from || rec.at >= limitAt) continue
        records.push(rec)
      }
    }
    if (records.length === 0) return base

    // The window that fits the budget (always at least one chunk), with the
    // same record-count backstop the panel page uses.
    let kept = 0
    let take = 0
    for (const rec of records) {
      if (take > 0 && (kept + rec.n > budget || take >= TASK_OUTPUT_PAGE_MAX_CHUNKS)) break
      kept += rec.n
      take++
    }
    const page: TaskOutputChunk[] = records.slice(0, take).map((rec) => ({
      at: rec.at,
      bytes: rec.n,
      channel: rec.c,
      text: rec.t,
    }))
    base.chunks = page
    base.from = page[0].at
    base.nextAt = page[page.length - 1].at + page[page.length - 1].bytes
    return base
  }

  /** Drop one run's directory (record eviction, permanent delete). */
  async removeRun(sessionId: string, taskId: string): Promise<void> {
    const root = this.root
    if (!root || !isValidTaskOutputId(sessionId) || !isValidTaskOutputId(taskId)) return
    this.removedRuns.add(this.runKey(sessionId, taskId))
    await this.rm(join(root, sessionId, taskId))
  }

  /** Drop a whole session's spool (discard / permanent delete / clear). */
  async removeSession(sessionId: string): Promise<void> {
    const root = this.root
    if (!root || !isValidTaskOutputId(sessionId)) return
    this.removedSessions.add(sessionId)
    const timer = this.pruneTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      this.pruneTimers.delete(sessionId)
    }
    await this.rm(join(root, sessionId))
  }

  /** Undo a tombstone: a session id is reusable after a permanent delete. */
  revive(sessionId: string): void {
    this.removedSessions.delete(sessionId)
    const prefix = `${sessionId}\u0000`
    for (const key of this.removedRuns) {
      if (key.startsWith(prefix)) this.removedRuns.delete(key)
    }
  }

  /** Delete run directories this session no longer knows about. Called with
   *  the authoritative id set (live records ∪ the `task-results` sidecar) on
   *  the first spool touch of a session — the one gap the record-eviction hook
   *  cannot cover is a sidecar capped while the process was down. */
  async reconcile(sessionId: string, keepTaskIds: ReadonlySet<string>): Promise<void> {
    const root = this.root
    if (!root || !isValidTaskOutputId(sessionId)) return
    if (this.reconciled.has(sessionId) || this.removedSessions.has(sessionId)) return
    this.reconciled.add(sessionId)
    let entries: string[]
    try {
      const dirents = await fs.readdir(join(root, sessionId), { withFileTypes: true })
      entries = dirents.filter((d) => d.isDirectory()).map((d) => d.name)
    } catch {
      return
    }
    await Promise.all(
      entries
        .filter((name) => isValidTaskOutputId(name) && !keepTaskIds.has(name))
        .map((name) => this.rm(join(root, sessionId, name))),
    )
  }

  private runKey(sessionId: string, taskId: string): string {
    return `${sessionId}\u0000${taskId}`
  }

  private async rm(path: string): Promise<void> {
    try {
      await fs.rm(path, { recursive: true, force: true })
    } catch {
      /* best effort: a spool that will not delete is bounded, not fatal */
    }
  }

  /** The run's segment listing plus its offset facts — `earliest`/`total` from
   *  `meta.json` when the run finalized, derived from the files while it is
   *  live. `null` when the run has no segments. */
  private async openRun(dir: string): Promise<{
    files: SegmentFile[]
    meta: SpoolMeta | null
    earliest: number
    total: number
  } | null> {
    const files = await this.listSegments(dir)
    if (files.length === 0) return null
    const meta = await this.readMeta(dir)
    const earliest = files[0].start
    let total = Number.isSafeInteger(meta?.total) ? (meta?.total as number) : -1
    if (total < 0) total = await this.deriveTotal(dir, files, earliest)
    return { files, meta, earliest, total }
  }

  private async listSegments(dir: string): Promise<SegmentFile[]> {
    try {
      const names = await fs.readdir(dir)
      const out: SegmentFile[] = []
      for (const name of names) {
        const match = SEGMENT_FILE.exec(name)
        if (!match) continue
        out.push({ name, start: Number.parseInt(match[1], 10) })
      }
      out.sort((a, b) => a.start - b.start)
      return out
    } catch {
      return []
    }
  }

  private async readMeta(dir: string): Promise<SpoolMeta | null> {
    try {
      const raw = await fs.readFile(join(dir, META_FILE), 'utf8')
      const value: unknown = JSON.parse(raw)
      return typeof value === 'object' && value !== null ? (value as SpoolMeta) : null
    } catch {
      return null
    }
  }

  /** A live run has no meta yet: take `total` from the last segment's last
   *  record (its `at` + span), falling back to the segment's own start. */
  private async deriveTotal(dir: string, files: SegmentFile[], fallback: number): Promise<number> {
    for (let i = files.length - 1; i >= 0; i--) {
      let raw: string
      try {
        raw = await fs.readFile(join(dir, files[i].name), 'utf8')
      } catch {
        continue
      }
      const records = decodeSegment(raw)
      const last = records[records.length - 1]
      if (last) return last.at + last.n
      if (files[i].start > fallback) return files[i].start
    }
    return fallback
  }

  /** Coalesce finalizes, then run the session cap pass. */
  private scheduleSessionPrune(sessionId: string): void {
    if (!this.root) return
    if (this.pruneTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.pruneTimers.delete(sessionId)
      void this.pruneSession(sessionId)
    }, this.pruneDebounceMs)
    timer.unref?.()
    this.pruneTimers.set(sessionId, timer)
  }

  /** Session cap: evict whole run directories, oldest-finalized first. Only
   *  finalized runs are candidates, so an active run may push the session over
   *  its cap transiently (each run is still bounded by `runBytes`). */
  private async pruneSession(sessionId: string): Promise<void> {
    const root = this.root
    if (!root || this.removedSessions.has(sessionId)) return
    let names: string[]
    try {
      const dirents = await fs.readdir(join(root, sessionId), { withFileTypes: true })
      names = dirents.filter((d) => d.isDirectory()).map((d) => d.name)
    } catch {
      return
    }
    const runs: Array<{ name: string; bytes: number; finalizedAt: number | null }> = []
    for (const name of names) {
      if (!isValidTaskOutputId(name)) continue
      const dir = join(root, sessionId, name)
      const files = await this.listSegments(dir)
      if (files.length === 0) continue
      let bytes = 0
      for (const file of files) {
        try {
          bytes += (await fs.stat(join(dir, file.name))).size
        } catch {
          /* collected mid-pass */
        }
      }
      const meta = await this.readMeta(dir)
      runs.push({ name, bytes, finalizedAt: meta?.closed ? (meta.finalizedAt ?? 0) : null })
    }
    let total = runs.reduce((sum, run) => sum + run.bytes, 0)
    if (total <= this.sessionBytes) return
    runs.sort((a, b) => (a.finalizedAt ?? Number.MAX_SAFE_INTEGER) - (b.finalizedAt ?? Number.MAX_SAFE_INTEGER))
    for (const run of runs) {
      if (total <= this.sessionBytes) break
      if (run.finalizedAt === null) continue
      await this.rm(join(root, sessionId, run.name))
      total -= run.bytes
    }
  }
}
