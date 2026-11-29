// server/providers/native/task-manager.ts
import { MAX_TERMINAL_TASKS } from '../../../shared/tasks.js'
import {
  TASK_OUTPUT_FRAME_BYTES,
  TASK_OUTPUT_MODEL_PAGE_BYTES,
  TASK_OUTPUT_SNAPSHOT_BYTES,
  renderTaskOutputChunks,
  trimTaskOutputChunks,
  type TaskOutputChannel,
  type TaskOutputDelta,
  type TaskOutputFacts,
  type TaskOutputSlice,
  type TaskOutputUnavailable,
} from '../../../shared/task-output.js'
import { createPushable, type Pushable } from '../../pushable.js'
import { TaskOutputRing } from './task-output-ring.js'
import { TaskOutputRecorder } from './task-output-recorder.js'
import { HEAD_CHARS, TAIL_CHARS, TRUNCATION_MARK } from './tools/process-output.js'
import type { TaskOutputRunWriter } from '../../task-output-store.js'
import type { OperationalFrame } from './vocabulary/live-frame.js'
import type { ToolOutcome } from './tools/types.js'

/** Where one session's durable output spools live (see
 *  `server/task-output-store.ts`), scoped by the session that owns this
 *  manager. Absent when the state dir is (standalone builds, unit fixtures):
 *  no recorder is created and the feature degrades to Phase 1 exactly. */
export interface TaskOutputSpoolPort {
  /** A run's writer, or null when the spool is disabled / the id is unsafe. */
  openWriter(taskId: string): TaskOutputRunWriter | null
  /** Drop a run's directory once its record is evicted. */
  removeRun(taskId: string): void
  /** Model-facing page at or after an explicit cursor (Phase 3). Optional so
   *  every Phase-1/2 fixture keeps working without a spool. */
  readFrom?(taskId: string, opts: { from?: number; bytes?: number }): Promise<TaskOutputSlice | TaskOutputUnavailable>
  /** `total` / `earliest` / terminal facts without chunk text — what the
   *  default reply reads to point at the rest of a truncated result. */
  facts?(taskId: string): Promise<TaskOutputFacts | null>
}

export interface NativeTaskMetadata {
  toolUseId: string
  taskType: 'shell' | 'subagent' | 'monitor'
  description: string
  subagentType?: string
  /** The tool's own detach acknowledgement (see `backgroundable`); omitted for
   *  Bash / Agent, which get `genericLaunchAcknowledgement` below. */
  launchAcknowledgement?: string
  /** App-initiated runs (the auto-memory dream) set this: their settle still
   *  emits the operational task/notification frame (the TasksPanel roster +
   *  result), but does NOT inject a model-facing <task-notification> turn. The
   *  model never dispatched the task, so waking it with a completion it did not
   *  ask for is an unsolicited turn — the dream is silent fire-and-forget
   *  consolidation. Model-dispatched background tasks (Bash / Agent) leave this
   *  unset and keep the CLI-parity completion wake. */
  silentCompletion?: boolean
}

/** The neutral live-frame task discriminant for each metadata task type. The
 *  host adapter projects these to the SDK `task_started` shape; the friendly
 *  client labels (shell / subagent / monitor) come from shared/tasks.ts. */
const TASK_TYPE_FRAME = {
  shell: 'local_bash',
  subagent: 'local_agent',
  monitor: 'local_monitor',
} as const

/** The model-facing completion facts of a backgrounded task settle — the
 *  neutral input to the `<task-notification>` user injection (the CLI's
 *  background-completion wake). `description` is the task's own description
 *  (the XML `<summary>`); `events` carries monitor event lines (Monitor
 *  tasks) — a plain completion carries only `result`. */
export interface TaskNotificationFacts {
  /** Omitted by a Monitor EVENT batch: the batch is a live watch reporting
   *  stdout, not a task status change, and a `<task-id>` there would let a
   *  status-shaped consumer (the client MonitorBar) settle a running task. */
  taskId?: string
  toolUseId?: string
  description: string
  /** Omitted with `taskId` on an event batch, for the same reason. */
  status?: 'completed' | 'failed' | 'stopped'
  result?: string
  events?: string[]
}

function escapeXmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Build the harness `<task-notification>` injection body. The grammar is the
 *  inverse of shared/user-frames.ts's parser (the host classifies the
 *  injection BY CONTENT): task-id / tool-use-id / status / summary / result,
 *  then one `<event>` line per monitor event. Text fields are entity-escaped
 *  so a result carrying markup survives the round trip. */
export function taskNotificationXml(facts: TaskNotificationFacts): string {
  const parts = [
    ...(facts.taskId !== undefined ? [`<task-id>${escapeXmlText(facts.taskId)}</task-id>`] : []),
    ...(facts.toolUseId !== undefined ? [`<tool-use-id>${escapeXmlText(facts.toolUseId)}</tool-use-id>`] : []),
    ...(facts.status !== undefined ? [`<status>${facts.status}</status>`] : []),
    `<summary>${escapeXmlText(facts.description)}</summary>`,
    ...(facts.result !== undefined ? [`<result>${escapeXmlText(facts.result)}</result>`] : []),
    ...(facts.events ?? []).map((event) => `<event>${escapeXmlText(event)}</event>`),
  ]
  return `<task-notification>${parts.join('')}</task-notification>`
}

/** The generic detach acknowledgement for Bash / Agent / Task. A Monitor
 *  supplies the CLI's own wording through `launchAcknowledgement`.
 *
 *  The leading sentence is a CLIENT parse contract, not prose:
 *  `MonitorBar.parseMonitorTaskId` reads the task id out of a `task <id>`
 *  pattern, so it stays first and keeps that shape.
 *
 *  The rest carries the CLI's background contract, which the old bare
 *  TaskOutput pointer omitted. CLI parity: Bash's ack says "You will be
 *  notified when it completes", Monitor's says "Keep working — do not poll or
 *  sleep", and the cross-session ack adds "Events may arrive while you are
 *  waiting for the user — an event is not their reply." "Use TaskOutput to
 *  retrieve its final output" alone reads as "go fetch the result", and the
 *  model complies by building its own `sleep` / blocking-`TaskOutput` wait
 *  loop; saying the notification comes on its own is what stops that. */
export function genericLaunchAcknowledgement(taskId: string): string {
  return `Task ${taskId} is running in the background.\n`
    + 'You will be notified with its result when it completes — keep working meanwhile; '
    + 'do not poll, sleep, or end your turn waiting for it. '
    + `Use TaskOutput with task_id="${taskId}" only if you need its output before that notification arrives. `
    + 'The notification may arrive while you are waiting for the user — it is not their reply.'
}

type TerminalStatus = 'completed' | 'failed' | 'stopped'

/** One live-output observer. `cursor` is the run-level byte offset the
 *  observer has already been sent; each flush reads from it, so two viewers
 *  on the same run never share or interfere with each other's position. */
interface TaskOutputSub {
  cursor: number
  queue: Pushable<TaskOutputDelta>
}

interface TaskRecord {
  metadata: NativeTaskMetadata
  parentTaskId?: string
  controller: AbortController
  startedAt: number
  state: 'foreground' | 'background' | 'terminal'
  stopRequested: boolean
  outcome?: ToolOutcome
  status?: TerminalStatus
  outputWaiters: Set<(outcome: ToolOutcome) => void>
  /** Bounded stdout/stderr tail of this run. Allocated on the first byte and
   *  freed with the record, so a panel opened after the command finished still
   *  sees what it printed. */
  output?: TaskOutputRing
  /** Durable spool of the same bytes (shell / monitor only). Buffered in RAM
   *  until `detach`, then written to segment files; finalized at settle. */
  recorder?: TaskOutputRecorder
  /** Process exit code, when one exists (see `ToolOutcome.exitCode`). */
  exitCode?: number
  outputSubs: Set<TaskOutputSub>
  /** Coalescing timer for the pending tail since the last flush. Armed only
   *  while at least one observer exists. */
  outputTimer: ReturnType<typeof setTimeout> | null
  removeParentListener(): void
  resolveLoop(outcome: ToolOutcome): void
  settled: Promise<void>
}

/** Observers of a run's tail are coalesced: a shell may emit thousands of
 *  chunks per second, and a tail view only needs the newest span. */
const OUTPUT_FLUSH_MS = 100

function errorOutcome(error: unknown): ToolOutcome {
  return { text: error instanceof Error ? error.message : String(error), isError: true }
}

function unknownTaskOutcome(taskId: string): ToolOutcome {
  return { text: `Unknown or expired task ${taskId}`, isError: true }
}

/** The reply a poll gets, whether it asked not to block or its block timed out.
 *  This is the single most read sentence in the polling loop — the model calls
 *  TaskOutput, gets "still running", and retries — so it closes the loop here
 *  rather than merely reporting state. CLI parity: the auto-backgrounded MCP
 *  tool result says "you'll receive a notification with the result when it
 *  completes. You can keep working in the meantime." */
function runningTaskOutcome(taskId: string): ToolOutcome {
  return {
    text: `Task ${taskId} is still running. Its result arrives on its own in a <task-notification> — `
      + 'do not poll it again; keep working or answer the user, and the notification will wake you.',
    isError: false,
  }
}

const DEFAULT_OUTPUT_TIMEOUT = 30_000
const MAX_OUTPUT_TIMEOUT = 600_000

export class NativeTaskManager {
  private readonly records = new Map<string, TaskRecord>()

  // Emits NEUTRAL live-only operational task frames (R6): task/started on a
  // foreground-subagent launch (isBackgrounded:false) and on detach of either
  // type (isBackgrounded:true); task/notification when a backgrounded task
  // settles (either type) or a foreground subagent settles. Foreground shells
  // emit nothing — claude parity. The host adapter owns the SDK projection
  // (task_started / task_notification); the core never constructs SDK shapes.
  // These frames are live-only — never persisted.
  //
  // `inject` is the MODEL-facing half of a backgrounded settle: the session
  // wires it to its idle-injection queue, which delivers the facts as a
  // <task-notification> user turn (CLI parity — the operational frame alone
  // only feeds the TasksPanel). A foreground settle never injects: the parent
  // already holds the result via its tool_result. An app-initiated
  // silent-completion run (metadata.silentCompletion, the dream) also skips the
  // inject: the model never dispatched it, so its settle is TasksPanel-only.
  constructor(
    private readonly emit: (frame: OperationalFrame) => void,
    private readonly inject?: (notification: TaskNotificationFacts) => void,
    /** Durable spool of a shell/monitor run's decoded output (§C of the Phase 2
     *  spec). Optional so every standalone fixture keeps Phase 1 behaviour. */
    private readonly spool?: TaskOutputSpoolPort,
  ) {}

  runForeground(
    metadata: NativeTaskMetadata,
    execute: (signal: AbortSignal) => Promise<ToolOutcome>,
    parentSignal: AbortSignal,
    parentTaskId?: string,
  ): Promise<ToolOutcome> {
    const controller = new AbortController()
    const onParentAbort = () => controller.abort()
    if (parentSignal.aborted) onParentAbort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })

    let resolveLoop!: (outcome: ToolOutcome) => void
    const loop = new Promise<ToolOutcome>((resolve) => { resolveLoop = resolve })
    const record: TaskRecord = {
      metadata,
      parentTaskId,
      controller,
      startedAt: Date.now(),
      state: 'foreground',
      stopRequested: false,
      ...(metadata.taskType !== 'subagent' && this.spool
        ? { recorder: new TaskOutputRecorder(() => this.spool!.openWriter(metadata.toolUseId)) }
        : {}),
      outputWaiters: new Set(),
      outputSubs: new Set(),
      outputTimer: null,
      removeParentListener: () => parentSignal.removeEventListener('abort', onParentAbort),
      resolveLoop,
      settled: Promise.resolve(),
    }
    this.records.set(metadata.toolUseId, record)

    // Claude parity: a foreground subagent announces its launch immediately
    // (isBackgrounded:false); a foreground shell stays silent.
    if (metadata.taskType === 'subagent') {
      this.emit({
        type: 'task/started',
        taskId: metadata.toolUseId,
        toolUseId: metadata.toolUseId,
        taskType: 'local_agent',
        description: metadata.description,
        ...(metadata.subagentType !== undefined ? { subagentType: metadata.subagentType } : {}),
        isBackgrounded: false,
        time: record.startedAt,
      })
    }

    let execution: Promise<ToolOutcome>
    try {
      execution = Promise.resolve(execute(controller.signal))
    } catch (error) {
      execution = Promise.resolve(errorOutcome(error))
    }
    const observed = execution.then(
      (outcome) => outcome,
      (error: unknown) => errorOutcome(error),
    )
    record.settled = observed.then(async (outcome) => {
      record.removeParentListener()
      record.outcome = outcome
      if (outcome.exitCode !== undefined) record.exitCode = outcome.exitCode
      record.status = record.stopRequested ? 'stopped' : outcome.isError ? 'failed' : 'completed'
      const wasForeground = record.state === 'foreground'
      record.state = 'terminal'
      // End the live tail BEFORE the notification: an observer of a finished
      // run should see its last bytes and `closed` ahead of the settle event.
      this.closeOutput(record)
      // Seal the spool before the row turns terminal, so a read that follows
      // the notification sees the run's whole output and its terminal facts.
      // A run that never detached discards its pre-detach buffer here. A
      // blocking read is answered after this for the same reason: it is
      // entitled to the whole run, not a page missing the final flush.
      await record.recorder?.finalize({ exitCode: record.exitCode })
      this.resolveOutputWaiters(record, await this.terminalOutcome(record))
      if (wasForeground) {
        record.resolveLoop(outcome)
        // A foreground subagent reports its settle too (claude parity); a
        // foreground shell resolves the loop only. A subagent backgrounded
        // mid-flight has wasForeground === false and takes the branch below,
        // so it notifies exactly once.
        if (metadata.taskType === 'subagent') {
          this.emit({
            type: 'task/notification',
            taskId: record.metadata.toolUseId,
            toolUseId: record.metadata.toolUseId,
            description: record.metadata.description,
            status: record.status,
            result: outcome.text,
            time: Date.now(),
          })
        }
      } else {
        this.emit({
          type: 'task/notification',
          taskId: record.metadata.toolUseId,
          toolUseId: record.metadata.toolUseId,
          description: record.metadata.description,
          status: record.status,
          result: outcome.text,
          ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
          time: Date.now(),
        })
        // The operational frame above always feeds the TasksPanel. The model-
        // facing wake is only for tasks the model dispatched; an app-initiated
        // silent-completion run (the dream) settles without waking the model.
        if (!record.metadata.silentCompletion) {
          this.inject?.({
            taskId: record.metadata.toolUseId,
            toolUseId: record.metadata.toolUseId,
            description: record.metadata.description,
            status: record.status,
            result: outcome.text,
          })
        }
      }
      this.pruneTerminalRecords()
    })
    return loop
  }

  background(toolUseId?: string): boolean {
    if (toolUseId !== undefined) return this.detach(this.records.get(toolUseId))
    let detached = false
    for (const record of this.records.values()) {
      if (record.state === 'foreground') detached = this.detach(record) || detached
    }
    return detached
  }

  /** `offset` switches the read to a model-facing page of the run's durable
   *  spool (Phase 3). Everything else — the unknown/terminal/running answers,
   *  `block` and its timeout, abort — behaves as it did before: the cursor
   *  decides WHAT is returned, never WHEN. */
  async output(
    taskId: string,
    options: { block?: boolean; timeout?: number; offset?: number; limit?: number },
    signal: AbortSignal,
  ): Promise<ToolOutcome> {
    const record = this.records.get(taskId)
    if (!record) return unknownTaskOutcome(taskId)
    if (record.state === 'terminal') {
      // `state` flips before the spool is sealed: a read that lands in that
      // window waits out the last flush instead of answering a half-run.
      await record.settled
      return options.offset !== undefined
        ? this.outputPage(record, options.offset, options.limit)
        : this.terminalOutcome(record)
    }
    if (options.block !== true) {
      // A page may be read while the run streams: the `at` axis is stable and
      // the footer says whether more is coming, so this is not a poll for the
      // RESULT (which still arrives as a notification), only a look at bytes.
      return options.offset !== undefined
        ? this.outputPage(record, options.offset, options.limit)
        : runningTaskOutcome(taskId)
    }
    if (signal.aborted) return { text: 'TaskOutput aborted', isError: true }

    return new Promise((resolve) => {
      let finished = false
      const finish = (outcome: ToolOutcome) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        record.outputWaiters.delete(onWait)
        resolve(outcome)
      }
      const onAbort = () => finish({ text: 'TaskOutput aborted', isError: true })
      // The waiter is handed the terminal RESULT; a caller that asked for a
      // page re-derives it, because a page is bytes, not the capped summary.
      const onWait = (outcome: ToolOutcome) => {
        if (options.offset === undefined) {
          finish(outcome)
          return
        }
        void this.outputPage(record, options.offset, options.limit).then(
          finish,
          (error: unknown) => finish(errorOutcome(error)),
        )
      }
      record.outputWaiters.add(onWait)
      signal.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(
        () => finish(runningTaskOutcome(taskId)),
        Math.min(options.timeout ?? DEFAULT_OUTPUT_TIMEOUT, MAX_OUTPUT_TIMEOUT),
      )
    })
  }

  async stop(taskId: string): Promise<void> {
    const record = this.records.get(taskId)
    if (!record) throw new Error(`Unknown task ${taskId}`)
    if (record.state !== 'background') throw new Error(`Task ${taskId} is not backgrounded`)
    record.stopRequested = true
    record.controller.abort()
    await record.settled
  }

  async destroy(): Promise<void> {
    const active = [...this.records.values()].filter((record) => record.state !== 'terminal')
    for (const record of active) {
      record.stopRequested = true
      record.controller.abort()
    }
    await Promise.all(active.map((record) => record.settled))
  }

  private async terminalOutcome(record: TaskRecord): Promise<ToolOutcome> {
    const base: ToolOutcome = {
      text: `Task ${record.metadata.toolUseId} ${record.status!}.\n${record.outcome!.text}`,
      isError: record.status === 'failed',
    }
    const locator = await this.fullOutputLocator(record)
    return locator === null ? base : { ...base, text: `${base.text}\n${locator}` }
  }

  /** One line naming the rest of a truncated result — only for a shell/monitor
   *  run whose capped text carries the truncation marker AND whose spool holds
   *  bytes: that is the one case where the marker is a dead end rather than the
   *  whole story. A run that never truncated gains nothing and stays byte-
   *  identical to Phase 2. */
  private async fullOutputLocator(record: TaskRecord): Promise<string | null> {
    if (record.metadata.taskType === 'subagent') return null
    if (!record.outcome?.text.includes(TRUNCATION_MARK)) return null
    // Only a result AT the cap can have been trimmed. A command that prints the
    // marker itself (`grep '...[truncated]...'` over a log) would otherwise get
    // a locator pointing at bytes the model already has.
    if (record.outcome.text.length <= HEAD_CHARS + TAIL_CHARS) return null
    const readFacts = this.spool?.facts
    if (!readFacts) return null
    let facts: TaskOutputFacts | null
    try {
      facts = await readFacts.call(this.spool, record.metadata.toolUseId)
    } catch {
      facts = null
    }
    if (!facts || facts.total <= 0) return null
    return `Full output is ${facts.total} bytes: call TaskOutput with `
      + `task_id="${record.metadata.toolUseId}" offset=0 to read it `
      + `(${TASK_OUTPUT_MODEL_PAGE_BYTES / 1024} KiB per page).`
  }

  /** One forward page of a run's spool as tool text. Bounded by the store's
   *  page budget, not by `capToolText`: a 8–32 KiB page is already bounded, and
   *  re-capping it would cut the very region the caller asked for. */
  private async outputPage(record: TaskRecord, offset: number, limit?: number): Promise<ToolOutcome> {
    const taskId = record.metadata.toolUseId
    const readFrom = this.spool?.readFrom
    if (!readFrom) {
      return { text: `Task ${taskId} has no readable output spool.`, isError: false }
    }
    let slice: TaskOutputSlice | TaskOutputUnavailable
    try {
      slice = await readFrom.call(this.spool, taskId, {
        from: offset,
        ...(limit !== undefined ? { bytes: limit } : {}),
      })
    } catch (error) {
      return errorOutcome(error)
    }
    if (!slice.available) {
      return {
        text: `Output for task ${taskId} is no longer retained (it was never backgrounded, `
          + 'or the run\'s spool was evicted). The capped result is in its completion notification.',
        isError: false,
      }
    }
    if (slice.cursorAhead) {
      return {
        text: `Task ${taskId} has ${slice.total} bytes of output; offset ${slice.from} is past `
          + 'the end. Start again with offset=0.',
        isError: false,
      }
    }

    const parts: string[] = [
      slice.complete
        ? `Task ${taskId} completed${slice.exitCode !== undefined ? `, exit ${slice.exitCode}` : ''}.`
        : `Task ${taskId} is still running.`,
    ]
    if (slice.pruned) parts.push(`The first ${slice.earliest} bytes were dropped to keep the run bounded.`)
    if (slice.error) parts.push(`Recording stopped: ${slice.error}.`)
    const body = renderTaskOutputChunks(slice.chunks)
    if (body !== '') parts.push(body)
    else if (slice.complete) parts.push(`No output from byte ${slice.from}.`)
    const range = `bytes ${slice.from}–${slice.nextAt} of ${slice.total}`
    parts.push(
      slice.nextAt < slice.total
        ? `[${range}; continue with offset=${slice.nextAt}]`
        : `[${range}; ${slice.complete ? 'end of output' : 'end so far'}]`,
    )
    return { text: parts.join('\n'), isError: false }
  }

  private resolveOutputWaiters(record: TaskRecord, outcome: ToolOutcome): void {
    for (const waiter of [...record.outputWaiters]) waiter(outcome)
  }

  /** Producer tap: the loop hands every stdout/stderr byte of a backgroundable
   *  call here. An unknown or settled record swallows the chunk — a pipe event
   *  landing after settle must never resurrect a freed tail. */
  pushOutput(taskId: string, channel: TaskOutputChannel, chunk: Uint8Array): void {
    if (chunk.length === 0) return
    const record = this.records.get(taskId)
    if (!record || record.state === 'terminal') return
    if (!record.output) record.output = new TaskOutputRing()
    record.output.push(channel, chunk)
    record.recorder?.push(channel, chunk)
    if (record.outputSubs.size > 0) this.armOutputFlush(record)
  }

  /** Live tail of one run: the retained tail as a `reset` snapshot, then
   *  coalesced increments. `null` for an unknown id; a subagent run has no
   *  byte lane (its progress rides the transcript channel). A settled run
   *  still answers — snapshot, then `closed`, then end — so opening the panel
   *  after the command finished behaves like opening it mid-run. */
  subscribeOutput(taskId: string): { iterable: AsyncIterable<TaskOutputDelta>; unsubscribe: () => void } | null {
    const record = this.records.get(taskId)
    if (!record || record.metadata.taskType === 'subagent') return null
    const queue = createPushable<TaskOutputDelta>(`task-output:${taskId}`, 8)
    const snap = record.output?.readFrom()
    const trimmed = trimTaskOutputChunks(snap?.chunks ?? [], TASK_OUTPUT_SNAPSHOT_BYTES)
    queue.push({
      reset: true,
      earliest: snap?.earliest ?? 0,
      total: snap?.total ?? 0,
      lossy: (snap?.lossy ?? false) || trimmed.trimmed,
      chunks: trimmed.chunks,
    })
    const total = snap?.total ?? 0
    if (record.state === 'terminal') {
      queue.push({ reset: false, earliest: snap?.earliest ?? 0, total, closed: true, chunks: [] })
      queue.end()
      return { iterable: queue.iterable, unsubscribe: () => {} }
    }
    const sub: TaskOutputSub = { cursor: total, queue }
    record.outputSubs.add(sub)
    return {
      iterable: queue.iterable,
      unsubscribe: () => {
        record.outputSubs.delete(sub)
        queue.end()
      },
    }
  }

  private armOutputFlush(record: TaskRecord): void {
    if (record.outputTimer !== null) return
    const timer = setTimeout(() => {
      record.outputTimer = null
      this.flushOutput(record)
    }, OUTPUT_FLUSH_MS)
    // A pending flush must never be the reason a process stays alive.
    ;(timer as { unref?: () => void }).unref?.()
    record.outputTimer = timer
  }

  private flushOutput(record: TaskRecord): void {
    const ring = record.output
    if (!ring) return
    for (const sub of record.outputSubs) {
      const snap = ring.readFrom(sub.cursor)
      if (snap.cursorAhead) {
        // Should not happen (the axis never re-bases); re-anchor rather than
        // wait forever on a future offset.
        sub.cursor = snap.total
        continue
      }
      if (snap.chunks.length === 0 && !snap.lossy) continue
      const trimmed = trimTaskOutputChunks(snap.chunks, TASK_OUTPUT_FRAME_BYTES)
      const lossy = snap.lossy || trimmed.trimmed
      sub.queue.push({
        reset: false,
        earliest: snap.earliest,
        total: snap.total,
        ...(lossy ? { lossy: true } : {}),
        chunks: trimmed.chunks,
      })
      sub.cursor = snap.total
    }
  }

  /** Settle the tail: flush the trailing decoder bytes, close the ring (later
   *  pipe events are ignored), then hand every observer one `closed` frame and
   *  end its stream. The text stays on screen client-side. */
  private closeOutput(record: TaskRecord): void {
    if (record.outputTimer !== null) {
      clearTimeout(record.outputTimer)
      record.outputTimer = null
    }
    record.output?.close()
    this.flushOutput(record)
    const earliest = record.output?.earliest ?? 0
    const total = record.output?.total ?? 0
    for (const sub of record.outputSubs) {
      sub.queue.push({ reset: false, earliest, total, closed: true, chunks: [] })
      sub.queue.end()
    }
    record.outputSubs.clear()
  }

  private detach(record: TaskRecord | undefined): boolean {
    if (!record || record.state !== 'foreground') return false
    record.state = 'background'
    record.removeParentListener()
    // Detach is the one point the spool becomes durable: the pre-detach tail
    // is written out (no decode boundary — the decoders never restart) and
    // every later chunk streams to disk.
    record.recorder?.startDurable()
    this.emit({
      type: 'task/started',
      taskId: record.metadata.toolUseId,
      toolUseId: record.metadata.toolUseId,
      taskType: TASK_TYPE_FRAME[record.metadata.taskType],
      description: record.metadata.description,
      ...(record.metadata.subagentType !== undefined ? { subagentType: record.metadata.subagentType } : {}),
      isBackgrounded: true,
      time: record.startedAt,
    })
    // A Monitor is the one background task whose launch the CLIENT also
    // surfaces in its own bar (MonitorBar parses the task id out of the CLI's
    // "Monitor started (task <id>, …)" sentence), so the tool supplies that
    // wording through `launchAcknowledgement`. Bash / Agent get the generic
    // acknowledgement — which carries the same "the notification comes to you"
    // contract the CLI's background acks do.
    record.resolveLoop({
      text: record.metadata.launchAcknowledgement ?? genericLaunchAcknowledgement(record.metadata.toolUseId),
      isError: false,
    })
    return true
  }

  private pruneTerminalRecords(): void {
    let terminals = 0
    for (const record of this.records.values()) {
      if (record.state === 'terminal') terminals++
    }
    if (terminals <= MAX_TERMINAL_TASKS) return
    for (const [taskId, record] of this.records) {
      if (terminals <= MAX_TERMINAL_TASKS) break
      if (record.state === 'terminal') {
        this.resolveOutputWaiters(record, unknownTaskOutcome(taskId))
        this.records.delete(taskId)
        // The record was the spool's only index entry; leaving the directory
        // behind would be an orphan nothing can ever name again.
        this.spool?.removeRun(taskId)
        terminals--
      }
    }
  }
}
