// Host-side restart reconciliation for task records, and the model-visible
// reminder that goes with it.
//
// The CLI does not resume background work when its container restarts. What it
// DOES do (verified against the 0.3.311 binary's `print.ts`) is settle the
// orphaned tasks, wake the session once, and inject a `<system-reminder>` that
// lists (a) tasks that were running and are now stopped and (b) tasks that
// finished before the restart whose results never reached the model. A provider
// whose process cannot refill its own task ledger — the native provider, whose
// task frames are live-only — gets that same reminder from the host here, or
// the model keeps planning around work that no longer exists.
//
// This module is pure on purpose: the manager owns persistence/broadcast, and
// tests can pin the text without a manager, a sidecar or a provider.

import { escapeXml } from './exec.js'
import { isTerminalTaskStatus, type TaskRecordUi } from '../shared/tasks.js'

/** A result body replayed in a restart reminder is context, not a deliverable:
 *  enough for the model to judge the outcome, far below the 16K snapshot cap
 *  so a handful of finished tasks cannot flood the next turn's prompt. */
export const TASK_RESTART_RESULT_CHARS = 2_000
const DESCRIPTION_CHARS = 200

export interface TaskRestartPlan {
  /** Records with the restart reconciliation applied (status / markers). */
  records: TaskRecordUi[]
  /** The `<system-reminder>` to queue as startup context, or null when the
   *  sidecar held nothing worth telling the model. */
  notice: string | null
  /** True when any record differs from its input (the persist trigger). */
  changed: boolean
}

const clip = (text: string, limit: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  return `${flat.slice(0, limit - 1).trimEnd()}…`
}

const describe = (task: TaskRecordUi, index: number): string => {
  const label = escapeXml(clip(task.description, DESCRIPTION_CHARS)) || escapeXml(task.taskId)
  const kind = task.taskType && task.taskType !== 'subagent'
    ? ` (${escapeXml(task.taskType)})`
    : ''
  return `${index + 1}. ${label}${kind} — task ${escapeXml(task.taskId)}`
}

/** Apply the restart reconciliation and build the reminder.
 *
 *  `now` is the restart's settlement time (the hydrate stamp), used for both
 *  `endedAt` on newly stopped records and `restartNoticedAt`. */
export function planTaskRestartNotice(
  records: readonly TaskRecordUi[],
  now: number,
): TaskRestartPlan {
  const stopped: TaskRecordUi[] = []
  const finished: TaskRecordUi[] = []
  let changed = false

  const next = records.map((record) => {
    // Ambient / skipTranscript work is housekeeping the model never tracked
    // inline; it is still settled (a spinner on a dead record is worse than a
    // silent stop) but never named in the reminder.
    const speakable = record.ambient !== true && record.skipTranscript !== true

    if (!isTerminalTaskStatus(record.status)) {
      const settled: TaskRecordUi = {
        ...record,
        status: 'stopped',
        reason: 'worker_restart',
        endedAt: record.endedAt ?? now,
        progressSummary: undefined,
        lastToolName: undefined,
        updatedAt: now,
      }
      if (speakable && record.restartNoticedAt === undefined) {
        settled.restartNoticedAt = now
        stopped.push(settled)
      }
      changed = true
      return settled
    }

    // A terminal record is only "undelivered" when it SAID so. `undefined`
    // means it predates the ledger (or was settled by a path with no notice to
    // give) — replaying a result the model may already have read is worse than
    // staying silent, so legacy records are treated as delivered.
    const undelivered = speakable
      && record.isBackgrounded === true
      && record.deliveredToModel === false
      && record.restartNoticedAt === undefined
      && typeof record.result === 'string'
      && record.result.trim() !== ''
    if (!undelivered) return record
    changed = true
    const marked = { ...record, restartNoticedAt: now }
    finished.push(marked)
    return marked
  })

  if (stopped.length === 0 && finished.length === 0) {
    return { records: next, notice: null, changed }
  }

  const lines: string[] = [
    '<system-reminder>',
    'The app server restarted. Background work from this session did not survive it.',
  ]
  if (stopped.length > 0) {
    lines.push(
      'These tasks were running and are now stopped. Their in-memory output is gone; re-create them if you still need the work:',
    )
    lines.push(...stopped.map(describe))
  }
  if (finished.length > 0) {
    if (stopped.length > 0) lines.push('')
    lines.push('These tasks finished before the restart, but their results never reached you:')
    for (const [index, task] of finished.entries()) {
      lines.push(describe(task, index))
      const body = clip(escapeXml(task.result ?? ''), TASK_RESTART_RESULT_CHARS)
      lines.push(`Result: ${escapeXml(body)}`)
    }
  }
  lines.push('</system-reminder>')

  return { records: next, notice: lines.join('\n'), changed }
}
