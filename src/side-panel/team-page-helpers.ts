// Pure TeamPage helpers: labels, member state projections and task draft parsing.

import type { TFunction } from '../i18n/useT'
import { teamPermissionErrorText } from './team-permission-errors'
import type {
  TeamReportOutcome,
  TeamShutdownRequest,
  TeamSnapshot,
  TeamTaskStaleReason,
  TeamTaskStatus,
  TeamTaskVerificationDecision,
} from '../../shared/team'
import type { SessionDotStatus } from '../utils/session-status'

export function taskStatusLabel(t: TFunction<'chat'>, status: TeamTaskStatus): string {
  switch (status) {
    case 'pending':
      return t('team.taskStatus.pending')
    case 'in_progress':
      return t('team.taskStatus.inProgress')
    case 'pending_review':
      return t('team.taskStatus.pendingReview')
    case 'completed':
      return t('team.taskStatus.completed')
    case 'cancelled':
      return t('team.taskStatus.cancelled')
  }
}

export function reportOutcomeLabel(t: TFunction<'chat'>, outcome: TeamReportOutcome): string {
  switch (outcome) {
    case 'done':
      return t('team.reportOutcome.done')
    case 'blocked':
      return t('team.reportOutcome.blocked')
    case 'question':
      return t('team.reportOutcome.question')
  }
}

export function verificationDecisionLabel(t: TFunction<'chat'>, decision: TeamTaskVerificationDecision): string {
  return decision === 'accepted'
    ? t('team.verificationAccepted')
    : t('team.verificationChangesRequested')
}

/** The single inline member panel open at a time (one per page, under that
 *  member's row). */

export function staleReasonLabel(t: TFunction<'chat'>, reason: TeamTaskStaleReason): string {
  switch (reason) {
    case 'unclaimed':
      return t('team.stale.unclaimed')
    case 'not_started':
      return t('team.stale.notStarted')
    case 'no_progress':
      return t('team.stale.noProgress')
    case 'awaiting_review':
      return t('team.stale.awaitingReview')
  }
}

/** Latest active (pending/approved) shutdown request per member id: rejected
 *  requests are ignored for badges, and a newer request replaces an older one. */
export function activeShutdownByMember(snapshot: TeamSnapshot | null): Map<string, TeamShutdownRequest> {
  const map = new Map<string, TeamShutdownRequest>()
  for (const request of snapshot?.shutdownRequests ?? []) {
    if (request.state === 'rejected') continue
    const prev = map.get(request.memberId)
    if (!prev || request.requestedAt >= prev.requestedAt) map.set(request.memberId, request)
  }
  return map
}

export function TeamMessageKindLabel(t: TFunction<'chat'>, kind: TeamSnapshot['messages'][number]['kind']): string {
  switch (kind) {
    case 'message':
      return t('team.messageKind.message')
    case 'notice':
      return t('team.messageKind.notice')
  }
}


/** Task status → the shared `.session-status-dot` modifier: pending is the
 *  hollow dormant ring, in_progress the accent working spinner, pending_review
 *  the amber waiting dot (awaiting the lead's verdict), completed the ok live
 *  dot, cancelled the muted ended dot. */
export function teamTaskDotModifier(status: TeamTaskStatus): SessionDotStatus {
  switch (status) {
    case 'pending':
      return 'dormant'
    case 'in_progress':
      return 'working'
    case 'pending_review':
      return 'waiting'
    case 'completed':
      return 'live'
    case 'cancelled':
      return 'ended'
  }
}

export function formatTeamMessageTime(createdAt: number): string {
  const date = new Date(createdAt)
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

export function parseScopes(raw: string): string[] {
  return raw.split(/[,\n]/).map((scope) => scope.trim()).filter((scope) => scope !== '')
}

/** Acceptance criteria are one per line (commas are meaningful prose). */
export function parseCriteria(raw: string): string[] {
  return raw.split(/\r?\n/).map((item) => item.trim()).filter((item) => item !== '')
}

export function sameScopes(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

export function sameDepSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((id) => set.has(id))
}

export function toggleDep(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id]
}

export function writeErrorMessage(t: TFunction<'chat'>, err: unknown): string {
  const permissionError = teamPermissionErrorText(t, err)
  if (permissionError !== null) return permissionError
  const code = (err as { code?: string }).code
  const detail = err instanceof Error ? err.message : String(err)
  switch (code) {
    case 'TEAM_TASK_STALE_REVISION':
      return t('team.error.staleRevision')
    case 'TEAM_TASK_BLOCKED':
      return t('team.error.taskBlocked')
    case 'TEAM_TASK_HAS_DEPENDENTS':
      return t('team.error.taskHasDependents')
    case 'TEAM_TASK_DEPENDENCY_CYCLE':
      return t('team.error.taskDependencyCycle')
    case 'TEAM_TASK_UNAUTHORIZED':
      return t('team.error.taskUnauthorized')
    case 'TEAM_TASK_NOT_FOUND':
      return t('team.error.taskNotFound')
    case 'TEAM_TASK_INVALID':
      return t('team.error.taskInvalid')
    case 'TEAM_REPORT_INVALID':
      return t('team.error.reportInvalid')
    case 'TEAM_TASK_LIMIT':
      return t('team.error.taskLimit')
    case 'TEAM_LEAD_REQUIRED':
      return t('team.error.taskUnauthorized')
    case 'TEAM_MEMBER_NOT_FOUND':
      return t('team.error.memberNotFound')
    case 'TEAM_NAME_INVALID':
      return t('team.error.nameInvalid')
    case 'TEAM_NAME_TAKEN':
      return t('team.error.nameTaken')
    case 'TEAM_MESSAGE_EMPTY':
      return t('team.error.messageEmpty')
    case 'TEAM_MESSAGE_INVALID':
      return t('team.error.messageInvalid')
    case 'TEAM_MESSAGE_TOO_LONG':
      return t('team.error.messageTooLong')
    case 'TEAM_TARGET_UNAVAILABLE':
      return t('team.error.targetUnavailable', { error: detail })
    case 'TEAM_DISABLED':
      return t('team.error.disabled')
    case 'TEAM_STORE_CORRUPT':
      return t('team.error.storeCorrupt')
    case 'TEAM_STORE_BUSY':
      return t('team.error.storeBusy')
    case 'TEAM_ISOLATION_INVALID':
      return t('team.error.isolationInvalid')
    case 'TEAM_ISOLATION_FAILED':
      return t('team.error.isolationFailed', { error: detail })
    case 'TEAM_SETTINGS_INVALID':
      return t('team.error.settingsInvalid')
    case 'TEAM_MEMBER_CONFIG_INVALID':
      return t('team.error.memberConfigInvalid', { error: detail })
    case 'TEAM_MEMBER_CONFIG_APPLY_FAILED':
      return t('team.error.memberConfigApplyFailed', { error: detail })
    case 'TEAM_SHUTDOWN_INVALID':
      return t('team.error.shutdownInvalid')
    case 'TEAM_SHUTDOWN_NOT_FOUND':
      return t('team.error.shutdownNotFound')
    case 'TEAM_SHUTDOWN_UNAUTHORIZED':
      return t('team.error.shutdownUnauthorized')
    case 'TEAM_DISBAND_CONFIRM_REQUIRED':
      return t('team.error.disbandConfirmRequired')
    case 'TEAM_DISBAND_FAILED':
      return t('team.error.disbandFailed', { error: detail })
    default:
      return t('team.error.generic', { error: detail })
  }
}
