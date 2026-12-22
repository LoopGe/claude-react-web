// Pure lifecycle state machine for persistent automations.
//
// Adapted from opencode's packages/core/src/automation/lifecycle.ts: statuses
// (active / paused / done), run claims with a lease for crash recovery,
// settle-by-runCount CAS, missed-slot catch-up, expiry, pause/resume, edits
// and failure backoff. Everything here is pure and deterministic; the store /
// scheduler owns persistence and locking.

import {
  AUTOMATION_HISTORY_MAX,
  AUTOMATION_HISTORY_OUTPUT_MAX_BYTES,
  AUTOMATION_HISTORY_PREVIEW_MAX_CHARS,
  automationTriggerEqual,
  boundAutomationOutput,
  type AutomationAction,
  type AutomationExecutionStatus,
  type AutomationOutcome,
  type AutomationReasonCode,
  type AutomationRecord,
  type AutomationRunRecord,
  type AutomationTrigger,
} from '../shared/automation.js'
import { nextSlotAfter } from '../shared/automation-schedule.js'

export const LATE_AFTER_MS = 60_000
export const FAILED_RETRY_MS = 5 * 60_000
export const DISABLED_RETRY_MS = 60 * 60_000
export const CLAIM_LEASE_MS = 2 * 60_000

/** One claimed execution. `run` is the 1-based run identity (runCount + 1 at
 *  claim time); retrying a crashed/failed claim reuses the same number and
 *  therefore the same send idempotency key. */
export interface AutomationRun {
  run: number
  scheduled: boolean
  due?: number
  trigger: AutomationTrigger
  startedAt: number
}

function claimFree(rec: AutomationRecord, now: number): boolean {
  return rec.claim === undefined || rec.claim.expiresAt <= now
}

function isTerminalExecution(status: AutomationExecutionStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'interrupted' || status === 'unknown'
}

function boundHistoryOutput(text: string): string {
  return boundAutomationOutput(text, AUTOMATION_HISTORY_OUTPUT_MAX_BYTES)
}

function promptPreview(rec: AutomationRecord): string {
  const normalized = rec.action.prompt.replace(/\s+/g, ' ').trim()
  if (normalized.length <= AUTOMATION_HISTORY_PREVIEW_MAX_CHARS) return normalized
  return `${normalized.slice(0, AUTOMATION_HISTORY_PREVIEW_MAX_CHARS - 1)}…`
}

function trimHistory(history: AutomationRunRecord[]): AutomationRunRecord[] {
  return history.length > AUTOMATION_HISTORY_MAX
    ? history.slice(-AUTOMATION_HISTORY_MAX)
    : history
}

function claimSessionId(rec: AutomationRecord, run: number): string | undefined {
  if (rec.action.target.kind === 'session') return rec.action.target.sessionId
  if (rec.lastSessionId !== undefined && rec.lastSessionRun === run) return rec.lastSessionId
  return undefined
}

function lastHistoryIndex(history: readonly AutomationRunRecord[], predicate: (entry: AutomationRunRecord) => boolean): number {
  for (let i = history.length - 1; i >= 0; i--) {
    if (predicate(history[i])) return i
  }
  return -1
}

function baseHistoryEntry(rec: AutomationRecord, run: AutomationRun, attemptCount = 1): AutomationRunRecord {
  const sessionId = claimSessionId(rec, run.run)
  return {
    run: run.run,
    trigger: run.scheduled ? 'scheduled' : 'manual',
    startedAt: run.startedAt,
    attemptCount,
    execution: 'not-started',
    messagePreview: promptPreview(rec),
    ...(sessionId !== undefined ? { sessionId } : {}),
    denials: [],
    denialCount: 0,
  }
}

function recordClaimHistory(rec: AutomationRecord, run: AutomationRun, now: number): AutomationRunRecord[] {
  const history = [...(rec.history ?? [])]
  // A retry after a deferred/precondition failure or a crashed/expired claim
  // reuses the same run and updates its open entry instead of appending a
  // duplicate (an abandoned claim entry still has outcome undefined).
  let retryIdx = lastHistoryIndex(
    history,
    (entry) =>
      entry.run === run.run &&
      entry.outcome === undefined &&
      (entry.execution === 'not-started' || entry.execution === 'unknown'),
  )
  if (retryIdx < 0) {
    retryIdx = lastHistoryIndex(
      history,
      (entry) =>
        entry.run === run.run &&
        entry.outcome === 'failed' &&
        entry.execution === 'not-started',
    )
  }
  if (retryIdx >= 0) {
    const prev = history[retryIdx]
    history[retryIdx] = {
      run: prev.run,
      trigger: run.scheduled ? 'scheduled' : 'manual',
      startedAt: now,
      attemptCount: prev.attemptCount + 1,
      execution: 'not-started',
      messagePreview: promptPreview(rec),
      ...(claimSessionId(rec, run.run) ?? prev.sessionId
        ? { sessionId: claimSessionId(rec, run.run) ?? prev.sessionId }
        : {}),
      denials: [],
      denialCount: 0,
    }
  } else {
    history.push(baseHistoryEntry(rec, run))
  }
  return trimHistory(history)
}

export interface ClaimedFailureHistoryInput {
  now: number
  reasonCode: AutomationReasonCode
  output?: string
}

/** Record a precondition failure for an already-claimed run before pausing. */
export function recordClaimedFailure(
  rec: AutomationRecord,
  run: AutomationRun,
  input: ClaimedFailureHistoryInput,
): AutomationRecord {
  const history = [...(rec.history ?? [])]
  let idx = lastHistoryIndex(
    history,
    (entry) => entry.run === run.run && entry.startedAt === run.startedAt,
  )
  if (idx < 0) idx = lastHistoryIndex(history, (entry) => entry.run === run.run)
  const output = input.output !== undefined ? boundHistoryOutput(input.output) : undefined
  if (idx >= 0) {
    const nextEntry: AutomationRunRecord = {
      ...history[idx],
      outcome: 'failed',
      execution: 'not-started',
      finishedAt: input.now,
      reasonCode: input.reasonCode,
      ...(output !== undefined ? { reason: output, output } : {}),
      denials: [],
      denialCount: 0,
    }
    delete nextEntry.errorCode
    delete nextEntry.errorMessage
    delete nextEntry.turnSummary
    history[idx] = nextEntry
  } else {
    history.push({
      ...baseHistoryEntry(rec, run),
      outcome: 'failed',
      execution: 'not-started',
      finishedAt: input.now,
      reasonCode: input.reasonCode,
      ...(output !== undefined ? { reason: output, output } : {}),
    })
  }
  return { ...rec, history: trimHistory(history) }
}

/** Record a failed/expired/disabled outcome for an unclaimed scheduled slot. */
export function recordUnclaimedOutcome(
  rec: AutomationRecord,
  now: number,
  outcome: Extract<AutomationOutcome, 'failed' | 'expired' | 'disabled'>,
  reasonCode: AutomationReasonCode,
  output?: string,
): AutomationRecord {
  const history = [...(rec.history ?? [])]
  const runNumber = rec.runCount + 1
  const outputBounded = output !== undefined ? boundHistoryOutput(output) : undefined
  const last = history[history.length - 1]
  // An hourly disabled check should keep one "disabled" entry rather than
  // filling the whole history while the user leaves automations off.
  if (
    outcome === 'disabled' &&
    last !== undefined &&
    last.run === runNumber &&
    last.outcome === 'disabled' &&
    last.execution === 'not-started'
  ) {
    history[history.length - 1] = {
      ...last,
      finishedAt: now,
      ...(outputBounded !== undefined ? { reason: outputBounded, output: outputBounded } : {}),
    }
    return { ...rec, history: trimHistory(history) }
  }
  const sessionId = claimSessionId(rec, runNumber)
  history.push({
    run: runNumber,
    trigger: 'scheduled',
    startedAt: now,
    finishedAt: now,
    attemptCount: 1,
    outcome,
    execution: 'not-started',
    reasonCode,
    ...(outputBounded !== undefined ? { reason: outputBounded, output: outputBounded } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    messagePreview: promptPreview(rec),
    denials: [],
    denialCount: 0,
  })
  return { ...rec, history: trimHistory(history) }
}

/** Checkpoint the session created/adopted for a run into both the record and
 *  its open history entry (before dispatch, so turn reports can match it). */
export function recordRunSession(
  rec: AutomationRecord,
  run: AutomationRun,
  sessionId: string,
  now: number,
): AutomationRecord {
  const history = [...(rec.history ?? [])]
  let idx = lastHistoryIndex(
    history,
    (entry) => entry.run === run.run && entry.startedAt === run.startedAt,
  )
  if (idx < 0) idx = lastHistoryIndex(history, (entry) => entry.run === run.run)
  if (idx >= 0) {
    history[idx] = { ...history[idx], sessionId }
  }
  return {
    ...rec,
    lastSessionId: sessionId,
    lastSessionRun: run.run,
    updatedAt: now,
    history: trimHistory(history),
  }
}

/** Claim the currently due scheduled slot, or undefined when the record is
 *  not claimable (paused/done/not due/in retry backoff/another live claim). */
export function claimScheduled(
  rec: AutomationRecord,
  owner: string,
  now: number,
  leaseMs = CLAIM_LEASE_MS,
): { record: AutomationRecord; run: AutomationRun } | undefined {
  if (rec.status !== 'active' || rec.nextDueAt === undefined || rec.nextDueAt > now) return undefined
  if (rec.retryAt !== undefined && rec.retryAt > now) return undefined
  if (!claimFree(rec, now)) return undefined
  const runNumber = rec.claim?.run ?? rec.runCount + 1
  const run: AutomationRun = {
    run: runNumber,
    scheduled: true,
    due: rec.nextDueAt,
    trigger: rec.trigger,
    startedAt: now,
  }
  const record: AutomationRecord = {
    ...rec,
    claim: { owner, run: runNumber, startedAt: now, expiresAt: now + leaseMs },
    updatedAt: now,
    history: recordClaimHistory(rec, run, now),
  }
  return { record, run }
}

/** Claim an immediate manual run. The scheduled slot is untouched. */
export function claimManual(
  rec: AutomationRecord,
  owner: string,
  now: number,
  leaseMs = CLAIM_LEASE_MS,
): { record: AutomationRecord; run: AutomationRun } | undefined {
  if (rec.status !== 'active' || !claimFree(rec, now)) return undefined
  const runNumber = rec.claim?.run ?? rec.runCount + 1
  const run: AutomationRun = {
    run: runNumber,
    scheduled: false,
    trigger: rec.trigger,
    startedAt: now,
  }
  const record: AutomationRecord = {
    ...rec,
    claim: { owner, run: runNumber, startedAt: now, expiresAt: now + leaseMs },
    updatedAt: now,
    history: recordClaimHistory(rec, run, now),
  }
  return { record, run }
}

export interface SettleInput {
  now: number
  outcome: AutomationOutcome
  /** True when the run produced an execution that counts toward runCount and
   *  lastRunAt (a delivered prompt). Skipped coalesces and deferred dispatch
   *  failures leave runCount unchanged so the retry keeps the same run id. */
  ran?: boolean
  output?: string
  messageUuid?: string
  sessionId?: string
  reasonCode?: AutomationReasonCode
  /** Keep the due slot and retry at this instant (failure backoff). */
  deferUntil?: number
  /** Manual action ended the automation early. */
  done?: boolean
}

function defaultSettleReasonCode(input: SettleInput): AutomationReasonCode {
  if (input.reasonCode !== undefined) return input.reasonCode
  switch (input.outcome) {
    case 'skipped':
      return 'coalesced'
    case 'disabled':
      return 'disabled'
    case 'expired':
      return 'expired'
    case 'failed':
      return 'transient-error'
    default:
      return 'transient-error'
  }
}

function settleRunHistory(
  rec: AutomationRecord,
  run: AutomationRun,
  input: SettleInput,
  ran: boolean,
): AutomationRunRecord[] {
  const history = [...(rec.history ?? [])]
  let idx = lastHistoryIndex(
    history,
    (entry) => entry.run === run.run && entry.startedAt === run.startedAt,
  )
  if (idx < 0) idx = lastHistoryIndex(history, (entry) => entry.run === run.run && entry.outcome === undefined)
  if (idx < 0) {
    history.push(baseHistoryEntry(rec, run))
    idx = history.length - 1
  }
  const cur = history[idx]
  const output = input.output !== undefined ? boundHistoryOutput(input.output) : undefined
  const nextEntry: AutomationRunRecord = {
    ...cur,
    outcome: input.outcome,
    ...(output !== undefined ? { output } : {}),
    ...(input.messageUuid !== undefined ? { messageUuid: input.messageUuid } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
  }
  if (ran) {
    // An early turn report may already have completed the execution before the
    // dispatch settle lands; never downgrade a terminal status back to dispatched.
    if (!isTerminalExecution(cur.execution)) {
      nextEntry.execution = 'dispatched'
      nextEntry.finishedAt = input.now
    }
    delete nextEntry.reasonCode
    delete nextEntry.reason
  } else {
    nextEntry.execution = 'not-started'
    nextEntry.finishedAt = input.now
    nextEntry.reasonCode = defaultSettleReasonCode(input)
    if (output !== undefined) nextEntry.reason = output
    delete nextEntry.errorCode
    delete nextEntry.errorMessage
    delete nextEntry.turnSummary
    nextEntry.denials = []
    nextEntry.denialCount = 0
  }
  history[idx] = nextEntry
  return trimHistory(history)
}

/** Settle a claimed run. Callers verify the claim still belongs to this owner
 *  before calling; this function additionally refuses a stale run number. */
export function settleRun(rec: AutomationRecord, run: AutomationRun, input: SettleInput): AutomationRecord {
  if (rec.claim === undefined || rec.claim.run !== run.run) return rec
  const next: AutomationRecord = { ...rec }
  delete next.claim

  const ran = input.ran === true
  const runCount = ran ? rec.runCount + 1 : rec.runCount
  next.runCount = runCount
  if (ran) next.lastRunAt = rec.claim.startedAt
  next.lastOutcome = input.outcome
  if (input.output !== undefined) next.lastOutput = boundAutomationOutput(input.output)
  if (input.messageUuid !== undefined) next.lastMessageUuid = input.messageUuid
  if (input.sessionId !== undefined) {
    next.lastSessionId = input.sessionId
    next.lastSessionRun = run.run
  }
  next.updatedAt = input.now
  next.history = settleRunHistory(rec, run, input, ran)

  // A run that was paused/ended while in flight is still recorded, but it
  // never advances a paused/done schedule.
  if (rec.status === 'paused' || rec.status === 'done') return next

  if (input.deferUntil !== undefined) {
    next.retryAt = input.deferUntil
    return next
  }

  // An edit that replaced the trigger already planned the new schedule; the
  // in-flight run's result is recorded but leaves that plan alone.
  if (!automationTriggerEqual(rec.trigger, run.trigger)) return next

  if (!run.scheduled) {
    const maxReached = rec.maxRuns !== undefined && runCount >= rec.maxRuns
    if (input.done === true || maxReached) {
      next.status = 'done'
      delete next.nextDueAt
      delete next.retryAt
    }
    return next
  }

  const due = run.due ?? rec.nextDueAt ?? input.now
  const nextDue = nextSlotAfter(rec.trigger, rec.tz, due, input.now)
  const maxReached = rec.maxRuns !== undefined && runCount >= rec.maxRuns
  const expiredAfterNext = rec.expiresAt !== undefined && nextDue !== undefined && nextDue > rec.expiresAt
  const finished = input.done === true || nextDue === undefined || maxReached || expiredAfterNext
  delete next.retryAt
  if (finished) {
    next.status = 'done'
    delete next.nextDueAt
  } else {
    next.status = 'active'
    next.nextDueAt = nextDue
  }
  return next
}

/** Defer an unclaimed due record (disabled config / transient dispatch
 *  failure) without consuming its slot. */
export function deferDue(
  rec: AutomationRecord,
  now: number,
  until: number,
  outcome: Extract<AutomationOutcome, 'disabled' | 'failed'>,
  output?: string,
): AutomationRecord {
  if (rec.status !== 'active') return rec
  const withHistory = recordUnclaimedOutcome(
    rec,
    now,
    outcome,
    outcome === 'disabled' ? 'disabled' : 'transient-error',
    output,
  )
  return {
    ...withHistory,
    retryAt: until,
    lastOutcome: outcome,
    ...(output !== undefined ? { lastOutput: boundAutomationOutput(output) } : {}),
    updatedAt: now,
  }
}

/** Pause an active record, keeping its pending due slot. */
export function pauseRecord(rec: AutomationRecord, now: number): AutomationRecord | undefined {
  if (rec.status !== 'active') return undefined
  const next: AutomationRecord = { ...rec, status: 'paused', updatedAt: now }
  delete next.retryAt
  return next
}

/** Resume a paused record. A missed `at` runs once late; repeating triggers
 *  resume at the next slot after now; an expired record ends as done. */
export function resumeRecord(rec: AutomationRecord, now: number): AutomationRecord | undefined {
  if (rec.status !== 'paused') return undefined
  const next: AutomationRecord = { ...rec, updatedAt: now }
  delete next.retryAt
  if (next.claim !== undefined && next.claim.expiresAt <= now) delete next.claim

  if (rec.expiresAt !== undefined && now > rec.expiresAt) {
    next.status = 'done'
    next.lastOutcome = 'expired'
    delete next.nextDueAt
    return next
  }
  if (rec.maxRuns !== undefined && rec.runCount >= rec.maxRuns) {
    next.status = 'done'
    delete next.nextDueAt
    return next
  }
  let due = rec.nextDueAt
  if (rec.trigger.type === 'at') {
    if (due === undefined) {
      next.status = 'done'
      delete next.nextDueAt
      return next
    }
  } else if (due === undefined || due <= now) {
    due = nextSlotAfter(rec.trigger, rec.tz, due ?? now, now)
    if (due === undefined) {
      next.status = 'done'
      delete next.nextDueAt
      return next
    }
  }
  if (rec.expiresAt !== undefined && due > rec.expiresAt) {
    next.status = 'done'
    delete next.nextDueAt
    return next
  }
  next.status = 'active'
  next.nextDueAt = due
  return next
}

/** End an active record past its expiry. A slot that fell due before expiry
 *  still gets its LATE_AFTER_MS grace; anything past that never runs. */
export function expireRecord(rec: AutomationRecord, now: number): AutomationRecord | undefined {
  if (rec.status !== 'active' || rec.expiresAt === undefined) return undefined
  if (now <= rec.expiresAt) return undefined
  if (rec.claim !== undefined && rec.claim.expiresAt > now) return undefined
  const due = rec.nextDueAt
  if (due !== undefined && due <= rec.expiresAt && now - due < LATE_AFTER_MS) return undefined
  const withHistory = recordUnclaimedOutcome(rec, now, 'expired', 'expired')
  const next: AutomationRecord = {
    ...withHistory,
    status: 'done',
    lastOutcome: 'expired',
    updatedAt: now,
  }
  delete next.nextDueAt
  delete next.retryAt
  if (next.claim !== undefined && next.claim.expiresAt <= now) delete next.claim
  return next
}

export interface EditChange {
  name: string
  trigger: AutomationTrigger
  tz: string
  action: AutomationAction
  /** undefined removes the field. */
  expiresAt?: number
  maxRuns?: number
  triggerChanged: boolean
  /** First due of the (new or reactivated) schedule; required when
   *  `triggerChanged` or `reactivate` is set. */
  firstDue?: number
  expiresChanged: boolean
}

/** Apply an edit. Replacing the trigger starts the new schedule (paused stays
 *  paused, done reactivates); a done repeating trigger reactivates when its
 *  expiry changes; omitted fields keep their existing schedule. */
export function editRecord(rec: AutomationRecord, change: EditChange, now: number): AutomationRecord {
  const next: AutomationRecord = {
    ...rec,
    name: change.name,
    trigger: change.trigger,
    tz: change.tz,
    action: change.action,
    updatedAt: now,
  }
  if (change.expiresAt !== undefined) next.expiresAt = change.expiresAt
  else delete next.expiresAt
  if (change.maxRuns !== undefined) next.maxRuns = change.maxRuns
  else delete next.maxRuns
  delete next.retryAt
  if (next.claim !== undefined && next.claim.expiresAt <= now) delete next.claim

  if (change.triggerChanged) {
    if (change.firstDue !== undefined) next.nextDueAt = change.firstDue
    if (rec.status !== 'paused') next.status = 'active'
  } else if (rec.status === 'done' && change.expiresChanged && rec.trigger.type !== 'at') {
    next.status = 'active'
    if (change.firstDue !== undefined) next.nextDueAt = change.firstDue
  }

  if (next.status === 'active' && next.maxRuns !== undefined && next.runCount >= next.maxRuns) {
    next.status = 'done'
    delete next.nextDueAt
  }
  return next
}

/** Whether the run that started at `startedAt` is late against its slot. */
export function isLateRun(run: AutomationRun, now: number): boolean {
  return run.scheduled && run.due !== undefined && now - run.due >= LATE_AFTER_MS
}

export function statusOf(nextDueAt: number | undefined): 'active' | 'done' {
  return nextDueAt === undefined ? 'done' : 'active'
}
