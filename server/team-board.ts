// Pure board-progression helpers shared by TeamService's wait-event derivation
// and auto-claim selection. Kept free of host/store dependencies so the rules
// can be unit-tested in isolation.

import {
  TEAM_LEAD_NAME,
  teamTaskOpenBlockers,
  type TeamSnapshot,
  type TeamTask,
  type TeamWaitEvent,
} from '../shared/team.js'

/** A wait event before the per-root ring assigns `seq` and `at`. */
export type TeamBoardEventDraft = Omit<TeamWaitEvent, 'seq' | 'at'>

const MESSAGE_PREVIEW_MAX = 200

/** One-line summary clip used for wait-event previews (shared by
 *  `diffTeamSnapshots` and TeamService's direct event summaries). */
export function clipSummary(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function taskLabel(task: Pick<TeamTask, 'id' | 'subject'>): string {
  return `task "${task.subject}" (${task.id})`
}

function describeTaskChange(prev: TeamTask, next: TeamTask, allNext: readonly TeamTask[]): string {
  const verificationChanged = prev.verification?.decision !== next.verification?.decision
    || prev.verification?.at !== next.verification?.at
  if (verificationChanged && next.verification) {
    if (next.verification.decision === 'accepted') return 'accepted by lead'
    if (next.verification.decision === 'changes_requested') return 'changes requested by lead'
  }
  if (prev.status !== 'pending_review' && next.status === 'pending_review') {
    return 'pending review — awaiting lead verification'
  }
  const reportChanged = next.report !== undefined
    && (prev.report === undefined || prev.report.at !== next.report.at || prev.report.outcome !== next.report.outcome)
  if (reportChanged && next.report && prev.status === next.status) {
    return `reported ${next.report.outcome} by ${next.report.by}`
  }
  if (prev.owner !== next.owner) {
    if (next.owner === undefined) {
      if (next.status !== 'completed' && next.status !== 'cancelled') return 'released'
    } else if (prev.owner === undefined) {
      if (prev.status === 'pending' && next.status === 'in_progress') return `claimed by ${next.owner}`
      return `reassigned to ${next.owner}`
    } else {
      return `reassigned to ${next.owner}`
    }
  }
  if (prev.status !== next.status) {
    if (next.status === 'completed') return 'completed'
    if (next.status === 'cancelled') return 'cancelled'
    if (next.status === 'pending' && (prev.status === 'completed' || prev.status === 'cancelled')) return 'reopened'
    if (next.status === 'in_progress' && prev.status === 'pending') return `claimed by ${next.owner ?? TEAM_LEAD_NAME}`
  }
  if (next.blockedBy.length !== prev.blockedBy.length || next.blockedBy.some((id, i) => id !== prev.blockedBy[i])) {
    const blockers = teamTaskOpenBlockers(next, allNext)
    return blockers.length > 0 ? `blocked by ${blockers.join(', ')}` : 'unblocked'
  }
  return 'updated'
}

/** Derive wait events from two consecutive complete snapshots. Pure: the
 *  caller owns the sequence numbers and timestamps. `rev`-only changes (e.g.
 *  Team mode touch) produce no events. */
export function diffTeamSnapshots(
  prev: TeamSnapshot,
  next: TeamSnapshot,
  prevMessageSeq?: number,
): TeamBoardEventDraft[] {
  const events: TeamBoardEventDraft[] = []

  const prevTasks = new Map(prev.tasks.map((task) => [task.id, task] as const))
  const nextTasks = new Map(next.tasks.map((task) => [task.id, task] as const))

  for (const task of next.tasks) {
    const before = prevTasks.get(task.id)
    if (!before) {
      let summary = `${taskLabel(task)} created`
      if (task.owner !== undefined) summary += ` — assigned to ${task.owner}`
      const blockers = teamTaskOpenBlockers(task, next.tasks)
      if (blockers.length > 0) summary += ` — blocked by ${blockers.join(', ')}`
      events.push({ kind: 'task', taskId: task.id, summary })
      continue
    }
    const changed = before.revision !== task.revision
      || before.status !== task.status
      || before.owner !== task.owner
      || before.subject !== task.subject
      || before.description !== task.description
      || before.updatedAt !== task.updatedAt
      || before.report?.at !== task.report?.at
      || before.verification?.decision !== task.verification?.decision
      || before.verification?.at !== task.verification?.at
      || before.blockedBy.length !== task.blockedBy.length
      || before.blockedBy.some((id, i) => id !== task.blockedBy[i])
    if (!changed) continue
    events.push({
      kind: 'task',
      taskId: task.id,
      summary: `${taskLabel(task)} ${describeTaskChange(before, task, next.tasks)}`,
    })
  }

  for (const task of prev.tasks) {
    if (!nextTasks.has(task.id)) {
      events.push({ kind: 'task', taskId: task.id, summary: `${taskLabel(task)} deleted` })
    }
  }

  const lastPrevMessageSeq = prevMessageSeq
    ?? prev.messages.reduce((max, message) => Math.max(max, message.seq), 0)
  for (const message of next.messages) {
    if (message.seq <= lastPrevMessageSeq) continue
    const preview = clipSummary(message.text, MESSAGE_PREVIEW_MAX)
    events.push({
      kind: 'message',
      member: message.from,
      summary: `message from ${message.from} to ${message.to} (${message.kind})${preview ? `: ${preview}` : ''}`,
    })
  }

  const prevShutdowns = new Map((prev.shutdownRequests ?? []).map((request) => [request.id, request] as const))
  for (const request of next.shutdownRequests ?? []) {
    const before = prevShutdowns.get(request.id)
    if (before && before.state === request.state) continue
    events.push({
      kind: 'shutdown',
      member: request.memberName,
      summary: `shutdown request ${request.id} for ${request.memberName} ${request.state}`,
    })
  }

  const settingsChanges: string[] = []
  if (prev.enabled !== next.enabled) settingsChanges.push(`enabled=${next.enabled}`)
  if (prev.writeScopesMode !== next.writeScopesMode) settingsChanges.push(`writeScopesMode=${next.writeScopesMode}`)
  if (prev.autoClaim !== next.autoClaim) settingsChanges.push(`autoClaim=${next.autoClaim}`)
  if (prev.staleReminders !== next.staleReminders) settingsChanges.push(`staleReminders=${next.staleReminders}`)
  if (settingsChanges.length > 0) {
    events.push({ kind: 'settings', summary: `team settings: ${settingsChanges.join(', ')}` })
  }

  return events
}

/** First ready, unowned pending task in board order, or undefined. Missing,
 *  deleted or incomplete dependencies block a task. */
export function pickAutoClaimTask(tasks: readonly TeamTask[]): TeamTask | undefined {
  return tasks.find(
    (task) =>
      task.deletedAt === undefined
      && task.status === 'pending'
      && task.owner === undefined
      && teamTaskOpenBlockers(task, tasks).length === 0,
  )
}
