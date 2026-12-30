// server/providers/native/session-log/cache.ts
//
// LRU parse cache for native session logs, mirroring jsonl-cache's freshness
// machinery without touching the claude hot path:
//
//   - Freshness key: (stat.size, stat.mtimeMs) checked on every load.
//     Unchanged          → serve from cache (zero IO beyond the stat).
//     size grew          → read ONLY the appended suffix (positioned read from
//                          the cached byte offset) and parse its complete
//                          lines (the log is append-only).
//     size shrank / same size with a new mtime → full re-parse (a rewritten
//     log).
//   - Invalidation advances a per-key generation. Full and incremental loads
//     hold a lease on that generation across every await, so a superseded read
//     retries against current state instead of committing over a replacement.
//   - Lines are parsed as canonical NEUTRAL events (v3 via parseEventLineV3;
//     v1/v2 via parseEventLine + the lossless migrateEventToV3), then projected
//     to SDK RawLines through the host adapter's history-read seam
//     (projectNativeEventToSdkLine) BEFORE the renderable filter (T13). Entries
//     store RENDERABLE raw lines — the shared isRenderableSdkMessage set PLUS
//     sidechain user/assistant frames (parent_tool_use_id != null), which the
//     transcript UI renders under their Agent card but the main history/search
//     exclude. That is the exact input `normalize` / `paginateRenderable`
//     expect. The `session/header` line is validated but not stored. The same
//     entry also holds the all-event subagent catalog, folded from the SAME
//     canonical neutral events (T15): a descriptor-only append can replace the
//     catalog while retaining the identical `lines` array.
//   - Only COMPLETE lines (up to the last '\n') are parsed. A torn final line
//     (the writer is mid-append) stays unparsed until the file grows past it.
//   - Every parsed line is validated with the same header/event validators the
//     log writer uses, so corruption and unknown versions propagate as
//     NativeSessionStorageError instead of being skipped as a bad row.
//   - The compact verdict (legacy floor + retain markers) folds from the SAME
//     parsed neutral events and rides the entry, so the reader never re-reads
//     the log to recompute it on every growth.
//   - A missing log resolves to null. The reader turns that into an empty
//     page / entry list; corruption is NOT swallowed.
//
// Incremental appends slice the file in the BYTE domain (the byte offset kept
// from the log snapshot), which is exact: `completeBytes` always sits just
// past a '\n', so the slice starts on a UTF-8 boundary.

import { stat } from 'node:fs/promises'
import { isRenderableSdkMessage, type RawLine } from '../../../../shared/transcript-format.js'
import { projectNativeEventToSdkLine } from '../../native-host-frame-adapter.js'
import { readFileRange } from '../../../read-file-range.js'
import { NativeSessionStorageError } from './errors.js'
import { isSidechainEvent, NATIVE_SESSION_LOG_V3, parseEventLine, parseEventLineV3 } from './format.js'
import { migrateEventToV3 } from './migration.js'
import type { NativeSessionEvent } from '../vocabulary/session-event.js'
import { loadNativeSessionLog } from './log.js'
import { locateNativeSessionLogPath, type NativeSessionLogEncoding } from './paths.js'
import { ZstdFrameError, decodeZstdFrames } from './zstd.js'
import { buildNativeSubagentCatalog, extendNativeSubagentCatalog } from './subagents.js'
import type { NativeSubagentCatalog } from './subagents.js'

/** Canonical neutral compact event (the only event kind the renderable
 *  projection treats as a boundary/floor). */
export type NativeCompactEvent = Extract<NativeSessionEvent, { type: 'session/compact' }>

/** The compact verdict the renderable projection keys on: the last LEGACY
 *  compact floors the stream, while every RETAIN compact after that floor
 *  renders as an inline marker pair (ascending seq). Folded from the SAME
 *  parsed neutral events as the line cache — the reader used to re-read the
 *  whole log file to recompute this on every stat change. */
export interface NativeCompactVerdict {
  legacyFloor: NativeCompactEvent | null
  retainMarkers: NativeCompactEvent[]
}

/** Fold compact events into a verdict, extending an existing one on append.
 *  A legacy compact replaces the floor and clears earlier retain markers
 *  (they are superseded); a retain compact appends a marker. */
export function foldNativeCompactVerdict(
  events: Iterable<NativeSessionEvent>,
  base?: NativeCompactVerdict,
): NativeCompactVerdict {
  let legacyFloor = base?.legacyFloor ?? null
  let retainMarkers = base ? base.retainMarkers.slice() : []
  for (const event of events) {
    if (event.type !== 'session/compact') continue
    if (event.data.retainHistory === true) {
      retainMarkers.push(event)
    } else {
      legacyFloor = event
      retainMarkers = []
    }
  }
  return { legacyFloor, retainMarkers }
}

/** A loaded, freshness-checked view of a native log. */
export interface NativeHistoryLoad {
  lines: RawLine[]
  subagents: NativeSubagentCatalog
  compact: NativeCompactVerdict
  /** Actual header version; the filename is not a format discriminator. */
  version: number
  size: number
  mtimeMs: number
}

export interface NativeHistoryCache {
  load(stateDir: string, id: string): Promise<NativeHistoryLoad | null>
  invalidate(id: string): void
}

const CACHE_CAP = 4

interface CacheEntry extends NativeHistoryLoad {
  id: string
  /** Physical log path + encoding this entry was parsed from. */
  path: string
  encoding: NativeSessionLogEncoding
  /** File byte offset just past the last parsed complete line/frame. */
  parsedBytes: number
  /** `seq` the next appended event must carry. */
  nextSeq: number
}

const cache = new Map<string, CacheEntry>()

interface CacheOwner {
  id: string
  generation: number
  inFlight: number
}

interface LoadLease {
  key: string
  owner: CacheOwner
  generation: number
}

const owners = new Map<string, CacheOwner>()

function cleanupOwner(key: string): void {
  if (cache.has(key)) return
  const owner = owners.get(key)
  if (owner?.inFlight === 0) owners.delete(key)
}

function acquire(key: string, id: string): LoadLease {
  let owner = owners.get(key)
  if (!owner) {
    owner = { id, generation: 0, inFlight: 0 }
    owners.set(key, owner)
  }
  owner.inFlight++
  return { key, owner, generation: owner.generation }
}

function release(lease: LoadLease): void {
  lease.owner.inFlight--
  cleanupOwner(lease.key)
}

function isCurrent(lease: LoadLease): boolean {
  return owners.get(lease.key) === lease.owner && lease.owner.generation === lease.generation
}

function keyOf(stateDir: string, id: string): string {
  return `${stateDir}\0${id}`
}

function touch(key: string, entry: CacheEntry): CacheEntry {
  cache.delete(key)
  cache.set(key, entry)
  while (cache.size > CACHE_CAP) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
    cleanupOwner(oldest)
  }
  return entry
}

function isErrno(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === code
}

function parseLine(line: string, id: string, path: string): unknown {
  try {
    return JSON.parse(line)
  } catch (err) {
    throw new NativeSessionStorageError(
      'corrupt',
      `invalid JSON in session log: ${(err as Error).message}`,
      id,
      path,
    )
  }
}

/** Project neutral durable events to SDK RawLines through the host adapter's
 *  history-read seam (T13), then keep the renderable set. The seam returns null
 *  for non-renderable operational events; sidechain message lines are kept for
 *  the transcript UI (the main history/search exclude them downstream). */
function collectRenderable(events: Iterable<NativeSessionEvent>, sessionId: string): RawLine[] {
  const lines: RawLine[] = []
  for (const event of events) {
    const line = projectNativeEventToSdkLine(event, sessionId)
    if (line && (isRenderableSdkMessage(line) || isSidechainEvent(line))) lines.push(line)
  }
  return lines
}

/** Parse the whole log. `loadNativeSessionLog` validates the header version,
 *  every committed event, and the seq chain — so corruption throws here. */
async function fullParse(
  stateDir: string,
  id: string,
  key: string,
  lease: LoadLease,
  size: number,
  mtimeMs: number,
): Promise<NativeHistoryLoad | null> {
  const snapshot = await loadNativeSessionLog(stateDir, id)
  if (!isCurrent(lease)) return load(stateDir, id)
  if (!snapshot) {
    cache.delete(key)
    return null
  }
  // A v3 log carries canonical neutral events; a not-yet-migrated v1/v2 log is
  // normalized to neutral in memory (the same lossless migration T12 runs at
  // open). The renderable lines project from neutral through the adapter seam.
  const neutralEvents = snapshot.neutralEvents ?? snapshot.events.map(migrateEventToV3)
  return touch(key, {
    id,
    lines: collectRenderable(neutralEvents, id),
    // The subagent catalog folds the same canonical neutral events (T15); no
    // legacy read-view projection is needed for it.
    subagents: buildNativeSubagentCatalog(neutralEvents, id),
    compact: foldNativeCompactVerdict(neutralEvents),
    version: snapshot.header.v,
    path: snapshot.path,
    encoding: snapshot.encoding,
    parsedBytes: snapshot.completeBytes,
    nextSeq: neutralEvents.length,
    size,
    mtimeMs,
  })
}

/** Parse only the lines appended after the cached byte offset. */
async function appendParse(
  stateDir: string,
  id: string,
  key: string,
  lease: LoadLease,
  cached: CacheEntry,
): Promise<NativeHistoryLoad | null> {
  const path = cached.path
  // Read only the appended suffix — the prefix was already parsed and this
  // cache's freshness check proved the size grew. open+fstat gives the exact
  // file version these bytes came from.
  const { buffer, size: actualSize, mtimeMs: actualMtimeMs } = await readFileRange(path, cached.parsedBytes)
  if (!isCurrent(lease)) return load(stateDir, id)
  if (actualSize < cached.parsedBytes) {
    // The file shrank between stat and read — the cached lines describe
    // content that no longer exists. Rebuild from scratch.
    return fullParse(stateDir, id, key, lease, actualSize, actualMtimeMs)
  }

  const suffix = buffer
  let chunk: string
  let consumedBytes: number
  if (cached.encoding === 'zstd') {
    let decoded: Awaited<ReturnType<typeof decodeZstdFrames>>
    try {
      decoded = await decodeZstdFrames(suffix)
    } catch (err) {
      if (err instanceof ZstdFrameError) {
        throw new NativeSessionStorageError('corrupt', `compressed session log is corrupt: ${err.message}`, id, path)
      }
      throw err
    }
    if (!isCurrent(lease)) return load(stateDir, id)
    if (decoded.frames === 0) {
      // Only a torn partial frame was appended: nothing to parse yet, but
      // adopt the new stat so the next identical stat is a hit.
      return touch(key, { ...cached, size: actualSize, mtimeMs: actualMtimeMs })
    }
    if (decoded.text.length > 0 && !decoded.text.endsWith('\n')) {
      throw new NativeSessionStorageError(
        'corrupt',
        'compressed session log complete frame does not end on a line boundary',
        id,
        path,
      )
    }
    chunk = decoded.text
    consumedBytes = decoded.completeBytes
  } else {
    const lastNewline = suffix.lastIndexOf(0x0a)
    if (lastNewline < 0) {
      // Only a torn partial line was appended (or growth landed inside an
      // earlier torn line): nothing to parse yet, but adopt the new stat so the
      // next identical stat is a hit.
      return touch(key, { ...cached, size: actualSize, mtimeMs: actualMtimeMs })
    }
    chunk = suffix.subarray(0, lastNewline + 1).toString('utf8')
    consumedBytes = lastNewline + 1
  }
  const rawLines = chunk.split('\n')
  rawLines.pop() // the chunk ends with '\n', so split leaves a trailing ''

  // Parse each appended line into the canonical neutral event (v3 directly;
  // v1/v2 through the lossless migration). Both the renderable lines (via the
  // adapter seam) and the subagent catalog (T15) consume these neutral events;
  // no legacy read-view projection remains on the append path.
  const neutralEvents: NativeSessionEvent[] = []
  let nextSeq = cached.nextSeq
  for (const line of rawLines) {
    const raw = parseLine(line, id, path)
    if (cached.version === NATIVE_SESSION_LOG_V3) {
      neutralEvents.push(parseEventLineV3(raw, nextSeq, id, path))
    } else {
      neutralEvents.push(migrateEventToV3(parseEventLine(raw, nextSeq, id, path, cached.version)))
    }
    nextSeq++
  }
  const lines = collectRenderable(neutralEvents, id)

  return touch(key, {
    id,
    lines: lines.length > 0 ? cached.lines.concat(lines) : cached.lines,
    subagents: extendNativeSubagentCatalog(cached.subagents, neutralEvents),
    compact: neutralEvents.some((event) => event.type === 'session/compact')
      ? foldNativeCompactVerdict(neutralEvents, cached.compact)
      : cached.compact,
    version: cached.version,
    path: cached.path,
    encoding: cached.encoding,
    parsedBytes: cached.parsedBytes + consumedBytes,
    nextSeq,
    size: actualSize,
    mtimeMs: actualMtimeMs,
  })
}

async function load(stateDir: string, id: string): Promise<NativeHistoryLoad | null> {
  const key = keyOf(stateDir, id)
  const lease = acquire(key, id)
  try {
    const located = await locateNativeSessionLogPath(stateDir, id)
    if (!located) {
      if (!isCurrent(lease)) return await load(stateDir, id)
      cache.delete(key)
      return null
    }
    let fileStat: { size: number; mtimeMs: number }
    try {
      fileStat = await stat(located.path)
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) throw err
      if (!isCurrent(lease)) return await load(stateDir, id)
      cache.delete(key)
      return null
    }

    if (!isCurrent(lease)) return await load(stateDir, id)
    const cached = cache.get(key)
    const sameLog = cached !== undefined && cached.path === located.path && cached.encoding === located.encoding
    if (sameLog && cached.size === fileStat.size && cached.mtimeMs === fileStat.mtimeMs) {
      return touch(key, cached)
    }
    if (sameLog && fileStat.size > cached.size) {
      return await appendParse(stateDir, id, key, lease, cached)
    }
    return await fullParse(stateDir, id, key, lease, fileStat.size, fileStat.mtimeMs)
  } finally {
    release(lease)
  }
}

export const nativeHistoryCache: NativeHistoryCache = {
  load,
  invalidate(id) {
    for (const [key, owner] of owners) {
      if (owner.id !== id) continue
      owner.generation++
      cache.delete(key)
      cleanupOwner(key)
    }
  },
}