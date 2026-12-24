// SessionTaskWorkService: background-task sidecars, durable output spool reads
// and task control/read APIs extracted from SessionManager. Background watcher
// orchestration and task-state counting join this service in the next slice.
//
// The pure task-state folds live in session-task-events.ts; this service owns
// the durable mirrors and lifecycle-facing operations around them. It never
// imports SessionManager or the pump loop — the manager injects narrow host
// callbacks for session lookup, provider guards and persistence/broadcast.

import type { ProviderCapabilities, ProviderSessionHandle } from './providers/types.js'
import type { Session } from './session-types.js'
import type { TaskOutputStreamResult } from './session-types.js'
import { HttpError, type ControlWrapOpts } from './errors.js'
import { TaskResultStore } from './task-result-store.js'
import { TaskOutputStore } from './task-output-store.js'
import { planTaskRestartNotice } from './task-restart-notice.js'
import {
  pruneAndBroadcastTasks,
  settleTasksOnProcessExit,
} from './session-task-events.js'
import {
  pageTaskResult,
  taskResultVersionForRecord,
  type TaskRecordUi,
  type TaskResultPage,
  type TaskResultUnavailable,
} from '../shared/tasks.js'
import type { TaskOutputRead } from '../shared/task-output.js'
import { createLogger } from './log.js'

const log = createLogger('task-work')

export interface SessionTaskWorkHost {
  getSession(id: string): Session | undefined
  requireKnownSession(id: string): void
  requireLive(id: string): Session
  requireHandleMethod<T extends (...args: never[]) => unknown>(
    session: Session,
    method: keyof ProviderSessionHandle,
    action: string,
    capability?: keyof ProviderCapabilities,
    opts?: ControlWrapOpts,
  ): T
  capsOf(providerName: string): ProviderCapabilities
  touchMeta(session: Session): void
  persist(session: Session): void
}

export interface SessionTaskWorkDeps {
  stateDir: string | undefined
  host: SessionTaskWorkHost
}

export class SessionTaskWorkService {
  private readonly resultStore: TaskResultStore
  private readonly outputStore: TaskOutputStore

  constructor(private readonly deps: SessionTaskWorkDeps) {
    this.resultStore = new TaskResultStore(deps.stateDir)
    this.outputStore = new TaskOutputStore(deps.stateDir)
  }

  /** Shared durable output spool for the native provider's writers and the
   *  manager's read/delete paths. One instance per host so tombstones agree. */
  get taskOutputStore(): TaskOutputStore {
    return this.outputStore
  }

  private get host(): SessionTaskWorkHost {
    return this.deps.host
  }

  /** Clear sidecar tombstones when a new session reuses an id. */
  revive(id: string): void {
    this.resultStore.revive(id)
    this.outputStore.revive(id)
  }

  /** Fire-and-forget persist of `session.runtime.tasks.tasks` to its sidecar. A
   *  failed write only costs the panel its history across a restart. */
  persist(session: Session): void {
    void this.resultStore.save(session.meta.id, Array.from(session.runtime.tasks.tasks.values())).catch((err) => {
      log.warn(`[${session.meta.id}] task-result persist failed: ${err}`)
    })
  }

  /** Persist the CURRENT live session's task state (pump callback entry). */
  recordSnapshot(sessionId: string): void {
    const session = this.host.getSession(sessionId)
    if (session) this.persist(session)
  }

  /** Fill `session.runtime.tasks.tasks` from the durable sidecar after spawn.
   *  Fire-and-forget: a failed load leaves old tasks invisible (the pre-feature
   *  behaviour) but never blocks spawn. Only fills MISSING keys so a live task
   *  frame that already landed wins (spec review focus #3). Native execution
   *  cannot survive its host process, so hydrated active records are settled
   *  before the snapshot is persisted and broadcast — and, like the CLI's own
   *  restart notice, the task loss is handed to the model as startup context
   *  (see task-restart-notice.ts). */
  hydrate(id: string, session: Session): void {
    session.runtime.tasks.hydration = (async () => {
      let records: TaskRecordUi[] | null = null
      try {
        records = await this.resultStore.load(id)
      } catch (err) {
        log.warn(`[${id}] task-result hydrate failed: ${err}`)
        return
      }
      if (this.host.getSession(id) !== session) return
      if (!records || records.length === 0) return
      let reconciled = false
      if (!this.host.capsOf(session.meta.provider).tasksSurviveRestart) {
        const plan = planTaskRestartNotice(records, Date.now())
        records = plan.records
        reconciled = plan.changed
        // The CLI injects this as a `<system-reminder>` and wakes the session
        // once. Native cannot wake a turn by itself, so the reminder rides the
        // next user turn as startup context; providers whose own process
        // already reports the restart (claude) leave the handle member absent.
        if (plan.notice) {
          try { session.services.handle.queueStartupContext?.(plan.notice) }
          catch (err) { log.warn(`[${id}] queueing the task restart notice failed: ${err}`) }
        }
      }
      for (const rec of records) {
        if (!session.runtime.tasks.tasks.has(rec.taskId)) session.runtime.tasks.tasks.set(rec.taskId, rec)
      }
      if (reconciled) this.persist(session)
      pruneAndBroadcastTasks(session)
    })()
  }

  /** Copy the source session's task-result sidecar before a fork spawns. */
  async copyForFork(sourceId: string, forkId: string): Promise<void> {
    const inheritedTasks = (await this.resultStore.load(sourceId)) ?? []
    if (inheritedTasks.length > 0) {
      await this.resultStore.save(forkId, inheritedTasks)
    }
  }

  /** Remove both durable task stores. `strict` propagates the result-store
   *  failure to the permanent-delete rollback path. */
  async remove(id: string, opts: { strict?: boolean } = {}): Promise<void> {
    await Promise.all([
      this.resultStore.remove(id, opts.strict ? { strict: true } : undefined),
      this.outputStore.removeSession(id),
    ])
  }

  /** Settle stranded task records once the provider process is gone, then
   *  persist the settled snapshot. Returns whether anything changed. */
  settleOnProcessExit(session: Session): boolean {
    const changed = settleTasksOnProcessExit(session)
    if (changed) this.persist(session)
    return changed
  }

  /** Background in-flight foreground tasks (Bash commands + subagents) —
   *  the CLI's Ctrl+B semantics. Resolves false when the SDK reports there
   *  was nothing to background. */
  async backgroundTasks(id: string, toolUseId?: string): Promise<boolean> {
    const s = this.host.requireLive(id)
    log.info(`[session ${id}] background tasks requested — toolUseId=${toolUseId ?? '(all)'}`)
    const result = await this.host.requireHandleMethod<(toolUseId?: string) => Promise<boolean>>(
      s,
      'backgroundTasks',
      'background tasks',
      'supportsTaskControl',
    )(toolUseId)
    this.host.touchMeta(s)
    this.host.persist(s)
    return result
  }

  /** Live stdout/stderr tail of one background shell / monitor run. A refused
   *  subscribe carries its cause (dormant session, provider without a byte
   *  lane, or a run record the provider no longer holds — a restart); unknown
   *  session ids throw 404. */
  subscribeTaskOutput(id: string, taskId: string): TaskOutputStreamResult {
    const live = this.host.getSession(id)
    if (!live) {
      this.host.requireKnownSession(id)
      return { kind: 'unavailable', reason: 'session-dormant' }
    }
    const handle = live.services.handle
    if (typeof handle.subscribeTaskOutput !== 'function') {
      return { kind: 'unavailable', reason: 'unsupported' }
    }
    const sub = handle.subscribeTaskOutput(taskId)
    if (!sub) return { kind: 'unavailable', reason: 'task-not-live' }
    return { kind: 'subscribed', iterable: sub.iterable, unsubscribe: sub.unsubscribe }
  }

  /** Stop a running background task by id. The SDK emits a
   *  task_notification (status 'stopped') that folds the task state. */
  async stopTask(id: string, taskId: string): Promise<void> {
    const s = this.host.requireLive(id)
    log.info(`[session ${id}] stop task requested — taskId=${taskId}`)
    await this.host.requireHandleMethod<(taskId: string) => Promise<void>>(
      s,
      'stopTask',
      'task stop',
      'supportsTaskControl',
    )(taskId)
    this.host.touchMeta(s)
    this.host.persist(s)
  }

  /** Resolve one task record: live state is authoritative, a non-live
   *  session may read its durable sidecar, and this deliberately never
   *  resumes a provider process. Shared by the capped-result reader and the
   *  durable output reader so both obey the same identity rules. */
  private async resolveTaskRecord(id: string, taskId: string): Promise<TaskRecordUi | undefined> {
    for (;;) {
      const live = this.host.getSession(id)
      if (live) {
        const current = live.runtime.tasks.tasks.get(taskId)
        if (current) {
          // Hydration only fills missing keys; an already-live canonical record
          // is independent of the sidecar read and must not wait behind it.
          return current
        }
        await live.runtime.tasks.hydration
        // Hydration may outlive sleep/unload or a respawn. Only the session
        // still registered after the await owns the authoritative task map.
        if (this.host.getSession(id) === live) return live.runtime.tasks.tasks.get(taskId)
        continue
      }
      const records = await this.resultStore.load(id)
      // A resume may have landed while the sidecar read was in flight.
      if (this.host.getSession(id)) continue
      return records?.find((candidate) => candidate.taskId === taskId)
    }
  }

  /** Read a bounded page of one run's durable output spool (Phase 2). Same
   *  lifecycle guards as {@link readTaskResult}: unknown session/task 404, a
   *  named run that does not match 409, dormant sessions answer from disk and
   *  are never resumed. `available: false` means the run never spooled
   *  anything (or was evicted) — a foreground command, a silent run. */
  async readTaskOutput(
    id: string,
    taskId: string,
    opts: { runId?: string; before?: number; bytes?: number } = {},
  ): Promise<TaskOutputRead> {
    this.host.requireKnownSession(id)
    const record = await this.resolveTaskRecord(id, taskId)
    if (!record) throw new HttpError(404, `task ${taskId} not found`)
    if (opts.runId !== undefined && record.runId !== opts.runId) {
      throw new HttpError(409, `task ${taskId} run does not match`)
    }
    // First spool touch of a session is where orphans get swept: the id set
    // here is authoritative (live task map, or the sidecar when dormant).
    await this.outputStore.reconcile(id, await this.knownTaskOutputIds(id, record))
    return this.outputStore.read(id, taskId, { before: opts.before, bytes: opts.bytes })
  }

  private async knownTaskOutputIds(id: string, record: TaskRecordUi): Promise<ReadonlySet<string>> {
    const live = this.host.getSession(id)
    if (live) return new Set([...live.runtime.tasks.tasks.keys(), record.taskId])
    const records = await this.resultStore.load(id)
    return new Set([...(records ?? []).map((candidate) => candidate.taskId), record.taskId])
  }

  /** Read a bounded task-result page. Live task state is authoritative;
   *  only a non-live session may read its durable sidecar, and this method
   *  deliberately never resumes a provider process. */
  async readTaskResult(
    id: string,
    taskId: string,
    opts: { runId?: string; resultVersion?: number; offset: number; limit: number },
  ): Promise<TaskResultPage | TaskResultUnavailable> {
    this.host.requireKnownSession(id)
    const record = await this.resolveTaskRecord(id, taskId)
    if (!record) throw new HttpError(404, `task ${taskId} not found`)
    if (opts.runId !== undefined && record.runId !== opts.runId) {
      throw new HttpError(409, `task ${taskId} run does not match`)
    }
    const identity = {
      taskId: record.taskId,
      ...(record.runId !== undefined ? { runId: record.runId } : {}),
      updatedAt: record.updatedAt,
      ...(record.result !== undefined ? { resultVersion: taskResultVersionForRecord(record)! } : {}),
    }
    if (opts.resultVersion !== undefined && identity.resultVersion !== opts.resultVersion) {
      throw new HttpError(409, `task ${taskId} result generation does not match`)
    }
    if (record.result === undefined) return { available: false, ...identity }
    try {
      return { available: true, ...identity, ...pageTaskResult(record.result, opts.offset, opts.limit) }
    } catch (err) {
      if (err instanceof RangeError) throw new HttpError(400, err.message)
      throw err
    }
  }
}
