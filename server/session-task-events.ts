// Pure task-state folding and snapshot broadcast for the session pump and
// manager. Extracted from session-pump.ts so the pump loop keeps only frame
// orchestration (persistence, watcher cancellation, rebuild scheduling and
// tasklist refresh callbacks remain at the pump/host call sites).

import { readFile } from 'node:fs/promises'
import type { SDKMessage } from '../shared/sdk-shapes/index.js'
import type { Session } from './session-types.js'
import { MAX_TERMINAL_TASKS, isTerminalTaskStatus, normalizeTaskType, type TaskRecordUi, type TaskResourceLink } from '../shared/tasks.js'
import { broadcastTasksSnapshot } from './session-broadcaster.js'
import { parseTaskNotificationInjection, parseUnroutableCompletion } from '../shared/user-frames.js'
import { createLogger } from './log.js'

const log = createLogger('task-events')

export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const block = content as { type?: unknown; text?: unknown }
    return block.type === 'text' && typeof block.text === 'string' ? block.text : ''
  }
  if (!Array.isArray(content)) return ''
  return (content as Array<{ type?: string; text?: unknown }>)
    .filter((x) => x?.type === 'text' && typeof x.text === 'string')
    .map((x) => x.text as string)
    .join('\n')
}

function backgroundTaskIdOf(msg: SDKMessage): string | undefined {
  const result = (msg as { tool_use_result?: unknown }).tool_use_result
  if (!result || typeof result !== 'object') return undefined
  const id = (result as { backgroundTaskId?: unknown }).backgroundTaskId
  return typeof id === 'string' ? id : undefined
}

/** Foreground shell completion frames carry no inline result and an empty
 * output_file: their stdout/stderr arrives only in the ordinary tool_result.
 * Join that payload to the task record before the transcript copy is trimmed,
 * so the Tasks preview and its durable sidecar retain the same output.
 * Background shell launch acknowledgements are deliberately excluded — their
 * final output comes from output_file on task_notification. */
export function applyTaskToolResults(session: Session, msg: SDKMessage): boolean {
  if (msg.type !== 'user') return false
  const content = (msg as { message?: { content?: unknown } }).message?.content
  if (!Array.isArray(content)) return false
  const backgroundTaskId = backgroundTaskIdOf(msg)
  let changed = false
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const b = block as { type?: unknown; tool_use_id?: unknown; content?: unknown }
    if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue
    for (const rec of session.runtime.tasks.tasks.values()) {
      if (rec.taskType !== 'shell' || rec.isBackgrounded === true || rec.toolUseId !== b.tool_use_id) continue
      const text = toolResultText(b.content)
      if (!text || backgroundTaskId === rec.taskId || rec.result === text) break
      session.runtime.tasks.tasks.set(rec.taskId, { ...rec, result: text, updatedAt: Date.now() })
      changed = true
      break
    }
  }
  if (changed) broadcastTasksSnapshot(session)
  return changed
}

/** System subtypes folded into `session.runtime.tasks.tasks` by applyTaskEvent. The
 *  first three are EPHEMERAL task-state events — the pump early-continues
 *  on them (never history ring, never the message channel). The fourth
 *  (`task_notification`) additionally flows through the normal
 *  ring+broadcast path because the client reducer's async-subagent
 *  completion branch depends on it. */
export const TASK_EVENT_SUBTYPES = new Set(['task_started', 'task_updated', 'task_progress', 'task_notification'])

function isTaskRecordStatus(v: unknown): v is import('../shared/tasks.js').TaskStatus {
  return v === 'pending' || v === 'running' || v === 'completed' || v === 'failed'
    || v === 'killed' || v === 'stopped' || v === 'paused'
}

/** Narrow an SDK string field: present and non-empty, else undefined. Shared
 *  by the task_* frame writers and the background_tasks_changed snapshot
 *  fold so an empty string never lands on a record (the UI's ?? fallback
 *  chain treats '' as a real value). */
function frameStr(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined
}

/** Narrow `subagent_type` (SDK 0.3.293): the agent type (Explore / Plan /
 *  general-purpose / …) for local_agent tasks — but 'main-session' for a
 *  backgrounded MAIN session, which is not an agent type and would surface
 *  as one (TasksPanel's row label prefers subagentType over taskType).
 *  Dropped here at the single point every task writer funnels through.
 *  NOTE this does NOT gate the subagent bot icon / transcript drill-in —
 *  those key on taskType === 'subagent' (a backgrounded main session is
 *  task_type local_agent → 'subagent'), a pre-existing UI affordance issue
 *  outside this fold's control. */
function subagentTypeOf(v: unknown): string | undefined {
  const s = frameStr(v)
  return s === 'main-session' ? undefined : s
}

/** Stale-run guard (SDK 0.3.295 run_id): run ids of one task sort, by plain
 *  string comparison, in the order the runs opened — a frame naming a run
 *  strictly BEFORE the record's current run is a late event from a
 *  superseded run. Untagged frames (older CLIs, watcher-synthesized
 *  notifications) and records without a known run never trip the guard.
 *  Shared by applyTaskEvent and applyBackgroundTasksChanged so the rule
 *  lives in exactly one place. */
function isStaleRun(recordRunId: string | undefined, frameRunId: string | undefined): boolean {
  return recordRunId !== undefined && frameRunId !== undefined && frameRunId < recordRunId
}

/** Fold one SDK task_* system frame into `session.runtime.tasks.tasks` and push a full
 *  snapshot to the session's taskSubscribers. Upsert semantics: a
 *  task_updated / task_progress / task_notification may arrive without a
 *  prior task_started (frame loss / late subscribe / CLI quirks), so a
 *  missing record is created as a stub from whatever the frame carries —
 *  the UI shows partial state rather than a hole. Pure w.r.t. the frame —
 *  never throws on malformed input. Exported for unit tests.
 *
 *  Also used by the SessionManager's watcher path: a synthesized
 *  task_notification (subagent-watcher backstop) is folded through the same
 *  helper so the seeded record settles consistently. */
export function applyTaskEvent(session: Session, msg: SDKMessage): void {
  if (msg.type !== 'system') return
  const raw = msg as {
    subtype?: unknown
    task_id?: unknown
    tool_use_id?: unknown
    description?: unknown
    subagent_type?: unknown
    task_type?: unknown
    workflow_name?: unknown
    skip_transcript?: unknown
    ambient?: unknown
    is_backgrounded?: unknown
    patch?: unknown
    last_tool_name?: unknown
    status?: unknown
    result?: unknown
    reason?: unknown
    exit_code?: unknown
    resource_links?: unknown
    receivedAt?: unknown
    run_id?: unknown
  }
  if (raw.subtype !== 'task_started' && raw.subtype !== 'task_updated'
    && raw.subtype !== 'task_progress' && raw.subtype !== 'task_notification') return
  if (typeof raw.task_id !== 'string' || raw.task_id === '') return

  const str = frameStr
  const now = Date.now()
  const frameTime = typeof raw.receivedAt === 'number' ? raw.receivedAt : undefined
  const runId = str(raw.run_id)

  const existing = session.runtime.tasks.tasks.get(raw.task_id)
  // Stale-run guard (SDK 0.3.295 run_id): a resumed task keeps its task_id
  // and opens a new run, and run ids of one task sort, by plain string
  // comparison, in the order the runs opened. A frame naming a run strictly
  // BEFORE the record's current run is a late event from a superseded run —
  // accept it and a 'task_updated' from the dead run would flip the record
  // back to 'running', or a late terminal would overwrite the new run's
  // state. Frames WITHOUT run_id pass through (older CLIs, the watcher's
  // synthesized notifications); a frame naming the SAME or a LATER run
  // proceeds and advances the record's runId.
  if (isStaleRun(existing?.runId, runId)) return
  const nextRunId = runId ?? existing?.runId
  if (raw.subtype === 'task_started') {
    // Spread the existing record first (upsert, not replace): a duplicate /
    // out-of-order task_started — e.g. a real frame arriving AFTER the
    // watcher's seed, or a re-emission on task restart — must not erase
    // state an earlier frame already established (isBackgrounded from a
    // task_updated patch, lastToolName from task_progress).
    // SDKTaskStartedMessage carries none of those fields, so the fallbacks
    // below keep the prior values; endedAt clears because the task is
    // (re)running.
    session.runtime.tasks.tasks.set(raw.task_id, {
      ...existing,
      taskId: raw.task_id,
      toolUseId: str(raw.tool_use_id) ?? existing?.toolUseId,
      description: str(raw.description) ?? existing?.description ?? '',
      subagentType: subagentTypeOf(raw.subagent_type) ?? existing?.subagentType,
      // Frames carry the internal discriminant (local_bash / local_agent /
      // local_workflow); the record always holds the friendly label the UI
      // matches on. See normalizeTaskType.
      taskType: normalizeTaskType(str(raw.task_type)) ?? existing?.taskType,
      workflowName: str(raw.workflow_name) ?? existing?.workflowName,
      runId: nextRunId,
      status: 'running',
      skipTranscript: raw.skip_transcript === true ? true : existing?.skipTranscript,
      ambient: raw.ambient === true ? true : existing?.ambient,
      isBackgrounded: typeof raw.is_backgrounded === 'boolean'
        ? raw.is_backgrounded
        : existing?.isBackgrounded,
      startedAt: frameTime ?? existing?.startedAt,
      // A genuinely new run starts with no output. A duplicate start for the
      // same run (or an untagged older-CLI start) keeps any already-folded
      // tool_result, while a restarted task can never show the prior run's.
      result: nextRunId !== existing?.runId ? undefined : existing?.result,
      // A new run is a new delivery life: the prior run's terminal never
      // speaks for this one, so the restart ledger starts clean.
      deliveredToModel: nextRunId !== existing?.runId ? undefined : existing?.deliveredToModel,
      restartNoticedAt: nextRunId !== existing?.runId ? undefined : existing?.restartNoticedAt,
      endedAt: undefined,
      updatedAt: now,
    })
  } else if (raw.subtype === 'task_updated') {
    // patch: { status?, description?, end_time?, error?, is_backgrounded? }
    const patch = (raw.patch && typeof raw.patch === 'object' ? raw.patch : {}) as {
      status?: unknown; description?: unknown; end_time?: unknown; is_backgrounded?: unknown
    }
    const rec = existing ?? {
      taskId: raw.task_id, description: '', status: 'running' as const, updatedAt: now,
    }
    session.runtime.tasks.tasks.set(raw.task_id, {
      ...rec,
      toolUseId: str(raw.tool_use_id) ?? rec.toolUseId,
      description: str(patch.description) ?? str(raw.description) ?? rec.description,
      runId: nextRunId,
      status: isTaskRecordStatus(patch.status) ? patch.status : rec.status,
      isBackgrounded: typeof patch.is_backgrounded === 'boolean' ? patch.is_backgrounded : rec.isBackgrounded,
      // A terminal patch opens the "did the model hear about it?" question
      // only when it has no answer yet; a fold of the real injection later
      // (or earlier) owns the final value.
      deliveredToModel: isTaskRecordStatus(patch.status) && isTerminalTaskStatus(patch.status)
        ? (rec.deliveredToModel ?? false)
        : rec.deliveredToModel,
      endedAt: typeof patch.end_time === 'number' ? patch.end_time : rec.endedAt,
      updatedAt: now,
    })
  } else if (raw.subtype === 'task_progress') {
    const rec = existing ?? {
      taskId: raw.task_id, toolUseId: str(raw.tool_use_id), description: '', status: 'running' as const, updatedAt: now,
    }
    session.runtime.tasks.tasks.set(raw.task_id, {
      ...rec,
      description: str(raw.description) ?? rec.description,
      subagentType: subagentTypeOf(raw.subagent_type) ?? rec.subagentType,
      runId: nextRunId,
      lastToolName: str(raw.last_tool_name) ?? rec.lastToolName,
      updatedAt: now,
    })
  } else {
    // task_notification — terminal completion signal (completed/failed/stopped)
    const rec = existing ?? {
      taskId: raw.task_id, description: '', status: 'running' as const, updatedAt: now,
    }
    const status = raw.status === 'completed' || raw.status === 'failed' || raw.status === 'stopped'
      ? raw.status
      : rec.status
    session.runtime.tasks.tasks.set(raw.task_id, {
      ...rec,
      toolUseId: str(raw.tool_use_id) ?? rec.toolUseId,
      description: str(raw.description) ?? rec.description,
      runId: nextRunId,
      status,
      result: str(raw.result) ?? rec.result,
      // SDK 0.3.273: present only when the task did not end through an
      // ordinary completion/failure/stop (currently 'worker_restart').
      reason: raw.reason === 'worker_restart' ? 'worker_restart' : rec.reason,
      // Process exit code of a shell run (native provider). Absent where no
      // code exists; a numeric frame always wins over the prior value.
      exitCode: typeof raw.exit_code === 'number' && Number.isFinite(raw.exit_code)
        ? raw.exit_code
        : rec.exitCode,
      // SDK 0.3.257: files a backgrounded MCP task returned by reference.
      resourceLinks: normalizeResourceLinks(raw.resource_links) ?? rec.resourceLinks,
      // Same ledger as the task_updated patch: the terminal frame says the
      // result EXISTS, not that the model has seen it. applyTaskNotificationInjection
      // flips this once the transcript row carrying it is folded.
      deliveredToModel: isTerminalTaskStatus(status) ? (rec.deliveredToModel ?? false) : rec.deliveredToModel,
      endedAt: frameTime ?? rec.endedAt,
      updatedAt: now,
    })
  }

  pruneAndBroadcastTasks(session)
}

/** Resolve the file-backed body of a system/task_notification before the
 * synchronous task fold. The original frame still flows to the transcript
 * unchanged; the clone exists only to pass the body through applyTaskEvent's
 * established result narrowing and snapshot persistence path. */
export async function taskNotificationWithOutput(session: Session, msg: SDKMessage): Promise<SDKMessage> {
  const raw = msg as { task_id?: unknown; output_file?: unknown; result?: unknown }
  if (typeof raw.output_file !== 'string' || raw.output_file === '') return msg
  if (typeof raw.result === 'string' && raw.result !== '') return msg
  try {
    const result = await readFile(raw.output_file, 'utf8')
    return { ...msg, result } as unknown as SDKMessage
  } catch (err) {
    log.warn(`[session ${session.meta.id}] failed reading output for task ${String(raw.task_id ?? '')}:`, err)
    return msg
  }
}

/** Narrow the SDK's `resource_link` blocks to the fields the UI renders,
 *  dropping malformed entries. Returns undefined when nothing usable remains
 *  so an existing value is preserved on a frame that carries none. */
function normalizeResourceLinks(raw: unknown): TaskResourceLink[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: TaskResourceLink[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as { uri?: unknown; name?: unknown; title?: unknown; mimeType?: unknown }
    if (typeof r.uri !== 'string' || r.uri === '') continue
    out.push({
      uri: r.uri,
      name: typeof r.name === 'string' && r.name !== '' ? r.name : r.uri,
      ...(typeof r.title === 'string' && r.title !== '' ? { title: r.title } : {}),
      ...(typeof r.mimeType === 'string' && r.mimeType !== '' ? { mimeType: r.mimeType } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

/** Evict oldest terminal records beyond the cap. Active tasks are never
 *  evicted; insertion order tracks start order, so the first terminal hit
 *  is the oldest. Shared by applyTaskEvent and the Stop-hook reconciliation
 *  (which can settle several records at once). */
function pruneTerminalTasks(session: Session): void {
  let terminals = 0
  for (const rec of session.runtime.tasks.tasks.values()) {
    if (isTerminalTaskStatus(rec.status)) terminals++
  }
  if (terminals <= MAX_TERMINAL_TASKS) return
  for (const [taskId, rec] of session.runtime.tasks.tasks) {
    if (terminals <= MAX_TERMINAL_TASKS) break
    if (isTerminalTaskStatus(rec.status)) {
      session.runtime.tasks.tasks.delete(taskId)
      terminals--
    }
  }
}

/** Prune terminal overflow and broadcast the current snapshot. Exported so
 *  SessionManager's sidecar hydrate path reuses the same cap + fan-out. */
export function pruneAndBroadcastTasks(session: Session): void {
  pruneTerminalTasks(session)
  broadcastTasksSnapshot(session)
}

/** Fold a harness `<task-notification>` user-role XML injection into
 *  `session.runtime.tasks.tasks`. `applyTaskEvent` only handles the system-frame shape,
 *  so this fold is the XML injection's only path into the task map.
 *
 *  KEYING (Review Focus #1): `applyTaskEvent` keys the map by `task_id`.
 *  The XML injection may carry no `<task-id>` at all, in which case
 *  `inj.taskId` falls back to `<tool-use-id>` — and writing under that key
 *  would create a SECOND record for a task that `task_started` already
 *  registered under its `task_id` (two TasksPanel rows for one task, one
 *  stuck `running`). So: look for an existing record by `toolUseId` FIRST
 *  and reuse its map key; only when no match exists do we write a new entry
 *  under `inj.taskId`.
 *
 *  `result` is the inline `<result>` body. The `system/task_notification`
 *  path is hydrated separately by the pump from a foreground tool_result or
 *  the completion's output_file before applyTaskEvent folds it.
 *
 *  UNROUTABLE COMPLETIONS: an injection with a non-empty `<result>` but no
 *  `<tool-use-id>` (a background agent stopping again after a resume) is
 *  merged into the record keyed by its `<task-id>`, CREATING a terminal
 *  record when none exists (the original was evicted by the terminal cap or
 *  never seeded). The created record keys the disk transcript by taskId
 *  (the agentId), so it needs no toolUseId. The client's row filter hides
 *  the transcript row only when the record holds THIS result, by content
 *  generation. Monitor `<event>`-only and status-only notices never settle
 *  or create a record.
 *
 *  Returns whether a record was written, so the caller persists the task
 *  sidecar only on an actual fold. */
export function applyTaskNotificationInjection(session: Session, msg: SDKMessage): boolean {
  const frame = msg as Parameters<typeof parseTaskNotificationInjection>[0]
  const inj = parseTaskNotificationInjection(frame)
  if (!inj) {
    const completion = parseUnroutableCompletion(frame)
    if (!completion) return false
    const existing = session.runtime.tasks.tasks.get(completion.taskId)
    const now = Date.now()
    session.runtime.tasks.tasks.set(completion.taskId, existing
      ? {
          ...existing,
          status: completion.status,
          result: completion.result,
          deliveredToModel: true,
          endedAt: now,
          updatedAt: now,
        }
      : {
          taskId: completion.taskId,
          description: completion.summary ?? '',
          taskType: 'subagent',
          status: completion.status,
          isBackgrounded: true,
          result: completion.result,
          deliveredToModel: true,
          endedAt: now,
          updatedAt: now,
        })
    pruneAndBroadcastTasks(session)
    return true
  }
  const now = Date.now()
  // Prefer the key of a record this tool_use_id already owns (created by
  // task_started under its task_id). Fall back to the injection's own key.
  let key = inj.taskId
  let existing: TaskRecordUi | undefined
  for (const [k, rec] of session.runtime.tasks.tasks) {
    if (rec.toolUseId === inj.toolUseId) { key = k; existing = rec; break }
  }
  if (!existing) existing = session.runtime.tasks.tasks.get(key)
  session.runtime.tasks.tasks.set(key, {
    taskId: existing?.taskId ?? inj.taskId,
    toolUseId: inj.toolUseId,
    description: existing?.description ?? inj.summary ?? '',
    subagentType: existing?.subagentType,
    taskType: existing?.taskType,
    workflowName: existing?.workflowName,
    status: inj.status,
    isBackgrounded: existing?.isBackgrounded,
    skipTranscript: existing?.skipTranscript,
    ambient: existing?.ambient,
    // `inj.summary` is the completion note, so it may seed `description` above
    // (a stub with no task_started still needs a title).
    lastToolName: existing?.lastToolName,
    reason: existing?.reason,
    result: inj.result ?? existing?.result,
    resourceLinks: existing?.resourceLinks,
    // This row IS the model-visible notice: folding it settles the restart
    // ledger's question for this task (and keeps any already-queued restart
    // reminder marker so a later respawn does not repeat it).
    deliveredToModel: true,
    restartNoticedAt: existing?.restartNoticedAt,
    runId: existing?.runId,
    startedAt: existing?.startedAt,
    endedAt: now,
    updatedAt: now,
  })
  pruneAndBroadcastTasks(session)
  return true
}

/** Fold a `system/background_tasks_changed` frame into `session.runtime.tasks.tasks`.
 *
 *  The SDK emits this as a REPLACE-semantics snapshot of the LIVE background
 *  task set whenever membership changes (start / completion / kill / a
 *  foreground agent being backgrounded) and — crucially — right behind a
 *  repeated `initialize`, so a reconnecting host that missed the edge
 *  `task_started`/`task_updated`/`task_notification` stream can reconcile.
 *
 *  Forward-only reconciliation: each listed task means "running right now",
 *  so a missing record is seeded as a running, backgrounded record; an
 *  existing record is only back-filled for fields it still lacks (never
 *  demoted, never deleted — the live set only tracks background tasks, so a
 *  foreground/completed task absent from it must keep its state). A
 *  background agent that finished during a disconnect is reconciled by the
 *  subagent-watcher's synthesized task_notification, not by this frame. */
export function applyBackgroundTasksChanged(session: Session, msg: SDKMessage): void {
  if (msg.type !== 'system') return
  const raw = msg as { subtype?: unknown; tasks?: unknown }
  if (raw.subtype !== 'background_tasks_changed' || !Array.isArray(raw.tasks)) return
  const now = Date.now()
  for (const t of raw.tasks as Array<Record<string, unknown>>) {
    const taskId = typeof t.task_id === 'string' && t.task_id !== '' ? t.task_id : ''
    if (!taskId) continue
    const existing = session.runtime.tasks.tasks.get(taskId)
    // Stale-run guard, same rule as applyTaskEvent: a snapshot entry naming
    // a run strictly before the record's current run describes a superseded
    // run of the same task — forward-only reconciliation must not
    // back-fill from it.
    const entryRunId = frameStr(t.run_id)
    if (isStaleRun(existing?.runId, entryRunId)) continue
    if (existing) {
      const next = { ...existing }
      if (!next.description && typeof t.description === 'string') next.description = t.description
      if (!next.taskType && typeof t.task_type === 'string') next.taskType = normalizeTaskType(t.task_type)
      // SDK 0.3.293: snapshot entries carry an optional subagent_type, so a
      // host can name each subagent's type without pairing with task_started.
      if (!next.subagentType) next.subagentType = subagentTypeOf(t.subagent_type)
      // SDK 0.3.295: a LATER entry run is the reconciliation channel for a
      // new run whose task_started was missed during a disconnect — advance
      // to it, or the stale guard would keep accepting the dead run's late
      // frames by equality. (Same-run re-emissions are equal: no-op.)
      if (entryRunId !== undefined && (next.runId === undefined || entryRunId > next.runId)) {
        next.runId = entryRunId
        next.result = undefined
      }
      if (t.ambient === true) next.ambient = true
      next.updatedAt = now
      session.runtime.tasks.tasks.set(taskId, next)
    } else {
      session.runtime.tasks.tasks.set(taskId, {
        taskId,
        description: typeof t.description === 'string' ? t.description : '',
        taskType: typeof t.task_type === 'string' ? normalizeTaskType(t.task_type) : undefined,
        subagentType: subagentTypeOf(t.subagent_type),
        runId: entryRunId,
        ambient: t.ambient === true,
        isBackgrounded: true,
        status: 'running',
        updatedAt: now,
      })
    }
  }
  broadcastTasksSnapshot(session)
}

/** One entry of a Stop-hook `background_tasks` array (SDK
 *  `BackgroundTaskSummary`), narrowed to the fields we consume. `id` is the
 *  task id; `status` is free-text in the SDK type, so it is adopted only when
 *  it parses as a known TaskStatus. */
export interface StopHookTaskSummary {
  id: string
  status?: string
}

/** Reconcile `session.runtime.tasks.tasks` against the authoritative in-flight list the CLI
 *  hands to the Stop hook (`StopHookInput.background_tasks` — "In-flight
 *  background work (running/pending + backgrounded) registered in this
 *  session. Empty array when nothing is in flight").
 *
 *  This is the only LEVEL signal that carries per-task status, which makes it
 *  the one place we can settle records the edge stream stranded: the CLI does
 *  not reliably emit `task_notification` for Agent-launched background
 *  subagents (hence subagent-watcher.ts), so a lost bookend otherwise leaves a
 *  row spinning forever and the WorkingBubble stuck in "Waiting...". Stop
 *  fires at turn end, which is exactly when the UI flips active → waiting/idle.
 *
 *  Three deliberate restrictions, each guarding a way this could do harm:
 *
 *  - **Ambient/skipTranscript records are never swept.** The SDK documents
 *    those as housekeeping the CLI "does not surface as user work", so their
 *    membership in this list is not something we can rely on; sweeping them
 *    would kill live watcher rows at every turn end.
 *  - **`paused` records are never swept.** Paused is not in-flight but is not
 *    finished either, so absence proves nothing.
 *  - **Terminal records are never resurrected.** A listed task we already
 *    settled means our completion signal and this level snapshot disagree;
 *    the edge that settled it carried real completion data (endedAt, summary),
 *    this snapshot carries none, so we keep the settled record.
 *
 *  Swept records land on `stopped`, not `completed`: we know they left the
 *  in-flight set, not that they succeeded. `stopped` renders neutral in the
 *  TasksPanel (only failed/killed take the error styling).
 *
 *  ASSUMPTION worth knowing if this ever mis-fires: the sweep trusts the CLI's
 *  list to cover EVERY non-ambient task type that can still be running at turn
 *  end. Probe-verified for `local_bash` and `local_agent`; NOT verified for
 *  `monitor` / `local_workflow`. If such a task were both genuinely running and
 *  absent from the list, its row would read `stopped` while the work continues
 *  — cosmetic and non-destructive (no transcript state, no chip), but it would
 *  not self-heal, because applyTaskEvent's `task_progress` branch preserves an
 *  existing status. A later `task_updated` carrying a status DOES reopen it.
 *  That is the first place to look, and narrowing the sweep to
 *  `isBackgrounded === true` is the fix — at the cost of no longer settling
 *  foreground records whose completion frame was lost.
 *
 *  Returns true when anything changed (a snapshot was pushed). */
export function reconcileTasksFromStopHook(session: Session, summaries: StopHookTaskSummary[]): boolean {
  const live = new Set<string>()
  for (const s of summaries) {
    if (s && typeof s.id === 'string' && s.id !== '') live.add(s.id)
  }

  // Id-space guard: a non-empty list where NOTHING matches a known record is
  // more likely a shape/id-space mismatch (or a session whose whole task set
  // we never saw) than a genuine "everything you know about is done" — and
  // acting on it would sweep every live row. Bail instead. An empty list needs
  // no such check: "nothing is in flight" is id-space independent.
  if (live.size > 0) {
    let anyKnown = false
    for (const id of live) {
      if (session.runtime.tasks.tasks.has(id)) { anyKnown = true; break }
    }
    if (!anyKnown) return false
  }

  const now = Date.now()
  let changed = false

  for (const [taskId, rec] of session.runtime.tasks.tasks) {
    if (isTerminalTaskStatus(rec.status)) continue
    if (live.has(taskId)) {
      // Listed → still in flight. Adopt the CLI's status when it parses as a
      // known non-terminal one and differs from ours (e.g. pending → running).
      const reported = summaries.find((s) => s.id === taskId)?.status
      if (
        isTaskRecordStatus(reported) &&
        !isTerminalTaskStatus(reported) &&
        reported !== rec.status
      ) {
        session.runtime.tasks.tasks.set(taskId, { ...rec, status: reported, updatedAt: now })
        changed = true
      }
      continue
    }
    if (rec.ambient === true || rec.skipTranscript === true) continue
    if (rec.status === 'paused') continue
    session.runtime.tasks.tasks.set(taskId, {
      ...rec,
      status: 'stopped',
      endedAt: rec.endedAt ?? now,
      lastToolName: undefined,
      updatedAt: now,
    })
    changed = true
  }

  if (!changed) return false
  pruneTerminalTasks(session)
  broadcastTasksSnapshot(session)
  return true
}

/** Settle EVERY non-terminal task record once the CLI process is gone.
 *
 *  `reconcileTasksFromStopHook` cannot cover this case. It needs a Stop hook
 *  (a process that has exited never fires one), and it deliberately exempts
 *  ambient / skipTranscript / `paused` records on the premise that absence from
 *  the in-flight list proves nothing while the process is alive. Neither
 *  premise survives the exit: there is no in-flight set left and nothing can
 *  resume, so every exemption there just means "left running forever". A record
 *  left behind renders a spinner in the TasksPanel on a dead session with no
 *  path that ever clears it (observed: a background `sleep` shell record stayed
 *  `running` after its session's CLI was killed).
 *
 *  Lands them on `stopped` — the same status the subagent watcher's own
 *  process-exit fallback uses, meaning "ended, no completion evidence", never
 *  an assertion of failure. Callers must NOT run this on the clean-exit path:
 *  an idle-timeout exit is followed by auto-resume, and settling there would
 *  flap records to stopped while the work continues. A late real completion
 *  still overrides an over-eager `stopped`, since a task_notification frame
 *  writes its own status.
 *
 *  `skipTaskIds` leaves those records untouched: the subagent watcher's
 *  process-exit settle has already claimed them and folds their outcome
 *  (possibly `completed`, read from the transcript) asynchronously, so
 *  sweeping them here would flash them to `stopped` first.
 *
 *  Returns true when anything changed. */
export function settleTasksOnProcessExit(session: Session, skipTaskIds?: ReadonlySet<string>): boolean {
  const now = Date.now()
  let changed = false
  for (const [taskId, rec] of session.runtime.tasks.tasks) {
    if (isTerminalTaskStatus(rec.status)) continue
    if (skipTaskIds?.has(taskId)) continue
    session.runtime.tasks.tasks.set(taskId, {
      ...rec,
      status: 'stopped',
      endedAt: rec.endedAt ?? now,
      lastToolName: undefined,
      updatedAt: now,
    })
    changed = true
  }
  if (!changed) return false
  pruneTerminalTasks(session)
  broadcastTasksSnapshot(session)
  return true
}
