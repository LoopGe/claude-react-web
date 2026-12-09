// Server-side derivation of the TaskCreate/TaskUpdate checklist state from
// the FULL transcript (a native session's neutral v3 log via
// nativeHistoryCache). The client folds only its in-memory window, so
// creates beyond the ring/memory cap degrade to `Task #N` stubs — this
// module is the authoritative base layer the client merges under its window
// fold (shared/task-list.ts#mergeTaskList).
//
// No new persistence: the transcript IS the persistence. Every call re-folds
// the cached parsed lines (O(lines) over already-parsed JS objects — ms at
// multi-thousand-line scale), so state is always a pure function of the
// transcript: no write path, no crash-recovery divergence.
//
// Native logs carry sidechain frames INLINE (parent provenance, one log) and
// the native read cache keeps them, so the derive folds main + sidechain in
// a single pass.

import { performance } from 'node:perf_hooks'
import { nativeHistoryCache } from './providers/native/session-log/cache.js'
import { metrics } from './metrics.js'
import { createLogger } from './log.js'
import {
  buildTaskStateMap,
  countTaskEvents,
  type TasklistSnapshotPayload,
  type TasklistSnapshotTask,
} from '../shared/task-list.js'
import { isHumanUserMessage } from '../shared/user-frames.js'
import type { TasklistSource } from './providers/types.js'

const log = createLogger('tasklist')

/** Pure fold over transcript lines. `boundary` is the line index of the
 *  last genuine human input; a resolved task last touched strictly before
 *  it is flagged stale (the "user has moved on" cleanup, computed with
 *  full-transcript coordinates the client window cannot see).
 *
 *  The boundary scan adds the sidechain exclusion on top of the shared
 *  live-frame discriminator: a sidechain line carries isSidechain:true, and
 *  a subagent's prompt is not the user moving on. */
export function deriveTaskListFromLines(lines: readonly unknown[]): TasklistSnapshotPayload {
  let boundary = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] as Parameters<typeof isHumanUserMessage>[0]
    if (isHumanUserMessage(line) && line.isSidechain !== true) {
      boundary = i
      break
    }
  }
  const tasks = buildTaskStateMap(lines)
  const rev = countTaskEvents(lines)
  if (!tasks) return { rev: 0, tasks: [] }
  const out: TasklistSnapshotTask[] = []
  for (const t of tasks.values()) {
    // In-flight creates (result not yet on disk) never enter the snapshot —
    // the client's window fold owns them via its pending:<toolUseId> key.
    if (t.provisional) continue
    const resolved = t.status === 'completed' || t.status === 'cancelled'
    out.push({
      id: t.id,
      subject: t.subject,
      ...(t.description !== undefined ? { description: t.description } : {}),
      status: t.status,
      ...(t.activeForm !== undefined ? { activeForm: t.activeForm } : {}),
      stale: resolved && t.lastTouched < boundary,
    })
  }
  return { rev, tasks: out }
}

/** The provider-owned transcript source for the derive. The contract home
 *  is the provider seam (AgentProvider.tasklistSource returns it); re-exported
 *  here so the derive's host consumers (manager / broadcaster) take the type
 *  from the derive module itself. */
export type { TasklistSource } from './providers/types.js'

/** Derive the snapshot for one session. [] payload on any failure — the
 *  client degrades to its window fold.
 *
 *  `source` selects the provider-owned durable log: the neutral v3 event log
 *  under `stateDir`, read through the SAME host read cache the history path
 *  uses (events projected to SDK RawLines at the adapter seam, renderable
 *  main + sidechain lines in seq order). A provider without such a log
 *  passes no source and gets the empty snapshot. */
export async function deriveTaskListForSession(
  sessionId: string,
  source?: TasklistSource,
): Promise<TasklistSnapshotPayload> {
  const t0 = performance.now()
  const observeMs = () => metrics.observe('tasklist_derive_ms', performance.now() - t0)
  try {
    if (!source) { observeMs(); return { rev: 0, tasks: [] } }
    const loaded = await nativeHistoryCache.load(source.stateDir, sessionId)
    // null = no log on disk (a session that never completed a turn).
    // Corruption THROWS in the cache and lands in the outer catch → degraded
    // empty. No compact floor: task state is cumulative across compacts.
    if (!loaded) { observeMs(); return { rev: 0, tasks: [] } }
    const payload = deriveTaskListFromLines(loaded.lines)
    observeMs()
    return payload
  } catch (err) {
    // Observing the degraded paths too: a session stuck failing derives
    // must show up in tasklist_derive_ms, not vanish from the histogram.
    observeMs()
    log.warn(`[${sessionId}] tasklist derive failed: ${err instanceof Error ? err.message : String(err)}`)
    return { rev: 0, tasks: [] }
  }
}
