// server/providers/native/session-log/reader.ts
//
// History read surface over the native session log. Mirrors history-reader's
// two read paths so search and paging work unchanged:
//
//   - entries: every renderable line as { index, message }, untrimmed (search
//     reads content for snippets and must not lose recall);
//   - pages: the shared `paginateRenderable` window (before / beforeUuid /
//     limit), trimmed for the wire.
//
// Both paths apply the same transformations in this order:
//   1. compact projection — the last LEGACY `session/compact` boundary
//      (`retainHistory !== true`) floors the stream: everything it supersedes
//      is replaced by its synthetic summary line. RETAIN compacts
//      (`retainHistory === true`) keep the surrounding history and render as
//      an inline boundary + summary pair at their seq position;
//   2. `repairRenderableLines`' synthetic tool_result lines for a turn a crash
//      cut short, so an interrupted session renders (and pages) as complete
//      without rewriting the log.
//
// The legacy compact floor is persistent state on disk, not an in-ring detail:
// a resumed, forked, or reopened session must see only post-compact content
// after a legacy boundary. The RENDERABLE floor here is separate from the
// MODEL-history floor (`historyFromEvents` / `lastCompactIndex` in replay.ts),
// which floors at the last compact of either kind — retain compacts keep the
// transcript visible while the model continues from the summary alone.

import { stat } from 'node:fs/promises'
import type { NativeTranscriptPort } from '../ports.js'
import type { HistoryEntry, HistoryPage, HistoryReadResult, RawLine } from '../../../../shared/transcript-format.js'
import { nativeHistoryCache, type NativeCompactVerdict } from './cache.js'
import { isSidechainEvent } from './format.js'
import type { NativeSessionEvent } from '../vocabulary/session-event.js'
import { locateNativeSessionLogPath } from './paths.js'
import { readNativeSessionLogScan } from './log.js'
import { readFileRange } from '../../../read-file-range.js'
import { repairRenderableLines } from './replay.js'
import { publicNativeHistoryLine } from '../attachment-projection.js'

/** The neutral compact boundary event (v3 canonical; a v1/v2 boundary is
 *  migrated to this shape in memory). The reader's floor/summary synthesis
 *  reads its `data` payload + envelope `seq`. */
type NeutralCompactEvent = Extract<NativeSessionEvent, { type: 'session/compact' }>

function emptyPage(): HistoryPage {
  return { messages: [], totalCount: 0, startIndex: 0, hasMore: false }
}

/** Cached durable lines plus the synthetic tail for unanswered tool_use ids.
 *  The cache itself is never mutated. */
function withRepair(lines: readonly RawLine[]): RawLine[] {
  return [...lines, ...repairRenderableLines(lines)]
}

/** The dual compact verdict the renderable projection keys on: the last
 *  LEGACY compact floors the stream, while every RETAIN compact after that
 *  floor renders as an inline marker pair (ascending seq). Folded by the line
 *  cache from the events it already parsed — no second full-file read. */
type CompactVerdict = NativeCompactVerdict

/** The synthetic summary line a compact boundary renders as. String content
 *  matches the live compact seed (and the CLI's summary frames); `normalize`
 *  passes it through unchanged, and `isCompactSummary` distinguishes it from
 *  a real user prompt. The uuid is the summary's own identity (`summaryUuid`,
 *  which the live summary frame also carries) so disk replay and the live
 *  frame dedupe to one card; legacy events without it keep the event uuid. */
function compactSummaryLine(event: NeutralCompactEvent): RawLine {
  return {
    type: 'user',
    uuid: event.data.summaryUuid ?? event.data.uuid,
    timestamp: event.data.timestamp,
    isCompactSummary: true,
    message: { role: 'user', content: event.data.text },
  }
}

/** The single compact-aware projection shared by all three read paths.
 *  A legacy floor drops every line it supersedes and prepends its synthetic
 *  projection (`legacyBoundary` picks the path's shape: entries/page render
 *  the summary only, the reconcile snapshot renders boundary + summary).
 *  Each retain marker inserts its boundary + summary pair inline at its seq
 *  position — before the first renderable line with seq > marker.seq — in
 *  every path, keeping the surrounding history. No compact → unchanged. */
function projectCompactAware(
  lines: readonly RawLine[],
  verdict: CompactVerdict,
  legacyBoundary: boolean,
): RawLine[] {
  const { legacyFloor, retainMarkers } = verdict
  const out: RawLine[] = []
  if (legacyFloor) {
    if (legacyBoundary) out.push(compactBoundaryLine(legacyFloor))
    out.push(compactSummaryLine(legacyFloor))
  }
  let next = 0
  for (const line of lines) {
    // Cached lines carry the event's `seq`; everything at or before the
    // legacy boundary is superseded.
    const seq = typeof line.seq === 'number' ? line.seq : null
    if (legacyFloor && (seq === null || seq <= legacyFloor.seq)) continue
    while (next < retainMarkers.length && seq !== null && retainMarkers[next].seq < seq) {
      const marker = retainMarkers[next++]
      out.push(compactBoundaryLine(marker), compactSummaryLine(marker))
    }
    out.push(line)
  }
  // Markers past the last renderable line (a retain compact as the log's
  // final event) still render their pair, at the tail.
  while (next < retainMarkers.length) {
    const marker = retainMarkers[next++]
    out.push(compactBoundaryLine(marker), compactSummaryLine(marker))
  }
  return out
}

/** Cached renderable lines under the compact projection (legacy floor +
 *  inline retain markers), summary-only legacy shape. */
async function loadProjectedLines(stateDir: string, id: string): Promise<RawLine[] | null> {
  const loaded = await nativeHistoryCache.load(stateDir, id)
  if (!loaded) return null
  return projectCompactAware(loaded.lines, loaded.compact, false)
}

export async function readNativeHistoryEntries(
  stateDir: string,
  id: string,
  transcriptPort: NativeTranscriptPort,
): Promise<HistoryEntry[]> {
  const lines = await loadProjectedLines(stateDir, id)
  if (!lines) return []
  const stream = withRepair(lines).map(publicNativeHistoryLine)
  // This path feeds searchMessages and the transcript seq backfill, both of
  // which must see only top-level turns. Entries keep their FULL-STREAM index
  // — the same index `readNativeHistoryPage` assigns — so a hit's
  // `messageIndex` still addresses the right page row. Sidechain entries are
  // dropped AFTER indexing, leaving a sparse (but aligned) index space.
  const entries: HistoryEntry[] = []
  for (const [index, line] of stream.entries()) {
    if (isSidechainEvent(line)) continue
    entries.push({
      index,
      // Full-stream ordinal (computed before the sidechain drop above), so
      // filtering never renumbers it (spec §4).
      sourceOrdinal: index,
      // No trim: this path feeds search, which reads content to build snippets
      // and never ships the full message over WS.
      message: transcriptPort.normalize(line, id, false),
    })
  }
  return entries
}

export async function readNativeHistoryPage(
  stateDir: string,
  id: string,
  transcriptPort: NativeTranscriptPort,
  opts: { before?: number; beforeUuid?: string; limit: number },
): Promise<HistoryPage> {
  const lines = await loadProjectedLines(stateDir, id)
  if (!lines) return emptyPage()
  const stream = withRepair(lines).map(publicNativeHistoryLine)
  return transcriptPort.paginateRenderable(stream, id, opts)
}

/** The compact boundary occurrence. The legacy floor's public entries/page
 *  projection synthesizes it away (summary only), while the reconcile
 *  snapshot and every retain marker render it: ordered reconcile must see
 *  BOTH boundary and summary as distinct occurrences (spec §11 compact).
 *  The boundary uses the event uuid; the summary uses `summaryUuid ?? uuid`
 *  — they share the event uuid only for legacy compacts and differ for
 *  retain compacts; frameKind tells the two occurrences apart. */
function compactBoundaryLine(event: NeutralCompactEvent): RawLine {
  return {
    type: 'system',
    subtype: 'compact_boundary',
    uuid: event.data.uuid,
    timestamp: event.data.timestamp,
  }
}

/** True when the log's final non-empty line is a torn (unparseable) event —
 *  the writer mid-append. The cache already ignores it; reconcile reports it.
 *  Reads the tail in growing windows instead of the whole log: the verdict
 *  only needs the last non-empty line. */
async function nativeLogTornTail(stateDir: string, id: string): Promise<boolean> {
  try {
    const located = await locateNativeSessionLogPath(stateDir, id)
    if (!located) return false
    if (located.encoding === 'zstd') {
      // Compressed logs are frames, not lines: the scan decodes the complete
      // frames and reports a torn trailing frame as the tail signal.
      const scan = await readNativeSessionLogScan(stateDir, id)
      return scan?.tornTail ?? false
    }
    const path = located.path
    const { size } = await stat(path)
    if (size === 0) return false
    const WINDOW = 64 * 1024
    let start = Math.max(0, size - WINDOW)
    for (;;) {
      const { buffer } = await readFileRange(path, start, size)
      const lines = buffer.toString('utf8').split('\n')
      let i = lines.length - 1
      while (i >= 0 && !lines[i].trim()) i--
      if (i < 0) {
        if (start === 0) return false
        start = Math.max(0, start - WINDOW)
        continue
      }
      // A first-segment line may be cut by the window start; widen until the
      // final non-empty line sits fully inside the window.
      if (i === 0 && start > 0) {
        start = Math.max(0, start - WINDOW)
        continue
      }
      try {
        JSON.parse(lines[i])
        return false
      } catch {
        return true
      }
    }
  } catch {
    return false
  }
}

/** Ordered-reconcile snapshot for the native log (spec §7.1). Emits the compact
 *  boundary + summary dual occurrence, sourceOrdinal-bearing entries, and an
 *  explicit read status. The summary-only projection in the public
 *  entries/page paths above applies to the legacy floor only; retain
 *  markers render boundary + summary in every path.
 *
 *  Deliberately WITHOUT `withRepair`: the snapshot is the seq reconcile's
 *  canonical "what belongs in the store" list, and read-time synthetic
 *  tool_result lines are a render-only fallback with a fresh random uuid per
 *  read. Feeding them into reconcile persisted them as durable rows — a
 *  second reconcile appended another copy for the same unanswered call, and a
 *  concurrent read of a LIVE session minted one that collided with the real
 *  result's seq (duplicate-seq → permanent degraded). A dead session's repair
 *  is persisted to the log by prepareResume, so it reaches the snapshot as a
 *  normal event with a stable identity. */
export async function readNativeHistorySnapshot(
  stateDir: string,
  id: string,
  transcriptPort: NativeTranscriptPort,
): Promise<HistoryReadResult> {
  const loaded = await nativeHistoryCache.load(stateDir, id)
  if (!loaded) return { status: 'missing', entries: [] }
  const stream = projectCompactAware(loaded.lines, loaded.compact, true).map(publicNativeHistoryLine)
  const entries: HistoryEntry[] = []
  for (const [index, line] of stream.entries()) {
    if (isSidechainEvent(line)) continue
    entries.push({ index, sourceOrdinal: index, message: transcriptPort.normalize(line, id, false) })
  }
  const tornTail = await nativeLogTornTail(stateDir, id)
  return tornTail ? { status: 'ok', entries, tornTail: true } : { status: 'ok', entries }
}
