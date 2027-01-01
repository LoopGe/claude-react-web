// Pure TeamPage helpers: labels, member state projections and task draft parsing.

import type { TFunction } from '../i18n/useT'
import type { SessionInfo } from '../types'
import { teamPermissionErrorText } from './team-permission-errors'
import { canonicalModeForPreset, presetForMode } from '../../shared/permission-modes'
import { teamMemberDisplayName } from '../team/team-attention'
import type { ReasoningEffortId } from '../../shared/model-capability'
import {
  TEAM_LEAD_NAME,
  isTeamMemberActiveForStale,
  isTeamMemberPermissionMode,
  type TeamMemberConfigPatch,
  type TeamMemberPermissionMode,
  type TeamMessage,
  type TeamTask,
  type TeamReportOutcome,
  type TeamShutdownRequest,
  type TeamSnapshot,
  type TeamTaskStaleReason,
  type TeamTaskStatus,
  type TeamTaskVerificationDecision,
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

/** Short member-row state label for the Team page: Working / Idle / Sleeping.
 *  Ended, errored, compacting or background-waiting sessions return null so
 *  the caller keeps the detailed `statusLabel` wording (crash, resume failed,
 *  waiting for a subagent, …). */
export function teamMemberStateLabel(
  t: TFunction<'chat'>,
  session: {
    terminated: boolean
    working: boolean
    running: boolean
    error?: string
    compacting?: boolean
    backgroundSubagentCount?: number
  },
): string | null {
  if (session.terminated || session.error || session.compacting === true) return null
  if (session.working) return t('team.memberState.working')
  if (session.running && (session.backgroundSubagentCount ?? 0) > 0) return null
  if (session.running) return t('team.memberState.idle')
  return t('team.memberState.sleeping')
}

export function formatTeamMessageTime(createdAt: number): string {
  const date = new Date(createdAt)
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

/** Number of member identity tones (the lead uses the neutral tone 0). */
const TEAM_MEMBER_TONES = 5

/** Stable identity tone for a member name: 0 for the lead, 1..5 for
 *  teammates keyed by a hash of the name so the same teammate keeps one
 *  colour across every card and across reloads. */
export function teamMemberTone(name: string): number {
  if (name === TEAM_LEAD_NAME) return 0
  let hash = 0
  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 33 + name.charCodeAt(index)) >>> 0
  }
  return 1 + (hash % TEAM_MEMBER_TONES)
}

/** Two-letter avatar initials ("display-native" → "DN", "worker" → "WO"). */
export function teamMemberInitials(name: string): string {
  const parts = name.split(/[^A-Za-z0-9]+/).filter((part) => part !== '')
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase()
  }
  const single = name.replace(/[^A-Za-z0-9]/g, '')
  return (single.slice(0, 2) || name.slice(0, 2) || '?').toUpperCase()
}

/** One block of a report summary rendered with lightweight markdown: blank
 *  lines separate paragraphs, `- ` / `* ` lines form a list, `#` headings and
 *  short all-caps lines become sub-headings. Inline `code` and **bold** stay
 *  in the text and are rendered by the view. */
export type TeamReportSummaryBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'subhead'; text: string }
  | { kind: 'list'; items: string[] }

const REPORT_BULLET = /^\s*[-*]\s+(.*)$/
const REPORT_HEADING = /^#{1,6}\s+(.*)$/
const REPORT_SUBHEAD = /^[A-Z][A-Z0-9 _/+&.-]{2,47}$/

export function parseReportSummary(text: string): TeamReportSummaryBlock[] {
  const blocks: TeamReportSummaryBlock[] = []
  let paragraph: string[] = []
  let list: string[] | null = null
  const flushParagraph = () => {
    if (paragraph.length === 0) return
    blocks.push({ kind: 'paragraph', text: paragraph.join('\n') })
    paragraph = []
  }
  const flushList = () => {
    if (list !== null && list.length > 0) blocks.push({ kind: 'list', items: list })
    list = null
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    const trimmed = line.trim()
    if (trimmed === '') {
      flushParagraph()
      flushList()
      continue
    }
    const bullet = REPORT_BULLET.exec(line)
    if (bullet) {
      flushParagraph()
      if (list === null) list = []
      list.push(bullet[1] ?? '')
      continue
    }
    const heading = REPORT_HEADING.exec(trimmed)
    if (heading) {
      flushParagraph()
      flushList()
      blocks.push({ kind: 'subhead', text: heading[1] ?? '' })
      continue
    }
    if (REPORT_SUBHEAD.test(trimmed)) {
      flushParagraph()
      flushList()
      blocks.push({ kind: 'subhead', text: trimmed })
      continue
    }
    flushList()
    paragraph.push(line)
  }
  flushParagraph()
  flushList()
  return blocks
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

/** Team page filter domains. */
export type TeamMessageFilter = 'all' | TeamMessage['kind'] | 'unread'
export type TeamTaskFilter = 'all' | TeamTaskStatus

export interface MemberConfigDraft {
  /** '' = inherit the lead's current model (`model: null` on the wire). */
  model: string
  /** '' = model default / no explicit effort (`effort: null`). */
  effort: string
  /** '' = no persona (`agent: null`). */
  agent: string
}

export const EMPTY_MEMBER_CONFIG_DRAFT = (): MemberConfigDraft => ({ model: '', effort: '', agent: '' })

export function memberConfigDraft(member: SessionInfo): MemberConfigDraft {
  return {
    model: member.model ?? '',
    effort: member.effortLevel ?? '',
    agent: member.agent ?? '',
  }
}

/** Canonical mode for a member's persisted permissionMode (legacy SDK modes
 *  project onto the nearest canonical preset), defaulting to Ask. */
export function canonicalMemberMode(mode: SessionInfo['permissionMode']): TeamMemberPermissionMode {
  const canonical = canonicalModeForPreset(presetForMode(mode))
  return isTeamMemberPermissionMode(canonical) ? canonical : 'default'
}

/** Only the fields that differ from the member's current configuration travel
 *  in the PATCH. An agent that pins effort omits effort entirely (even null),
 *  because the server rejects an explicit effort next to the pin. */
export function buildMemberConfigPatch(
  member: SessionInfo,
  draft: MemberConfigDraft,
  effortPinned: boolean,
): TeamMemberConfigPatch {
  const patch: TeamMemberConfigPatch = {}
  if (draft.model !== (member.model ?? '')) {
    patch.model = draft.model === '' ? null : draft.model
  }
  if (!effortPinned && draft.effort !== (member.effortLevel ?? '')) {
    patch.effort = draft.effort === '' ? null : (draft.effort as ReasoningEffortId)
  }
  if (draft.agent !== (member.agent ?? '')) {
    patch.agent = draft.agent === '' ? null : draft.agent
  }
  return patch
}

/** Per-member stale-activity map keyed by display name. */
export function memberActivityMap(members: readonly SessionInfo[]): Map<string, boolean> {
  const map = new Map<string, boolean>()
  for (const member of members) {
    map.set(
      teamMemberDisplayName(member),
      isTeamMemberActiveForStale({
        running: member.running,
        slept: member.slept === true,
        terminated: member.terminated,
        working: member.working,
        phase: member.phase,
        pendingPermissionCount: member.pendingPermissionCount,
      }),
    )
  }
  return map
}

export function notifyUnavailableReason(
  ownerName: string,
  members: readonly SessionInfo[],
): 'sleeping' | 'terminated' | null {
  if (!ownerName || ownerName === TEAM_LEAD_NAME) return null
  const target = members.find((member) => teamMemberDisplayName(member) === ownerName)
  if (!target) return null
  if (target.terminated) return 'terminated'
  if (target.slept === true) return 'sleeping'
  return null
}

export function notifyActive(
  ownerName: string,
  notifyChecked: boolean,
  members: readonly SessionInfo[],
): boolean {
  if (!notifyChecked || !ownerName || ownerName === TEAM_LEAD_NAME) return false
  // Fail open when the member session is not in the current list: let the
  // message POST report TEAM_MEMBER_NOT_FOUND instead of silently skipping.
  return notifyUnavailableReason(ownerName, members) === null
}

export function isUnreadTeamMessage(message: TeamMessage, lastReadSeq: number): boolean {
  return message.to === TEAM_LEAD_NAME && message.seq > lastReadSeq
}

/** Filter first, then take the newest `limit` messages (reversed); an older
 *  unread message must still show up under the Unread filter. */
export function visibleTeamMessages(
  messages: readonly TeamMessage[],
  filter: TeamMessageFilter,
  lastReadSeq: number,
  limit: number,
): { filtered: TeamMessage[]; visible: TeamMessage[] } {
  const matches = (message: TeamMessage): boolean => {
    if (filter === 'message' || filter === 'notice') return message.kind === filter
    if (filter === 'unread') return isUnreadTeamMessage(message, lastReadSeq)
    return true
  }
  const filtered = messages.filter(matches)
  return { filtered, visible: filtered.slice(-limit).reverse() }
}

export interface TeamTaskBoardView {
  counts: Record<TeamTaskFilter, number>
  activeFilter: TeamTaskFilter
  activeVisible: TeamTask[]
  doneVisible: TeamTask[]
  statusVisible: TeamTask[]
  completedDoneCount: number
  cancelledDoneCount: number
}

/** Derived task-board slices and filter counts for the owner + status filters. */
export function teamTaskBoardView(
  taskList: readonly TeamTask[],
  taskFilter: TeamTaskFilter,
  ownerFilter: string,
): TeamTaskBoardView {
  const matchesOwner = (task: TeamTask): boolean => {
    if (ownerFilter === 'all') return true
    if (ownerFilter === 'none') return !task.owner
    return task.owner === ownerFilter
  }
  const ownerPool = taskList.filter(matchesOwner)
  const count = (status: TeamTaskStatus): number =>
    ownerPool.filter((task) => task.status === status).length
  const counts: Record<TeamTaskFilter, number> = {
    all: ownerPool.length,
    pending: count('pending'),
    in_progress: count('in_progress'),
    pending_review: count('pending_review'),
    completed: count('completed'),
    cancelled: count('cancelled'),
  }
  const activeFilter: TeamTaskFilter =
    (taskFilter === 'cancelled' && counts.cancelled === 0)
    || (taskFilter === 'pending_review' && counts.pending_review === 0)
      ? 'all'
      : taskFilter
  const activeVisible = taskList.filter(
    (task) =>
      (task.status === 'pending' || task.status === 'in_progress' || task.status === 'pending_review')
      && matchesOwner(task),
  )
  const doneVisible = taskList.filter(
    (task) => (task.status === 'completed' || task.status === 'cancelled') && matchesOwner(task),
  )
  const statusVisible = activeFilter === 'all'
    ? []
    : taskList.filter((task) => task.status === activeFilter && matchesOwner(task))
  const completedDoneCount = doneVisible.filter((task) => task.status === 'completed').length
  return {
    counts,
    activeFilter,
    activeVisible,
    doneVisible,
    statusVisible,
    completedDoneCount,
    cancelledDoneCount: doneVisible.length - completedDoneCount,
  }
}

export type MemberPanelKind = 'rename' | 'config' | 'permission' | 'shutdown' | 'remove'
export interface MemberPanel {
  memberId: string
  kind: MemberPanelKind
}

