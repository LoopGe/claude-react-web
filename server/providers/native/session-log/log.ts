// server/providers/native/session-log/log.ts
//
// The append-only writer/loader for native session logs. A log is a JSONL file:
// one `session/header` line followed by `seq`-numbered events. Appends are
// buffered and flushed explicitly; flushes, durable reservations/rollbacks,
// and migration all pass through one serialized writer-operation queue so
// concurrent callers cannot interleave file mutations.
//
// A module-level registry owns one live writer per resolved log path. Opening
// a new writer for the same path (resume, fork seed, fresh create) supersedes
// the previous one: its unflushed buffer is dropped and later appends stay in
// memory only, so a stale writer cannot append after a newer one has taken
// over. The registry key goes through `resolve()` so different spellings of
// the same directory share it; the same session id under different state dirs
// never does.
//
// Residual takeover window: a write that was already submitted when takeover
// happened can still land. The new writer loads the file before that write
// completes, so that one chunk is not visible to it on load. It is left in
// place rather than truncated: a resume only truncates a torn tail its own
// read observed, so a complete line committed by the previous writer survives
// (dropping it would be silent data loss).

import { mkdirSync, readFileSync, realpathSync, truncateSync, writeFileSync } from 'node:fs'
import { open as openFile, readFile, rename, rm, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { createLogger } from '../../../log.js'
import { NativeSessionStorageError } from './errors.js'
import {
  acquireNativeSessionExclusiveLease,
  acquireNativeSessionWriteLease,
  type NativeSessionWriteLease,
} from './lease.js'
import {
  NATIVE_SESSION_LOG_VERSION,
  NATIVE_SESSION_LOG_V2,
  NATIVE_SESSION_LOG_V3,
  parseEventLine,
  parseEventLineV3,
  projectNeutralEventToLegacy,
  parseHeaderLine,
  serializeEvent,
  serializeHeader,
} from './format.js'
import type { NativeEventInput, NativeLogEvent, NativeSessionHeader } from './format.js'
import type { NativeSessionEvent, SessionEvent, SessionEventMap } from '../vocabulary/session-event.js'
import { migrateEventToV3 } from './migration.js'
import {
  locateNativeSessionLogPath,
  locateNativeSessionLogPathSync,
  nativeSessionDir,
  nativeSessionLogPath,
  nativeSessionLogPathFor,
  type NativeSessionLogEncoding,
} from './paths.js'
import {
  ZstdFrameError,
  decodeZstdFrames,
  decodeZstdFramesSync,
  encodeZstdFrame,
  encodeZstdTextFramesSync,
  groupLinesIntoFramePayloads,
} from './zstd.js'

const logger = createLogger('native-session-log')

/** A neutral v3 event input: the durable event minus its log-assigned seq.
 *  Mapped key-by-key so `type` and `data` stay correlated (mirrors
 *  NativeEventInput for the legacy union). */
export type NativeNeutralEventInput = {
  [T in keyof SessionEventMap]: Omit<SessionEvent<T>, 'seq'>
}[keyof SessionEventMap]

export interface NativeSessionLogSnapshot {
  header: NativeSessionHeader
  /** The legacy v1/v2 event list. For a v3 log this is EMPTY — the live legacy
   *  read view was dropped (T6 read-side shrink); `neutralEvents` is canonical
   *  and every core read consumer draws from it via `neutralEventsOf`. */
  events: NativeLogEvent[]
  /** Canonical neutral events for a v3 log (undefined for v1/v2). The core
   *  WRITE path appends neutral events only; the legacy projection survives
   *  solely for the writer's v1/v2 write-compat, the host history seam and the
   *  migration round-trip pin. */
  neutralEvents?: NativeSessionEvent[]
  path: string
  /** Physical encoding of the log artifact. */
  encoding: NativeSessionLogEncoding
  /** Byte offset just past the last complete committed unit — the last
   *  complete line (legacy) or the last complete zstd frame (compressed); a
   *  torn tail starts here. */
  completeBytes: number
  /** Total bytes read into this snapshot (the whole file at read time).
   *  `totalBytes > completeBytes` means the read ended in a torn tail; the
   *  truncation decision compares these two values from the SAME read so a
   *  line another writer commits after the read is never truncated. */
  totalBytes: number
}

export interface NativeSeed {
  /** A fork seed carries NEUTRAL events (always v3 — a legacy source is
   *  migrated in memory by buildForkSeed). Fresh seeds and the writer's v1/v2
   *  compat contract may carry legacy events; `open` normalizes legacy entries
   *  to neutral for a v3 log. */
  events: Array<NativeLogEvent | NativeSessionEvent>
  inheritedEventCount: number
  isSeeded: boolean
  /** Explicit seed version for the writer's v1/v2 compat contract; fork seeds
   *  are v3. Absent defaults to v3. */
  version?: number
}

export interface OpenNativeSessionLogOptions {
  stateDir: string
  id: string
  cwd: string
  resume: boolean
  seed?: NativeSeed
  /** Physical encoding for a fresh log. Defaults to zstd for v3 logs and
   *  plaintext for an explicit legacy v1/v2 seed. A resumed log keeps the
   *  encoding it already has on disk. */
  encoding?: NativeSessionLogEncoding
}

const writers = new Map<string, NativeSessionLog>()

/** Canonical writers-registry key: two spellings of the same state dir
 *  (Windows case, a POSIX symlink/junction alias) must not register two live
 *  writers. The lease already canonicalizes its own key; this keeps the
 *  in-process supersede registry on the same identity. */
function writersKeyFor(path: string): string {
  let key: string
  try {
    key = join(realpathSync.native(dirname(path)), basename(path))
  } catch {
    key = resolve(path)
  }
  return process.platform === 'win32' ? key.toLowerCase() : key
}

function isErrno(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === code
}

function corrupt(sessionId: string, path: string, message: string): never {
  throw new NativeSessionStorageError('corrupt', message, sessionId, path)
}

function eventRequiresV2(event: NativeEventInput | NativeLogEvent): boolean {
  if (event.type === 'session/attachments') return true
  if (event.type !== 'user') return false
  const containsFile = (content: unknown[]): boolean => content.some((block) => {
    if (typeof block !== 'object' || block === null) return false
    const candidate = block as { type?: unknown; content?: unknown }
    if (candidate.type === 'file') return true
    return candidate.type === 'tool_result' && Array.isArray(candidate.content) && containsFile(candidate.content)
  })
  return containsFile(event.message.content)
}

function parseLine(line: string, lineNo: number, sessionId: string, path: string): unknown {
  try {
    return JSON.parse(line)
  } catch (err) {
    corrupt(sessionId, path, `invalid JSON on line ${lineNo}: ${(err as Error).message}`)
  }
}

function parseLogBuffer(
  buffer: Buffer,
  sessionId: string,
  path: string,
  encoding: NativeSessionLogEncoding,
): NativeSessionLogSnapshot {
  if (encoding === 'zstd') {
    let decoded: ReturnType<typeof decodeZstdFramesSync>
    try {
      decoded = decodeZstdFramesSync(buffer)
    } catch (err) {
      if (err instanceof ZstdFrameError) corrupt(sessionId, path, `compressed session log is corrupt: ${err.message}`)
      throw err
    }
    if (decoded.text.length > 0 && !decoded.text.endsWith('\n')) {
      corrupt(sessionId, path, 'compressed session log complete frame does not end on a line boundary')
    }
    return parseCommittedLogText(decoded.text, decoded.completeBytes, buffer.length, encoding, sessionId, path)
  }
  const lastNewline = buffer.lastIndexOf(0x0a)
  if (lastNewline < 0) corrupt(sessionId, path, 'session log has no complete header line')
  const completeBytes = lastNewline + 1
  return parseCommittedLogText(
    buffer.subarray(0, completeBytes).toString('utf8'),
    completeBytes,
    buffer.length,
    encoding,
    sessionId,
    path,
  )
}

function parseCommittedLogText(
  text: string,
  completeBytes: number,
  totalBytes: number,
  encoding: NativeSessionLogEncoding,
  sessionId: string,
  path: string,
): NativeSessionLogSnapshot {
  const lines = text.split('\n')
  lines.pop() // the committed region ends with '\n', so split leaves a trailing ''
  if (lines.length === 0) corrupt(sessionId, path, 'session log has no complete header line')

  const header = parseHeaderLine(parseLine(lines[0], 1, sessionId, path), sessionId, path)
  if (header.v === NATIVE_SESSION_LOG_V3) {
    const neutralEvents = lines
      .slice(1)
      .map((line, index) =>
        parseEventLineV3(parseLine(line, index + 2, sessionId, path), index, sessionId, path),
      )
    // T6 read-side shrink: a v3 log exposes NO live legacy read view. Core
    // consumers read `neutralEvents`; the legacy projection is reconstructed
    // only at the host seam / v1/v2 write-compat, never materialized here.
    return { header, events: [], neutralEvents, path, encoding, completeBytes, totalBytes }
  }
  const events = lines
    .slice(1)
    .map((line, index) =>
      parseEventLine(parseLine(line, index + 2, sessionId, path), index, sessionId, path, header.v),
    )
  return { header, events, path, encoding, completeBytes, totalBytes }
}

function serializeLog(
  header: NativeSessionHeader,
  events: NativeLogEvent[],
  neutralEvents: NativeSessionEvent[] | null,
): string {
  const list: Array<NativeLogEvent | NativeSessionEvent> =
    header.v === NATIVE_SESSION_LOG_V3 ? (neutralEvents ?? []) : events
  return serializeHeader(header) + '\n' + list.map((event) => serializeEvent(event) + '\n').join('')
}

async function writeAll(handle: FileHandle, chunk: Buffer, path: string): Promise<void> {
  let offset = 0
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
    if (bytesWritten === 0) throw new Error(`session log write made no progress: ${path}`)
    offset += bytesWritten
  }
}

/** Export so the offline compression converter fsyncs the same directory the
 *  migrations do. */
export async function syncNativeSessionDirectory(stateDir: string, id: string): Promise<void> {
  // NTFS metadata journaling owns directory-entry durability; Windows refuses
  // fsync on a directory handle. This is the same explicit exception used by
  // the attachment object store.
  if (process.platform === 'win32') return
  const handle = await openFile(nativeSessionDir(stateDir, id), 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

function encodeLogText(text: string, encoding: NativeSessionLogEncoding): Buffer {
  return encoding === 'zstd'
    ? encodeZstdTextFramesSync(text, { headerFirst: true })
    : Buffer.from(text, 'utf8')
}

export function loadNativeSessionLogSync(
  stateDir: string,
  id: string,
): NativeSessionLogSnapshot | null {
  const located = locateNativeSessionLogPathSync(stateDir, id)
  if (!located) return null
  let buffer: Buffer
  try {
    buffer = readFileSync(located.path)
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return null
    throw err
  }
  return parseLogBuffer(buffer, id, located.path, located.encoding)
}

export async function loadNativeSessionLog(
  stateDir: string,
  id: string,
): Promise<NativeSessionLogSnapshot | null> {
  const located = await locateNativeSessionLogPath(stateDir, id)
  if (!located) return null
  let buffer: Buffer
  try {
    buffer = await readFile(located.path)
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return null
    throw err
  }
  if (located.encoding === 'jsonl') return parseLogBuffer(buffer, id, located.path, 'jsonl')
  let decoded: Awaited<ReturnType<typeof decodeZstdFrames>>
  try {
    decoded = await decodeZstdFrames(buffer)
  } catch (err) {
    if (err instanceof ZstdFrameError) corrupt(id, located.path, `compressed session log is corrupt: ${err.message}`)
    throw err
  }
  if (decoded.text.length > 0 && !decoded.text.endsWith('\n')) {
    corrupt(id, located.path, 'compressed session log complete frame does not end on a line boundary')
  }
  return parseCommittedLogText(decoded.text, decoded.completeBytes, buffer.length, 'zstd', id, located.path)
}

export async function hasNativeSessionLog(stateDir: string, id: string): Promise<boolean> {
  try {
    return (await locateNativeSessionLogPath(stateDir, id)) !== null
  } catch (err) {
    if (err instanceof NativeSessionStorageError && err.kind === 'corrupt') return true
    throw err
  }
}

/** Decoded log text for read-side scans (compact verdict, torn-tail probe).
 *  For a compressed log the text contains every complete frame; `tornTail`
 *  reports an incomplete final frame (or an unparseable trailing line in a
 *  legacy plaintext log). */
export async function readNativeSessionLogScan(
  stateDir: string,
  id: string,
): Promise<{ text: string; path: string; encoding: NativeSessionLogEncoding; tornTail: boolean } | null> {
  const located = await locateNativeSessionLogPath(stateDir, id)
  if (!located) return null
  let buffer: Buffer
  try {
    buffer = await readFile(located.path)
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return null
    throw err
  }
  if (located.encoding === 'jsonl') {
    const text = buffer.toString('utf8')
    const lines = text.split('\n')
    let tornTail = false
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!
      if (!line.trim()) continue
      try {
        JSON.parse(line)
      } catch {
        tornTail = true
      }
      break
    }
    return { text, path: located.path, encoding: 'jsonl', tornTail }
  }
  let decoded: Awaited<ReturnType<typeof decodeZstdFrames>>
  try {
    decoded = await decodeZstdFrames(buffer)
  } catch (err) {
    if (err instanceof ZstdFrameError) corrupt(id, located.path, `compressed session log is corrupt: ${err.message}`)
    throw err
  }
  return { text: decoded.text, path: located.path, encoding: 'zstd', tornTail: decoded.tornStart !== null }
}

/** Remove one session's log directory. The caller must already hold the
 *  session's exclusive write lease; this is the no-lock half used by
 *  `deleteNativeSessionLog` and the transcript publisher. */
export async function removeNativeSessionLogDir(stateDir: string, id: string): Promise<void> {
  await rm(nativeSessionDir(stateDir, id), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

export async function deleteNativeSessionLog(stateDir: string, id: string): Promise<boolean> {
  const directory = nativeSessionDir(stateDir, id)
  try {
    await stat(directory)
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return false
    throw err
  }
  // Exclusive: never remove a log while this process or another instance has
  // a writer open on it. The permanent-delete path destroys its own session
  // (awaitDestroy) before calling here.
  const lease = acquireNativeSessionExclusiveLease(stateDir, id)
  try {
    await removeNativeSessionLogDir(stateDir, id)
    return true
  } finally {
    lease.release()
  }
}

/** Append a durable `session/title` event to a session's log, live or dormant.
 *  The single-writer decision lives here because this module owns `writers`:
 *  a registry hit is always the current writer (`open` supersedes the previous
 *  entry), so the title rides its writer-operation queue and the live session
 *  keeps appending through the same object. With no live writer the log is
 *  opened temporarily, migrated to v3 first (a neutral title has no legacy
 *  projection — appending it to an unmigrated v1/v2 log throws), and closed.
 *  Throws `NativeSessionStorageError('missing')` when no log exists; the caller
 *  (the manager's rename mirror) treats that as best-effort and keeps its own
 *  metadata title. */
export async function appendSessionTitle(stateDir: string, id: string, title: string): Promise<void> {
  const located = locateNativeSessionLogPathSync(stateDir, id)
  const path = located?.path ?? nativeSessionLogPath(stateDir, id)
  const input = { type: 'session/title' as const, time: Date.now(), data: { title } }
  const current = writers.get(writersKeyFor(path))
  if (current) {
    await current.appendDurable(input)
    return
  }
  const snapshot = loadNativeSessionLogSync(stateDir, id)
  if (!snapshot) throw new NativeSessionStorageError('missing', `no session log at ${path}`, id, path)
  const log = NativeSessionLog.open({ stateDir, id, cwd: snapshot.header.cwd, resume: true })
  try {
    if (log.header.v < NATIVE_SESSION_LOG_V3) await log.migrateToV3()
    await log.appendDurable(input)
  } finally {
    await log.close()
  }
}

export class NativeSessionLog {
  readonly header: NativeSessionHeader
  /** The legacy v1/v2 event list — canonical for a v1/v2 writer, EMPTY for a
   *  v3 log (T6 read-side shrink dropped the live projected read view). The
   *  writer still uses it for v1/v2 seq bookkeeping, migration splices and
   *  durable rollback; core read consumers never read it for a v3 log. */
  readonly events: NativeLogEvent[]
  /** Canonical neutral events for a v3 log; null for v1/v2. Reassigned by the
   *  eager-at-open v3 migration (a v1/v2 writer upgrades to a neutral baseline). */
  neutralEvents: NativeSessionEvent[] | null
  readonly path: string
  readonly encoding: NativeSessionLogEncoding

  /** The seq authority: the neutral baseline's length once it exists (a v3 log,
   *  or a v3 migration past its reload), else the legacy list's length (a v1/v2
   *  writer, including an in-flight v3 gate before the reload). The two lists
   *  are never both live, so this is always the total accepted-event count. */
  private get eventCount(): number {
    return this.neutralEvents ? this.neutralEvents.length : this.events.length
  }

  private readonly registryKey: string
  private readonly lease: NativeSessionWriteLease
  // Buffered as raw UTF-8 bytes, not strings: a write that fails mid-codepoint
// must be re-buffered byte-for-byte, and decoding a split sequence would
// replace it with U+FFFD.
  private pending: Buffer[] = []
  private handle: FileHandle | null = null
  private operationChain: Promise<void> = Promise.resolve()
  private closePromise: Promise<void> | null = null
  private migrationPromise: Promise<void> | null = null
  /** Events accepted after the migration gate are buffered separately, so the
   *  pre-gate drain cannot accidentally write them into the v1 source. */
  private migrationAppends: NativeLogEvent[] | null = null
  /** Canonical NEUTRAL form of the post-gate appends, buffered in lockstep with
   *  `migrationAppends` for a v3-target migration so v3-only facts (packed stream
   *  records, tool error/meta, interrupted) are not lost through the legacy
   *  compat projection. Null for a v2-target migration (legacy bytes suffice). */
  private migrationNeutralAppends: NativeSessionEvent[] | null = null
  /** The version the in-flight migration upgrades to (2 or 3); null when no
   *  migration gate is installed. While a v3 gate is active the writer is still
   *  v1/v2 on disk, but appends canonicalize to neutral so the post-rename
   *  release writes v3 bytes. */
  private migrationTargetVersion: number | null = null
  private migrationFatal: unknown = null
  private superseded = false
  private closed = false

  private constructor(
    header: NativeSessionHeader,
    events: NativeLogEvent[],
    neutralEvents: NativeSessionEvent[] | null,
    path: string,
    encoding: NativeSessionLogEncoding,
    private readonly stateDir: string,
    registryKey: string,
    lease: NativeSessionWriteLease,
  ) {
    this.header = header
    this.events = events
    this.neutralEvents = neutralEvents
    this.path = path
    this.encoding = encoding
    this.registryKey = registryKey
    this.lease = lease
  }

  static open(opts: OpenNativeSessionLogOptions): NativeSessionLog {
    const lease = acquireNativeSessionWriteLease(opts.stateDir, opts.id)
    try {
      return NativeSessionLog.openUnderLease(opts, lease)
    } catch (err) {
      lease.release()
      throw err
    }
  }

  private static openUnderLease(
    opts: OpenNativeSessionLogOptions,
    lease: NativeSessionWriteLease,
  ): NativeSessionLog {
    const { stateDir, id, cwd, resume, seed } = opts

    let header: NativeSessionHeader
    let events: NativeLogEvent[]
    let neutralEvents: NativeSessionEvent[] | null
    let path: string
    let encoding: NativeSessionLogEncoding

    if (resume) {
      const located = locateNativeSessionLogPathSync(stateDir, id)
      path = located?.path ?? nativeSessionLogPath(stateDir, id)
      const snapshot = loadNativeSessionLogSync(stateDir, id)
      if (!snapshot) {
        throw new NativeSessionStorageError(
          'missing',
          `no session log to resume at ${path}`,
          id,
          path,
        )
      }
      encoding = snapshot.encoding
      path = snapshot.path
      // Only a torn tail this read actually saw is truncated. Re-stating the
      // file here would race the previous writer: in the same-id takeover
      // `spawn()` performs, it can flush a COMPLETE line between the read and
      // the stat, and truncating to `completeBytes` would silently destroy it.
      if (snapshot.totalBytes > snapshot.completeBytes) truncateSync(snapshot.path, snapshot.completeBytes)
      header = snapshot.header
      events = snapshot.events
      neutralEvents = snapshot.neutralEvents ?? null
      // Eager-at-open migration (R7): a resumed v1/v2 log upgrades to neutral v3
      // before the first durable append. The gate installs synchronously inside
      // migrateToV3 (below, after the writer is registered); post-gate appends
      // buffer behind it. A fork seed is already neutral v3 (a legacy source is
      // migrated in memory); an explicit legacy seed version is the writer's
      // v1/v2 compat contract (see the else branch).
    } else {
      // Production v3 logs default to compressed frames; an explicit legacy
      // seed version keeps the plaintext writer contract testable and
      // backward-compatible.
      encoding = opts.encoding ?? ((seed?.version === 1 || seed?.version === 2) ? 'jsonl' : 'zstd')
      path = nativeSessionLogPathFor(stateDir, id, encoding)
      mkdirSync(nativeSessionDir(stateDir, id), { recursive: true })
      header = {
        type: 'session/header',
        // Fresh seeds and fork seeds default to the neutral v3 format
        // (buildForkSeed migrates a legacy source in memory). An explicit legacy
        // `version` is the writer's v1/v2 compat contract.
        v: seed?.version ?? NATIVE_SESSION_LOG_V3,
        id,
        cwd,
        createdAt: Date.now(),
        isSeeded: seed?.isSeeded ?? false,
        inheritedEventCount: seed?.inheritedEventCount ?? 0,
      }
      if (header.v === NATIVE_SESSION_LOG_V3) {
        // A v3 seed may carry neutral events (a fork seed) or legacy events
        // (openFreshLog's context, the writer's legacy-seed compat); normalize
        // every entry to neutral, renumbering seq to the seed order.
        neutralEvents = (seed ? seed.events : []).map((event, index) =>
          'data' in event
            ? { ...event, seq: index } as NativeSessionEvent
            : migrateEventToV3({ ...event, seq: index } as NativeLogEvent),
        )
        // T6 read-side shrink: no live legacy read view for a v3 log.
        events = []
      } else {
        neutralEvents = null
        events = (seed ? [...seed.events] : []) as NativeLogEvent[]
      }
      try {
        writeFileSync(path, encodeLogText(serializeLog(header, events, neutralEvents), encoding), { flag: 'wx' })
      } catch (err) {
        if (isErrno(err, 'EEXIST')) {
          throw new NativeSessionStorageError(
            'exists',
            `session log already exists at ${path}`,
            id,
            path,
          )
        }
        throw err
      }
    }

    const registryKey = writersKeyFor(path)
    const previous = writers.get(registryKey)
    if (previous) previous.markSuperseded()
    const log = new NativeSessionLog(header, events, neutralEvents, path, encoding, stateDir, registryKey, lease)
    writers.set(registryKey, log)
    // Eager-at-open migration (R7): a RESUMED v1/v2 log upgrades to neutral v3
    // before the first durable append (a v3 writer cannot append neutral events
    // to an unmigrated legacy log). The gate installs synchronously inside
    // migrateToV3; post-gate appends buffer behind it. A failure closes the
    // writer (migrationFatal) and surfaces on the next append/flush — the
    // durable-retry pause owns recovery — so the eager promise is caught here
    // only to avoid an unhandled rejection. A fork seed is already neutral v3;
    // only a resumed legacy log needs this upgrade.
    if (resume && log.header.v < NATIVE_SESSION_LOG_V3) {
      void log.migrateToV3().catch((err) => {
        logger.error(`[${id}] eager v1/v2→v3 migration failed:`, err)
      })
    }
    return log
  }

  /** Append one event and return its CANONICAL stored form: the neutral v3
   *  event once a neutral baseline exists (a v3 log, or a v3 migration past its
   *  reload), else the legacy v1/v2 event. The core write path appends NEUTRAL
   *  v3 events only (option C; pinned by vocabulary/neutrality.test.ts). */
  append(input: NativeEventInput | NativeNeutralEventInput): NativeSessionEvent | NativeLogEvent {
    if (this.migrationFatal) {
      throw new Error(`session log writer is closed after a failed migration: ${this.path}`, { cause: this.migrationFatal })
    }
    const seq = this.eventCount
    // Neutral v3 inputs carry a `data` envelope; legacy v1/v2 inputs never do.
    const isNeutral = 'data' in input
    // A live neutral baseline (a v3 log, or a v3 migration past its reload):
    // store the canonical neutral event ONLY — no legacy read view is
    // maintained (T6 read-side shrink). A legacy input is still migrated
    // losslessly rather than rejected: that write-compat serves the writer's
    // own v1/v2 contract (log.test.ts) and legacy seeds, never the core. A
    // neutral input is stored verbatim (its v3-only facts preserved).
    if (this.neutralEvents) {
      const neutral = isNeutral
        ? { ...input, seq } as NativeSessionEvent
        : migrateEventToV3({ ...input, seq } as NativeLogEvent)
      this.neutralEvents.push(neutral)
      // A superseded or closed writer must never buffer again: its file belongs
      // to another writer, or its own handle is about to be destroyed.
      if (!this.superseded && !this.closed) this.bufferEvent(neutral)
      return neutral
    }
    // A v1/v2 writer (no neutral baseline yet), possibly with an in-flight v3
    // migration gate. The legacy form stays canonical here (the v1/v2 list +
    // the pre-rename failure release); a v3 gate additionally canonicalizes to
    // neutral so the post-rename release writes v3 bytes. During the gate's
    // post-rename/pre-reload window the header is already v3 but the baseline
    // is not installed yet, so appends still ride this legacy + gate path.
    const targetV3 = this.migrationTargetVersion === NATIVE_SESSION_LOG_V3
    let legacy: NativeLogEvent
    let neutral: NativeSessionEvent | null = null
    if (targetV3) {
      neutral = isNeutral
        ? { ...input, seq } as NativeSessionEvent
        : migrateEventToV3({ ...input, seq } as NativeLogEvent)
      // The legacy projection is the pre-rename failure release's fallback
      // (v3-only facts drop from it; the canonical neutral above keeps them).
      legacy = isNeutral ? projectNeutralEventToLegacy(neutral, this.header.id) : { ...input, seq } as NativeLogEvent
    } else if (isNeutral) {
      // A neutral append into a v1/v2 log with no v3 gate: project to the legacy
      // shape (version compat lives here, not in the core). v3-only facts drop.
      legacy = projectNeutralEventToLegacy({ ...input, seq } as NativeSessionEvent, this.header.id)
    } else {
      legacy = { ...input, seq } as NativeLogEvent
    }
    this.events.push(legacy)
    if (!this.superseded && !this.closed) {
      if (this.migrationAppends) {
        this.migrationAppends.push(legacy)
        if (this.migrationNeutralAppends) this.migrationNeutralAppends.push(neutral!)
      } else {
        this.bufferEvent(legacy)
      }
    }
    return targetV3 ? neutral! : legacy
  }

  /** Buffer one event's serialized bytes. The caller passes the canonical form
   *  for the log's version (neutral for a v3 baseline, legacy for v1/v2), so
   *  the on-disk format follows the header version, never the input. */
  private bufferEvent(event: NativeLogEvent | NativeSessionEvent): void {
    this.pending.push(Buffer.from(serializeEvent(event) + '\n', 'utf8'))
  }

  /** Atomically upgrade this writer's v1 log in place. The gate is installed
   *  synchronously, before the first await, so later flushes and durable
   *  appends queue behind the whole copy/fsync/rename/reopen sequence. */
  migrateToV2(): Promise<void> {
    if (this.migrationPromise) return this.migrationPromise
    this.assertDurableWriterActive()
    // Already v2 or v3: nothing to upgrade. A v3 migration in flight supersedes
    // any v2 upgrade (the log is heading straight to neutral).
    if (this.header.v >= NATIVE_SESSION_LOG_V2 || this.migrationTargetVersion === NATIVE_SESSION_LOG_V3) {
      return Promise.resolve()
    }
    this.migrationAppends = []
    this.migrationTargetVersion = NATIVE_SESSION_LOG_V2
    const run = this.enqueueWriterOperation(() => this.performMigration())
    const tracked = run.finally(() => {
      // A pre-rename failure leaves a live v1 writer that may retry. A fatal
      // post-rename failure stays closed and can never be retried on this object.
      if (!this.closed && this.header.v === NATIVE_SESSION_LOG_VERSION) this.migrationPromise = null
    })
    this.migrationPromise = tracked
    return tracked
  }

  /** Atomically upgrade this writer's v1/v2 log to the neutral v3 format,
   *  rewriting EVERY event (not header-only). Eager-at-open (R7): `open`
   *  triggers this before the writer is returned, so the first durable append
   *  lands on a v3 baseline. Idempotent (a v3 log no-ops). Reuses migrateToV2's
   *  safety — the gate is installed synchronously before the first await, and
   *  the copy/fsync/rename/re-parse/cache-invalidate sequence runs behind the
   *  serialized writer-operation queue. Post-gate appends canonicalize to
   *  neutral (see `append`) and are released as v3 bytes after the rename. */
  migrateToV3(): Promise<void> {
    if (this.migrationPromise) return this.migrationPromise
    this.assertDurableWriterActive()
    if (this.header.v >= NATIVE_SESSION_LOG_V3) return Promise.resolve()
    this.migrationAppends = []
    this.migrationNeutralAppends = []
    this.migrationTargetVersion = NATIVE_SESSION_LOG_V3
    const run = this.enqueueWriterOperation(() => this.performMigrationV3())
    const tracked = run.finally(() => {
      // A pre-rename failure leaves a live v1/v2 writer that may retry. A fatal
      // post-rename failure stays closed and can never be retried on this object.
      if (!this.closed && this.header.v < NATIVE_SESSION_LOG_V3) this.migrationPromise = null
    })
    this.migrationPromise = tracked
    return tracked
  }

  private async performMigrationV3(): Promise<void> {
    const queued = this.migrationAppends
    const queuedNeutral = this.migrationNeutralAppends
    if (!queued || !queuedNeutral) throw new Error('v3 migration gate is not installed')
    const temp = `${this.path}.migrating`
    let renamed = false
    try {
      // Flush every pre-gate event (legacy bytes) before rewriting the file.
      while (this.pending.length > 0) await this.writePending(false)
      this.assertDurableWriterActive()
      await this.closeHandle()

      // Rewrite EVERY event into the neutral v3 language. The source snapshot is
      // re-read and parsed with its own version validator, then each legacy
      // event is migrated losslessly (uuid/seq/parent/usage/signatures preserved).
      const original = await readFile(this.path)
      const snapshot = parseLogBuffer(original, this.header.id, this.path, this.encoding)
      const neutralEvents = snapshot.events.map((event) => migrateEventToV3(event))
      const migrated = encodeLogText(
        serializeHeader({ ...snapshot.header, v: NATIVE_SESSION_LOG_V3 }) + '\n' +
        neutralEvents.map((event) => serializeEvent(event) + '\n').join(''),
        this.encoding,
      )
      const tempHandle = await openFile(temp, 'w')
      try {
        await writeAll(tempHandle, migrated, temp)
        await tempHandle.sync()
      } finally {
        await tempHandle.close()
      }
      this.assertDurableWriterActive()
      await rename(temp, this.path)
      renamed = true
      this.header.v = NATIVE_SESSION_LOG_V3
      await syncNativeSessionDirectory(this.stateDir, this.header.id)

      // Re-read the replacement with the v3 parser before accepting any queued
      // append: proves the on-disk seq chain and establishes the neutral baseline.
      const reloaded = await loadNativeSessionLog(this.stateDir, this.header.id)
      if (!reloaded || reloaded.header.v !== NATIVE_SESSION_LOG_V3 || !reloaded.neutralEvents) {
        throw new Error(`migrated session log did not reload as v3: ${this.path}`)
      }
      this.handle = await openFile(this.path, 'a')
      // Install the neutral baseline (reloaded v3 events + the gated appends'
      // canonical neutral forms) and drop the legacy view (T6). This block is
      // synchronous through the gate release, so no append can interleave with
      // a half-installed baseline: the seq authority (eventCount) switches from
      // the legacy list to the neutral list atomically with the gate clearing.
      this.neutralEvents = reloaded.neutralEvents
      this.neutralEvents.push(...queuedNeutral)
      this.events.length = 0
      this.releaseMigrationAppends(queued)
      const { nativeHistoryCache } = await import('./cache.js')
      nativeHistoryCache.invalidate(this.header.id)
    } catch (err) {
      if (this.superseded) {
        this.migrationAppends = null
        this.migrationNeutralAppends = null
        this.migrationTargetVersion = null
        throw err
      }
      if (!renamed) {
        // The source is still v1/v2. Reopen it at its original version and
        // release the queued appends as legacy bytes (a neutral append's v3-only
        // facts degrade to the compat projection — the status quo ante a failed
        // migration). If even the reopen fails, the writer closes rather than
        // pretending to be live.
        try {
          await this.closeHandle()
          this.handle = await openFile(this.path, 'a')
          this.migrationTargetVersion = null
          this.migrationNeutralAppends = null
          this.releaseMigrationAppends(queued)
        } catch (reopenErr) {
          await this.failMigration(err)
          throw new AggregateError([err, reopenErr], `failed to reopen v1/v2 session log: ${this.path}`)
        }
        try {
          await rm(temp, { force: true })
        } catch (cleanupErr) {
          throw new AggregateError([err, cleanupErr], `failed to clean migration temp: ${temp}`)
        }
      } else {
        // The replacement already happened. Never roll it back; close rather
        // than acknowledge another turn while durability/reopen state is unknown.
        await this.failMigration(err)
      }
      throw err
    }
  }

  private async performMigration(): Promise<void> {
    const queued = this.migrationAppends
    if (!queued) throw new Error('migration gate is not installed')
    const temp = `${this.path}.migrating`
    let renamed = false
    try {
      // Flush every event accepted before the gate. Post-gate appends live in
      // `queued`, not `pending`, and therefore cannot leak into the v1 copy.
      while (this.pending.length > 0) await this.writePending(false)
      this.assertDurableWriterActive()
      await this.closeHandle()

      // Preserve every source byte after the header, including event ordering
      // and serialization. Only header.v changes.
      const original = await readFile(this.path)
      const snapshot = parseLogBuffer(original, this.header.id, this.path, this.encoding)
      let migrated: Buffer
      if (this.encoding === 'jsonl') {
        const firstNewline = original.indexOf(0x0a)
        migrated = Buffer.concat([
          Buffer.from(serializeHeader({ ...snapshot.header, v: NATIVE_SESSION_LOG_V2 }), 'utf8'),
          original.subarray(firstNewline),
        ])
      } else {
        const text = decodeZstdFramesSync(original).text
        const firstNewline = text.indexOf('\n')
        const body = firstNewline >= 0 ? text.slice(firstNewline + 1) : ''
        migrated = encodeLogText(
          serializeHeader({ ...snapshot.header, v: NATIVE_SESSION_LOG_V2 }) + '\n' + body,
          'zstd',
        )
      }
      const tempHandle = await openFile(temp, 'w')
      try {
        await writeAll(tempHandle, migrated, temp)
        await tempHandle.sync()
      } finally {
        // Windows requires both handles closed before the replacement rename.
        await tempHandle.close()
      }
      this.assertDurableWriterActive()
      await rename(temp, this.path)
      renamed = true
      this.header.v = NATIVE_SESSION_LOG_V2
      await syncNativeSessionDirectory(this.stateDir, this.header.id)

      // Re-read the replacement with the v2 parser before accepting any queued
      // append. This proves the on-disk seq chain and drops any stale v1 cache
      // snapshot as the source of the writer's new baseline.
      const reloaded = await loadNativeSessionLog(this.stateDir, this.header.id)
      if (!reloaded || reloaded.header.v !== NATIVE_SESSION_LOG_V2) {
        throw new Error(`migrated session log did not reload as v2: ${this.path}`)
      }
      this.handle = await openFile(this.path, 'a')
      this.events.splice(0, this.events.length, ...reloaded.events, ...queued)
      const { nativeHistoryCache } = await import('./cache.js')
      nativeHistoryCache.invalidate(this.header.id)
      this.releaseMigrationAppends(queued)
    } catch (err) {
      if (this.superseded) {
        this.migrationAppends = null
        throw err
      }
      if (!renamed && queued.some(eventRequiresV2)) {
        // Reopening v1 is safe only for v1-compatible queued events. A queued
        // structured occurrence still requires the migration that just failed;
        // discard the uncommitted gate and close rather than corrupting v1.
        this.events.splice(this.events.length - queued.length, queued.length)
        await this.failMigration(err)
        throw err
      }
      if (!renamed) {
        // The source is still v1. Reopen it before releasing the gate; if even
        // that fails, the writer is closed rather than pretending to be live.
        try {
          await this.closeHandle()
          this.handle = await openFile(this.path, 'a')
          this.releaseMigrationAppends(queued)
        } catch (reopenErr) {
          await this.failMigration(err)
          throw new AggregateError([err, reopenErr], `failed to reopen v1 session log: ${this.path}`)
        }
        try {
          await rm(temp, { force: true })
        } catch (cleanupErr) {
          throw new AggregateError([err, cleanupErr], `failed to clean migration temp: ${temp}`)
        }
      } else {
        // The replacement has already happened. Never roll it back, and never
        // acknowledge another turn while directory durability or the writer's
        // reopened state is unknown.
        await this.failMigration(err)
      }
      throw err
    }
  }

  private releaseMigrationAppends(queued: NativeLogEvent[]): void {
    if (!this.closed && !this.superseded) {
      if (this.migrationNeutralAppends) {
        // v3 target: the canonical neutral appends already joined the baseline
        // (performMigrationV3 installed them at the rename); only their durable
        // bytes remain to be buffered, in seq order.
        for (const neutral of this.migrationNeutralAppends) {
          this.pending.push(Buffer.from(serializeEvent(neutral) + '\n', 'utf8'))
        }
      } else {
        for (const event of queued) this.pending.push(Buffer.from(serializeEvent(event) + '\n', 'utf8'))
      }
    }
    this.migrationAppends = null
    this.migrationNeutralAppends = null
    this.migrationTargetVersion = null
  }

  private async failMigration(cause: unknown): Promise<void> {
    this.migrationFatal = cause
    this.closed = true
    this.pending = []
    this.migrationAppends = null
    this.migrationNeutralAppends = null
    this.migrationTargetVersion = null
    try {
      await this.closeHandle()
    } finally {
      this.lease.release()
    }
  }

  private async closeHandle(): Promise<void> {
    if (!this.handle) return
    const handle = this.handle
    this.handle = null
    await handle.close()
  }
  /** Append one control event as an atomic durable reservation. Ordinary
   *  append/flush keeps its crash-recovery semantics; this stricter path is for
   *  selections that must not become visible in memory OR replay after a
   *  genuine write failure. Every non-rejected event appended after the prior
   *  flush is preserved with a fresh contiguous seq on rollback. */
  appendDurable(input: NativeEventInput | NativeNeutralEventInput): Promise<NativeSessionEvent | NativeLogEvent> {
    // The reservation AND any rollback share the writer-operation queue with
    // migration. No stat/truncate/restore step can interleave with its copy.
    return this.enqueueWriterOperation(() => this.performAppendDurable(input))
  }

  private async performAppendDurable(input: NativeEventInput | NativeNeutralEventInput): Promise<NativeSessionEvent | NativeLogEvent> {
    this.assertDurableReservationNotGated()
    // A resolved flush can still leave pending bytes: its captured chunk may
    // have excluded an ordinary append that landed while the write was in
    // flight. Drain until the buffer is quiescent, checking writer ownership
    // after every await so a close/superseded no-op flush cannot spin here.
    while (true) {
      await this.writePending(false)
      this.assertDurableWriterActive()
      if (this.pending.length === 0) break
    }
    // No await between the quiescence check and this snapshot: every earlier
    // ordinary event is in the durable baseline. Appends during the async stat
    // are after the baseline and will be restored by rollback below.
    const preEventCount = this.eventCount
    const preSize = (await stat(this.path)).size
    this.assertDurableWriterActive()
    this.assertDurableReservationNotGated()
    let reservation: NativeSessionEvent | NativeLogEvent | undefined
    let flushSucceeded = false
    try {
      reservation = this.append(input)
      await this.writePending(false)
      flushSucceeded = true
      // writePending deliberately no-ops after takeover/close. A resolved flush
      // is durable only while this writer still owns the path.
      this.assertDurableWriterActive()
      return reservation
    } catch (err) {
      // A close observed after a successful flush is not a write failure. Its
      // allowClosed flush still owns the ordinary pending bytes.
      if (flushSucceeded && this.closed && !this.superseded) throw err
      const appended = this.events.splice(preEventCount)
      const appendedNeutral = this.neutralEvents ? this.neutralEvents.splice(preEventCount) : null
      this.pending = []
      if (this.migrationAppends) {
        const rolledBack = new Set(appended)
        const keep = this.migrationAppends.map((event) => !rolledBack.has(event))
        this.migrationAppends = this.migrationAppends.filter((_event, index) => keep[index])
        if (this.migrationNeutralAppends) {
          this.migrationNeutralAppends = this.migrationNeutralAppends.filter((_event, index) => keep[index])
        }
      }
      // A replacement writer may already have committed newer events. Never
      // truncate its file; only discard this stale writer's uncommitted state.
      if (this.superseded) throw err
      try {
        truncateSync(this.path, preSize)
        // The canonical list holds the reservation's identity: neutral for a v3
        // baseline, legacy for a v1/v2 writer (the two are never both live).
        const canonical = appendedNeutral ?? appended
        for (const event of canonical) {
          if (event === reservation) continue
          this.restoreAfterDurableRollback(event)
        }
      } catch (rollbackErr) {
        throw new AggregateError([err, rollbackErr], `failed to roll back durable append: ${this.path}`)
      }
      throw err
    }
  }

  private restoreAfterDurableRollback(event: NativeLogEvent | NativeSessionEvent): void {
    const seq = this.eventCount
    if ('data' in event) {
      // v3: the neutral event is canonical; no legacy view exists to restore.
      const restored = { ...event, seq } as NativeSessionEvent
      this.neutralEvents!.push(restored)
      this.bufferEvent(restored)
      return
    }
    const { seq: _seq, ...rest } = event
    const restored = { ...rest, seq } as NativeLogEvent
    this.events.push(restored)
    // Restoration belongs to the durable operation, not the public append
    // contract. It re-enters the active migration gate when one exists, so a
    // restored structured event cannot be drained into the v1 source copy.
    // Otherwise a racing close's queued allowClosed flush owns these bytes.
    if (this.migrationAppends) {
      this.migrationAppends.push(restored)
      // A v3 gate buffers the canonical neutral form too. (Unreachable in
      // practice — a durable reservation refuses to start behind a migration
      // gate — but kept lockstep-correct should the ordering ever change.)
      if (this.migrationNeutralAppends) this.migrationNeutralAppends.push(migrateEventToV3(restored))
    } else {
      this.bufferEvent(restored)
    }
  }

  private assertDurableReservationNotGated(): void {
    if (this.migrationAppends) {
      throw new Error(`session log migration prevents a new durable reservation: ${this.path}`)
    }
  }

  private assertDurableWriterActive(): void {
    if (this.superseded) throw new Error(`session log writer is superseded: ${this.path}`)
    if (this.closed) throw new Error(`session log writer is closed: ${this.path}`)
  }

  flush(): Promise<void> {
    return this.enqueueFlush(false)
  }

  close(): Promise<void> {
    this.closePromise ??= this.doClose()
    return this.closePromise
  }

  private enqueueWriterOperation<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.operationChain.then(operation)
    this.operationChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private enqueueFlush(allowClosed: boolean): Promise<void> {
    return this.enqueueWriterOperation(() => this.writePending(allowClosed))
  }

  private async writePending(allowClosed: boolean): Promise<void> {
    // Re-checked after this flush acquired its slot in the write chain: a
    // takeover or close that happened while an earlier flush ran must not let
    // this writer capture its buffer for writing. This cannot cover a write
    // that was already submitted when takeover happened; that chunk can still
    // land (see the module header).
    if (this.superseded) {
      this.pending = []
      return
    }
    if (this.closed && !allowClosed) return
    if (this.pending.length === 0) return
    if (this.encoding === 'zstd') {
      await this.writePendingZstd()
      return
    }
    // Open before taking the buffer: a rejected `open` must leave the pending
    // lines in place so a retried flush can still write them.
    const handle = await this.ensureHandle()
    if (this.superseded) return
    const chunk = Buffer.concat(this.pending)
    this.pending = []
    let offset = 0
    try {
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
        if (bytesWritten === 0) throw new Error(`session log write made no progress: ${this.path}`)
        offset += bytesWritten
      }
    } catch (err) {
      // The events are already in `events`, so a later append's `seq` counts
      // them. Re-buffer exactly the bytes that did not reach the file: drop
      // them and the on-disk chain develops a seq gap, which the next load
      // rejects as corrupt. A `sync` failure is NOT re-buffered — those bytes
      // were written, and replaying them would duplicate lines.
      const unwritten = chunk.subarray(offset)
      if (unwritten.length > 0) this.pending.unshift(unwritten)
      throw err
    }
    await handle.sync()
  }

  /** Append the pending plaintext lines as one or more complete zstd frames.
   *  A write failure rolls the partial frame back to the prior frame boundary
   *  and restores the pending lines so a later flush retries a whole frame. */
  private async writePendingZstd(): Promise<void> {
    const handle = await this.ensureHandle()
    if (this.superseded) return
    // Capture the rollback boundary before taking the buffer: a stat failure
    // must leave the pending lines intact.
    const preSize = (await stat(this.path)).size
    const lines = this.pending
    this.pending = []
    let chunk: Buffer
    try {
      const frames: Buffer[] = []
      for (const payload of groupLinesIntoFramePayloads(lines)) frames.push(await encodeZstdFrame(payload))
      chunk = Buffer.concat(frames)
    } catch (err) {
      this.pending.unshift(...lines)
      throw err
    }
    let offset = 0
    try {
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
        if (bytesWritten === 0) throw new Error(`session log write made no progress: ${this.path}`)
        offset += bytesWritten
      }
    } catch (err) {
      let rollbackError: unknown
      try {
        await handle.close().catch(() => undefined)
        this.handle = null
        truncateSync(this.path, preSize)
        const syncHandle = await openFile(this.path, 'r+')
        try {
          await syncHandle.sync()
        } finally {
          await syncHandle.close()
        }
      } catch (rollbackErr) {
        rollbackError = rollbackErr
      }
      this.pending.unshift(...lines)
      if (rollbackError !== undefined) {
        throw new AggregateError([err, rollbackError], `failed to roll back compressed session log frame: ${this.path}`)
      }
      throw err
    }
    await handle.sync()
  }

  private async ensureHandle(): Promise<FileHandle> {
    this.handle ??= await openFile(this.path, 'a')
    return this.handle
  }

  private async doClose(): Promise<void> {
    this.closed = true
    try {
      await this.enqueueFlush(true)
    } finally {
      try {
        if (this.handle) {
          const handle = this.handle
          this.handle = null
          await handle.close()
        }
      } finally {
        if (writers.get(this.registryKey) === this) writers.delete(this.registryKey)
        this.lease.release()
      }
    }
  }

  private markSuperseded(): void {
    this.superseded = true
    this.pending = []
    // Release this writer's lease reference as soon as its already-submitted
    // write settles. The new writer acquired its own reference BEFORE this
    // call, so the OS lock never drops across the handoff; a superseded writer
    // that is never destroyed can no longer pin the cross-process lock.
    void this.close().catch((err) => {
      logger.warn(`[${this.header.id}] superseded session log writer close failed:`, err)
    })
  }
}
