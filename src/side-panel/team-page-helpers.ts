// Pure TeamPage helpers: labels, member state projections and task draft parsing.

import type { TFunction } from '../i18n/useT'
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
