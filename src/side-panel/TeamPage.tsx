// Agent Team side-panel page: Team mode switch, member roster (joined from the
// global session list), shared task board (with user writes acting as the
// lead), and team message log with a composer.
//
// The snapshot comes from the host-level TeamStore over the `team-subscribe`
// WS channel (seeded with one complete `team-snapshot`, then one full snapshot
// per mutation) with a REST seed on mount. Members are NOT part of the
// snapshot: they are derived from SessionInfo.team on the sessions prop.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import type { SessionInfo } from '../types'
import {
  TEAM_LEAD_NAME,
  TEAM_MEMBER_PERMISSION_MODES,
  isTeamMemberPermissionMode,
  isValidTeamMemberName,
  type TeamMemberConfigPatch,
  type TeamMemberPermissionMode,
  type TeamMessage,
  type TeamReportOutcome,
  type TeamSettingsPatch,
  type TeamShutdownRequest,
  type TeamSnapshot,
  type TeamTask,
  type TeamTaskCreateInput,
  type TeamTaskStaleReason,
  type TeamTaskStatus,
  type TeamTaskUpdateInput,
  type TeamTaskVerificationDecision,
} from '../../shared/team'
import { useWsHub } from '../hooks/useWsHub'
import { api } from '../hooks/useApi'
import { useLocale, useT, type TFunction } from '../i18n/useT'
import { formatFullTimestamp, formatRelativeFromMsLocalized } from '../utils/format'
import { useToast } from '../hooks/useToast'
import { shortenModel, statusLabel, teamMemberDotModifier, type SessionDotStatus } from '../utils/session-status'
import { permissionModeLabel } from '../components/permission-mode-display'
import {
  reasoningEffortName,
  resolveModelCapabilities,
  type ReasoningEffortId,
} from '../../shared/model-capability'
import { canonicalModeForPreset, presetForMode } from '../../shared/permission-modes'
import { TEAM_SHUTDOWN_REASON_MAX } from '../../shared/team'
import { deriveTeamTaskStale, isTeamMemberActiveForStale, teamTaskOpenBlockers } from '../../shared/team'
import { useModelOptions } from '../hooks/useModelOptions'
import { useAgentDefinitions } from '../hooks/useAgentDefinitions'
import { SideCard } from './SideCard'
import { TeamApprovalsCard } from './TeamApprovalsCard'
import { TeamWorktreesCard } from './TeamWorktreesCard'
import { teamPermissionErrorText } from './team-permission-errors'
import { useTeamStats } from './useTeamStats'
import { aggregateTeamStats, formatMemberStats, formatTeamTotals } from './team-stats'
import { ContextMenu, type ContextMenuItem } from '../components/ContextMenu'
import { SessionStatusDot } from '../components/SessionStatusDot'
import {
  preferTeamSnapshot,
  teamMemberDisplayName,
  teamMessageMaxSeq,
  useOptionalTeamAttentionStore,
  useTeamAttention,
} from '../team/team-attention'
import { Checkbox } from '../components/ui/FormControls'

const MESSAGES_SHOWN = 50

export interface TeamPageProps {
  session: SessionInfo
  /** All sessions (including sidebar-hidden team members). */
  sessions: SessionInfo[]
  onSelectSession?: (id: string) => void
}

function taskStatusLabel(t: TFunction<'chat'>, status: TeamTaskStatus): string {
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

function reportOutcomeLabel(t: TFunction<'chat'>, outcome: TeamReportOutcome): string {
  switch (outcome) {
    case 'done':
      return t('team.reportOutcome.done')
    case 'blocked':
      return t('team.reportOutcome.blocked')
    case 'question':
      return t('team.reportOutcome.question')
  }
}

function verificationDecisionLabel(t: TFunction<'chat'>, decision: TeamTaskVerificationDecision): string {
  return decision === 'accepted'
    ? t('team.verificationAccepted')
    : t('team.verificationChangesRequested')
}

/** The single inline member panel open at a time (one per page, under that
 *  member's row). */
type MemberPanelKind = 'rename' | 'config' | 'permission' | 'shutdown' | 'remove'

interface MemberPanel {
  memberId: string
  kind: MemberPanelKind
}

interface MemberConfigDraft {
  /** '' = inherit the lead's current model (`model: null` on the wire). */
  model: string
  /** '' = model default / no explicit effort (`effort: null`). */
  effort: string
  /** '' = no persona (`agent: null`). */
  agent: string
}

const EMPTY_CONFIG_DRAFT = (): MemberConfigDraft => ({ model: '', effort: '', agent: '' })

function memberConfigDraft(member: SessionInfo): MemberConfigDraft {
  return {
    model: member.model ?? '',
    effort: member.effortLevel ?? '',
    agent: member.agent ?? '',
  }
}

/** Canonical mode for a member's persisted permissionMode (legacy SDK modes
 *  project onto the nearest canonical preset), defaulting to Ask. */
function canonicalMemberMode(mode: SessionInfo['permissionMode']): TeamMemberPermissionMode {
  const canonical = canonicalModeForPreset(presetForMode(mode))
  return isTeamMemberPermissionMode(canonical) ? canonical : 'default'
}

function staleReasonLabel(t: TFunction<'chat'>, reason: TeamTaskStaleReason): string {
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
function activeShutdownByMember(snapshot: TeamSnapshot | null): Map<string, TeamShutdownRequest> {
  const map = new Map<string, TeamShutdownRequest>()
  for (const request of snapshot?.shutdownRequests ?? []) {
    if (request.state === 'rejected') continue
    const prev = map.get(request.memberId)
    if (!prev || request.requestedAt >= prev.requestedAt) map.set(request.memberId, request)
  }
  return map
}

function TeamMessageKindLabel(t: TFunction<'chat'>, kind: TeamSnapshot['messages'][number]['kind']): string {
  switch (kind) {
    case 'message':
      return t('team.messageKind.message')
    case 'notice':
      return t('team.messageKind.notice')
  }
}

type MessageFilter = 'all' | TeamMessage['kind'] | 'unread'

/** Task status → the shared `.session-status-dot` modifier: pending is the
 *  hollow dormant ring, in_progress the accent working spinner, pending_review
 *  the amber waiting dot (awaiting the lead's verdict), completed the ok live
 *  dot, cancelled the muted ended dot. */
function teamTaskDotModifier(status: TeamTaskStatus): SessionDotStatus {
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

function formatTeamMessageTime(createdAt: number): string {
  const date = new Date(createdAt)
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

/** Render `inline code` spans (backticks) as <code>; everything else stays
 *  plain text. Zero-dependency and injection-free (React escapes text). */
function renderInlineCode(text: string): ReactNode[] {
  return text.split(/(`[^`\n]+`)/g).map((part, index) => {
    if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
      return <code key={index} className="team-message-code">{part.slice(1, -1)}</code>
    }
    return part
  })
}

/** Message body with the demo'd fold behavior: notices clamp to one line and
 *  ordinary messages to four lines; the toggle appears when the clamped body
 *  actually overflows (measured after layout, re-checked on resize) or when
 *  the text has more than four explicit lines. Notices always offer the
 *  toggle so a one-line preview is never a dead end. Expand state lives in
 *  TeamPage (local component state, not persisted). */
function TeamMessageBody({
  text,
  notice,
  expanded,
  expandLabel,
  collapseLabel,
  onToggle,
}: {
  text: string
  notice: boolean
  expanded: boolean
  expandLabel: string
  collapseLabel: string
  onToggle: () => void
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [overflowing, setOverflowing] = useState(false)
  const multiline = text.split('\n').length > 4
  const canToggle = notice || overflowing || multiline
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || expanded) return
    const measure = () => setOverflowing(el.scrollHeight > el.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [expanded, text])
  return (
    <>
      <div
        ref={ref}
        className={`team-message-text${notice ? ' notice' : ''}${expanded ? '' : ' is-clamped'}`}
      >
        {renderInlineCode(text)}
      </div>
      {canToggle && (
        <button
          type="button"
          className="team-message-expand"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          {expanded ? collapseLabel : expandLabel}
        </button>
      )}
    </>
  )
}

function parseScopes(raw: string): string[] {
  return raw.split(/[,\n]/).map((scope) => scope.trim()).filter((scope) => scope !== '')
}

/** Acceptance criteria are one per line (commas are meaningful prose). */
function parseCriteria(raw: string): string[] {
  return raw.split(/\r?\n/).map((item) => item.trim()).filter((item) => item !== '')
}

function sameScopes(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function sameDepSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((id) => set.has(id))
}

function toggleDep(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id]
}

function writeErrorMessage(t: TFunction<'chat'>, err: unknown): string {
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

interface TaskDraft {
  subject: string
  description: string
  blockedBy: string[]
  writeScopes: string
  acceptanceCriteria: string
}

const EMPTY_TASK_DRAFT = (): TaskDraft => ({
  subject: '',
  description: '',
  blockedBy: [],
  writeScopes: '',
  acceptanceCriteria: '',
})

type TaskFilter = 'all' | TeamTaskStatus

/** Shared create/edit task fields (subject, description, owner slot,
 *  write scopes, dependency checkboxes). */
function TaskDraftFields({
  t,
  draft,
  disabled,
  onChange,
  depCandidates,
  ownerField,
  writeScopesLabel,
}: {
  t: TFunction<'chat'>
  draft: TaskDraft
  disabled: boolean
  onChange: (update: (prev: TaskDraft) => TaskDraft) => void
  depCandidates: TeamTask[]
  ownerField: ReactNode
  writeScopesLabel: string
}) {
  return (
    <>
      <label className="team-field">
        <span>{t('team.taskSubject')}</span>
        <input
          className="input"
          value={draft.subject}
          disabled={disabled}
          onChange={(e) => onChange((prev) => ({ ...prev, subject: e.target.value }))}
        />
      </label>
      <label className="team-field">
        <span>{t('team.taskDescription')}</span>
        <textarea
          className="textarea"
          rows={2}
          value={draft.description}
          disabled={disabled}
          onChange={(e) => onChange((prev) => ({ ...prev, description: e.target.value }))}
        />
      </label>
      {ownerField}
      <label className="team-field">
        <span>{writeScopesLabel}</span>
        <textarea
          className="textarea"
          rows={2}
          value={draft.writeScopes}
          disabled={disabled}
          onChange={(e) => onChange((prev) => ({ ...prev, writeScopes: e.target.value }))}
        />
      </label>
      <label className="team-field">
        <span>{t('team.acceptanceCriteria')}</span>
        <textarea
          className="textarea"
          rows={2}
          value={draft.acceptanceCriteria}
          disabled={disabled}
          placeholder={t('team.acceptanceCriteriaPlaceholder')}
          onChange={(e) => onChange((prev) => ({ ...prev, acceptanceCriteria: e.target.value }))}
        />
      </label>
      {depCandidates.length > 0 && (
        <div className="team-field">
          <span>{t('team.taskBlockedBy')}</span>
          <div className="team-dep-list">
            {depCandidates.map((other) => (
              <label key={other.id} className="team-dep-item">
                <Checkbox
                  checked={draft.blockedBy.includes(other.id)}
                  disabled={disabled}
                  onChange={() => onChange((prev) => ({ ...prev, blockedBy: toggleDep(prev.blockedBy, other.id) }))}
                />
                <span>{other.id} · {other.subject}</span>
              </label>
            ))}
          </div>
        </div>
      )}
    </>
  )
}

export function TeamPage({ session, sessions, onSelectSession }: TeamPageProps) {
  const t = useT('chat')
  const tCommon = useT('common')
  const locale = useLocale()
  const tStatus = useT('status')
  const toast = useToast()
  const hub = useWsHub()
  const attentionStore = useOptionalTeamAttentionStore()
  const rootId = session.team?.rootId ?? session.id
  const isMember = session.team?.role === 'member'
  const [snapshot, setSnapshot] = useState<TeamSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [toggling, setToggling] = useState(false)
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [taskError, setTaskError] = useState<string | null>(null)
  const [taskBusy, setTaskBusy] = useState<string | null>(null)
  const [newTaskOpen, setNewTaskOpen] = useState(false)
  const [newTask, setNewTask] = useState<TaskDraft>(EMPTY_TASK_DRAFT)
  const [newTaskOwner, setNewTaskOwner] = useState('')
  const [newTaskNotify, setNewTaskNotify] = useState(true)
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState<TaskDraft | null>(null)
  const [editOwner, setEditOwner] = useState('')
  const [editNotify, setEditNotify] = useState(true)
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)
  const [feedbackTaskId, setFeedbackTaskId] = useState<string | null>(null)
  const [feedbackDraft, setFeedbackDraft] = useState('')
  const [taskMenu, setTaskMenu] = useState<{ taskId: string; x: number; y: number } | null>(null)
  const [taskFilter, setTaskFilter] = useState<TaskFilter>('all')
  const [ownerFilter, setOwnerFilter] = useState('all')
  const [showDone, setShowDone] = useState(false)
  const [messageFilter, setMessageFilter] = useState<MessageFilter>('all')
  const [expandedMessages, setExpandedMessages] = useState<Record<number, boolean>>({})
  const [messageError, setMessageError] = useState<string | null>(null)
  const [messageBusy, setMessageBusy] = useState(false)
  const [messageTarget, setMessageTarget] = useState('')
  const [messageText, setMessageText] = useState('')
  const [messageSteer, setMessageSteer] = useState(false)
  const [memberMenu, setMemberMenu] = useState<{ sessionId: string; x: number; y: number } | null>(null)
  const [memberBusyId, setMemberBusyId] = useState<string | null>(null)
  const [memberError, setMemberError] = useState<string | null>(null)
  const [memberPanel, setMemberPanel] = useState<MemberPanel | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)
  const [shutdownReason, setShutdownReason] = useState('')
  const [shutdownError, setShutdownError] = useState<string | null>(null)
  const [disbandConfirmOpen, setDisbandConfirmOpen] = useState(false)
  const [disbandBusy, setDisbandBusy] = useState(false)
  const [disbandError, setDisbandError] = useState<string | null>(null)
  const [permModeDraft, setPermModeDraft] = useState<TeamMemberPermissionMode>('default')
  const [permModeError, setPermModeError] = useState<string | null>(null)
  const [configDraft, setConfigDraft] = useState<MemberConfigDraft>(EMPTY_CONFIG_DRAFT)
  const [configError, setConfigError] = useState<string | null>(null)
  // Wall clock for stale-badge ages, ticked once a minute while mounted.
  const [now, setNow] = useState(() => Date.now())
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null)
  const taskMenuTriggerRef = useRef<HTMLButtonElement | null>(null)

  /** Single owner of the inline member panel: closes the open panel and clears
   *  every per-panel draft/error. Opening another panel (or another member's)
   *  always goes through this first, so only one panel exists per page. */
  const closeMemberPanels = useCallback(() => {
    setMemberPanel(null)
    setRenameDraft('')
    setRenameError(null)
    setShutdownReason('')
    setShutdownError(null)
    setPermModeDraft('default')
    setPermModeError(null)
    setConfigDraft(EMPTY_CONFIG_DRAFT())
    setConfigError(null)
  }, [])

  const members = useMemo(
    () =>
      sessions
        .filter((s) => s.team?.role === 'member' && s.team.rootId === rootId)
        .sort((a, b) => (a.team?.name ?? '').localeCompare(b.team?.name ?? '')),
    [sessions, rootId],
  )
  const lead = sessions.find((s) => s.id === rootId) ?? (session.id === rootId ? session : undefined)
  const roster = useMemo(() => (lead ? [lead, ...members] : members), [lead, members])
  const activeShutdowns = useMemo(() => activeShutdownByMember(snapshot), [snapshot])
  // Per-member stale activity (owner name → active); stale badges are derived
  // on every render from this map and the snapshot tasks.
  const memberActivity = useMemo(() => {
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
  }, [members])

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  // Per-member usage/activity from the existing per-session stats route; no new
  // WS frames. The Team snapshot revision is a refetch signal (debounced).
  const statsById = useTeamStats(roster, snapshot?.rev ?? null)
  const teamTotals = useMemo(() => aggregateTeamStats(roster, statsById), [roster, statsById])
  const totalsReadout = formatTeamTotals(teamTotals, t)

  useEffect(() => {
    let active = true

    const off = hub.addListener((frame) => {
      if (!active) return
      if (frame.kind !== 'team-snapshot' || frame.rootId !== rootId) return
      const { kind: _kind, ...snap } = frame
      setSnapshot((prev) => preferTeamSnapshot(prev, snap))
      // A snapshot can flip the board read-only (Team mode off / corrupt
      // store) while a task menu or inline delete confirm is open — drop both.
      if (!snap.enabled || snap.failure) {
        setTaskMenu(null)
        setDeleteConfirmId(null)
        setMemberMenu(null)
        closeMemberPanels()
        setDisbandConfirmOpen(false)
        setDisbandError(null)
      }
    })
    const release = hub.subscribeTeam(rootId)
    void api.get<TeamSnapshot>(`/sessions/${encodeURIComponent(session.id)}/team`)
      .then((snap) => {
        if (!active) return
        setSnapshot((prev) => preferTeamSnapshot(prev, snap))
        if (!snap.enabled || snap.failure) {
          setTaskMenu(null)
          setDeleteConfirmId(null)
        }
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : String(err))
      })

    return () => {
      active = false
      off()
      release()
    }
  }, [hub, rootId, session.id, closeMemberPanels])

  const maxSeq = teamMessageMaxSeq(snapshot)
  useEffect(() => {
    if (!attentionStore) return
    const mark = () => {
      if (document.hasFocus()) attentionStore.markRead(rootId, maxSeq)
    }
    mark()
    if (typeof window === 'undefined') return
    window.addEventListener('focus', mark)
    return () => window.removeEventListener('focus', mark)
  }, [attentionStore, rootId, maxSeq])

  const toggleTeamMode = async () => {
    if (!snapshot || toggling) return
    setToggling(true)
    setError(null)
    try {
      const res = await api.post<{ session: SessionInfo; team: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(session.id)}/team-mode`,
        { enabled: !snapshot.enabled },
      )
      setSnapshot((prev) => preferTeamSnapshot(prev, res.team))
      if (!res.team.enabled) {
        setTaskMenu(null)
        setDeleteConfirmId(null)
        setMemberMenu(null)
        closeMemberPanels()
        setDisbandConfirmOpen(false)
        setDisbandError(null)
      }
    } catch (err) {
      setError(t('team.toggleFailed', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setToggling(false)
    }
  }

  const updateTeamSettings = async (patch: TeamSettingsPatch) => {
    if (!snapshot || settingsBusy) return
    setSettingsBusy(true)
    setError(null)
    try {
      const res = await api.patch<{ team: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(session.id)}/team/settings`,
        patch,
      )
      setSnapshot((prev) => preferTeamSnapshot(prev, res.team))
    } catch (err) {
      setError(writeErrorMessage(t, err))
    } finally {
      setSettingsBusy(false)
    }
  }

  const messages = snapshot?.messages ?? []
  const canWrite = Boolean(snapshot?.enabled && !snapshot.failure)
  const taskList = snapshot?.tasks ?? []
  const ownerNames = useMemo(
    () => [
      TEAM_LEAD_NAME,
      ...members.map((member) => member.team?.name).filter((name): name is string => Boolean(name)),
    ],
    [members],
  )
  const messageTargets = useMemo(
    () => members.map((member) => member.team?.name).filter((name): name is string => Boolean(name)),
    [members],
  )
  const effectiveMessageTarget = messageTargets.includes(messageTarget) ? messageTarget : (messageTargets[0] ?? '')
  const writeScopesLabel = snapshot?.writeScopesMode === 'enforced'
    ? t('team.taskWriteScopesEnforced')
    : t('team.taskWriteScopes')
  const attention = useTeamAttention(rootId)

  // Member configuration editor options: same model list / capability resolver
  // as the composer picker, plus the enabled agent presets.
  const modelOptions = useModelOptions('', memberPanel?.kind === 'config', session.profileId)
  const { agents: agentDefinitions } = useAgentDefinitions()
  const enabledAgentDefinitions = useMemo(
    () => agentDefinitions.filter((def) => def.enabled),
    [agentDefinitions],
  )
  const configAgentDef = configDraft.agent === ''
    ? undefined
    : agentDefinitions.find((def) => def.name === configDraft.agent)
  // A selected agent preset that pins model / effort locks that field (the
  // server remains authoritative and rejects conflicting explicit patches).
  const configModelPinned = configAgentDef?.model !== undefined && configAgentDef.model !== ''
  const configEffortPinned = typeof configAgentDef?.effort === 'string'
    && configAgentDef.effort !== ''
  const leadModelId = lead?.model ?? modelOptions.defaultModel ?? ''
  const configEffectiveModel = configModelPinned && configAgentDef?.model
    ? configAgentDef.model
    : (configDraft.model !== '' ? configDraft.model : leadModelId)
  const configEffortOptions = resolveModelCapabilities(
    { modelCapabilities: modelOptions.modelCapabilities },
    configEffectiveModel,
  ).reasoning.efforts
  const configEffortValue = configDraft.effort !== ''
    && configEffortOptions.some((option) => option.id === configDraft.effort)
    ? configDraft.effort
    : ''
  const configModelIds = useMemo(() => {
    const ids = modelOptions.models.map((model) => model.id)
    // Keep a legacy / off-list current model selectable so the prefill shows.
    if (configDraft.model !== '' && !ids.includes(configDraft.model)) ids.push(configDraft.model)
    return ids
  }, [modelOptions.models, configDraft.model])

  // Unread = messages addressed to the lead newer than the browser-local read
  // watermark (same rule the attention store's unread counter uses).
  const isUnreadMessage = (message: TeamMessage): boolean =>
    message.to === TEAM_LEAD_NAME && message.seq > attention.lastReadSeq
  const messageFilterDefs: Array<{ value: MessageFilter; label: string }> = [
    { value: 'all', label: t('team.filterAllMessages') },
    { value: 'message', label: t('team.filterMessages') },
    { value: 'notice', label: t('team.filterNotices') },
    { value: 'unread', label: t('team.filterUnread') },
  ]
  const matchesMessageFilter = (message: TeamMessage): boolean => {
    if (messageFilter === 'message' || messageFilter === 'notice') return message.kind === messageFilter
    if (messageFilter === 'unread') return isUnreadMessage(message)
    return true
  }
  // Filter first, then take the newest MESSAGES_SHOWN — an older unread
  // message must still show up under the Unread filter.
  const filteredMessages = messages.filter(matchesMessageFilter)
  const visibleMessages = filteredMessages.slice(-MESSAGES_SHOWN).reverse()
  const taskMenuTask = taskMenu ? taskList.find((task) => task.id === taskMenu.taskId) ?? null : null

  const memberByName = (name: string): SessionInfo | undefined =>
    members.find((member) => teamMemberDisplayName(member) === name)

  const notifyUnavailableReason = (ownerName: string): 'sleeping' | 'terminated' | null => {
    if (!ownerName || ownerName === TEAM_LEAD_NAME) return null
    const target = memberByName(ownerName)
    if (!target) return null
    if (target.terminated) return 'terminated'
    if (target.slept === true) return 'sleeping'
    return null
  }

  const notifyActive = (ownerName: string, notifyChecked: boolean): boolean => {
    if (!notifyChecked || !ownerName || ownerName === TEAM_LEAD_NAME) return false
    // Fail open when the member session is not in the current list: let the
    // message POST report TEAM_MEMBER_NOT_FOUND instead of silently skipping.
    return notifyUnavailableReason(ownerName) === null
  }

  const unavailableText = (ownerName: string, reason: 'sleeping' | 'terminated'): string =>
    reason === 'terminated'
      ? t('team.notifyUnavailableTerminated', { name: ownerName })
      : t('team.notifyUnavailableSleeping', { name: ownerName })

  const mergeTeam = (team: TeamSnapshot) => {
    setSnapshot((prev) => preferTeamSnapshot(prev, team))
  }

  const refreshSnapshot = async (): Promise<string | null> => {
    try {
      const snap = await api.get<TeamSnapshot>(`/sessions/${encodeURIComponent(session.id)}/team`)
      setSnapshot((prev) => preferTeamSnapshot(prev, snap))
      return null
    } catch (err) {
      return t('team.error.refreshFailed', { error: err instanceof Error ? err.message : String(err) })
    }
  }

  /** Best-effort assignment notice. Returns null on success/skip, or the
   *  localized error string when the message POST failed (task stays saved;
   *  the failed message record is surfaced by a snapshot refresh). */
  const sendAssignmentNotice = async (task: TeamTask, ownerName: string): Promise<string | null> => {
    if (!notifyActive(ownerName, true)) return null
    try {
      const res = await api.post<{ message: TeamMessage; team: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(session.id)}/team/messages`,
        {
          to: ownerName,
          text: t('team.taskAssignMessage', { subject: task.subject, id: task.id }),
        },
      )
      mergeTeam(res.team)
      return null
    } catch (err) {
      const message = writeErrorMessage(t, err)
      void refreshSnapshot()
      return message
    }
  }

  const createTask = async () => {
    if (!snapshot || taskBusy !== null) return
    const subject = newTask.subject.trim()
    if (!subject) return
    setTaskBusy('new')
    setTaskError(null)
    try {
      const scopes = parseScopes(newTask.writeScopes)
      const criteria = parseCriteria(newTask.acceptanceCriteria)
      const description = newTask.description.trim()
      const body: TeamTaskCreateInput = {
        subject,
        ...(description !== '' ? { description: newTask.description } : {}),
        ...(newTaskOwner !== '' ? { owner: newTaskOwner } : {}),
        ...(newTask.blockedBy.length > 0 ? { blockedBy: newTask.blockedBy } : {}),
        ...(scopes.length > 0 ? { writeScopes: scopes } : {}),
        ...(criteria.length > 0 ? { acceptanceCriteria: criteria } : {}),
      }
      const res = await api.post<{ task: TeamTask; team: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(session.id)}/team/tasks`,
        body,
      )
      mergeTeam(res.team)
      const owner = newTaskOwner
      const shouldNotify = notifyActive(owner, newTaskNotify)
      setNewTask(EMPTY_TASK_DRAFT())
      setNewTaskOwner('')
      setNewTaskNotify(true)
      setNewTaskOpen(false)
      setTaskFilter('all')
      setOwnerFilter('all')
      if (shouldNotify) {
        const noticeError = await sendAssignmentNotice(res.task, owner)
        if (noticeError !== null) {
          setTaskError(t('team.notifyFailed', { id: res.task.id, name: owner, error: noticeError }))
        }
      }
    } catch (err) {
      setTaskError(writeErrorMessage(t, err))
    } finally {
      setTaskBusy(null)
    }
  }

  const updateTask = async (
    task: TeamTask,
    patch: Omit<TeamTaskUpdateInput, 'taskId' | 'expectedRevision'>,
  ): Promise<TeamTask | null> => {
    if (taskBusy !== null) return null
    setTaskBusy(task.id)
    setTaskError(null)
    try {
      const res = await api.patch<{ task: TeamTask; team: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(session.id)}/team/tasks/${encodeURIComponent(task.id)}`,
        { ...patch, expectedRevision: task.revision },
      )
      mergeTeam(res.team)
      return res.task
    } catch (err) {
      const primary = writeErrorMessage(t, err)
      setTaskError(primary)
      void refreshSnapshot().then((refreshError) => {
        if (refreshError !== null) setTaskError(`${primary} ${refreshError}`)
      })
      return null
    } finally {
      setTaskBusy(null)
    }
  }

  const closeTaskEditor = () => {
    setEditingTaskId(null)
    setEditDraft(null)
    setDeleteConfirmId(null)
    setEditOwner('')
    setEditNotify(true)
  }

  const startTaskEdit = (task: TeamTask) => {
    setTaskError(null)
    setDeleteConfirmId(null)
    if (feedbackTaskId === task.id) closeFeedback()
    setEditingTaskId(task.id)
    setEditDraft({
      subject: task.subject,
      description: task.description,
      blockedBy: [...task.blockedBy],
      writeScopes: task.writeScopes.join('\n'),
      acceptanceCriteria: (task.acceptanceCriteria ?? []).join('\n'),
    })
    setEditOwner(task.owner ?? '')
    setEditNotify(true)
  }

  const saveTaskEdit = async (task: TeamTask) => {
    if (!editDraft) return
    const subject = editDraft.subject.trim()
    if (!subject) return
    const scopes = parseScopes(editDraft.writeScopes)
    const criteria = parseCriteria(editDraft.acceptanceCriteria)
    const detailsChanged = subject !== task.subject
      || editDraft.description !== task.description
      || !sameScopes(scopes, task.writeScopes)
    const criteriaChanged = !sameScopes(criteria, task.acceptanceCriteria ?? [])
    const depsChanged = !sameDepSet(editDraft.blockedBy, task.blockedBy)
    // Reassign is not allowed while a task waits for the lead's verification.
    const ownerChanged = task.status !== 'pending_review' && editOwner !== (task.owner ?? '')
    if (!detailsChanged && !criteriaChanged && !depsChanged && !ownerChanged) {
      closeTaskEditor()
      return
    }
    // One atomic edit PATCH: only the changed field groups travel, with the
    // CAS revision from before the edit; the server validates/applies them together.
    const updated = await updateTask(task, {
      action: 'edit',
      ...(detailsChanged || criteriaChanged
        ? { subject, description: editDraft.description, writeScopes: scopes }
        : {}),
      ...(criteriaChanged ? { acceptanceCriteria: criteria } : {}),
      ...(depsChanged ? { blockedBy: editDraft.blockedBy } : {}),
      ...(ownerChanged ? { owner: editOwner === '' ? null : editOwner } : {}),
    })
    if (!updated) return
    closeTaskEditor()
    if (ownerChanged && editNotify) {
      const noticeError = await sendAssignmentNotice(updated, editOwner)
      if (noticeError !== null) {
        setTaskError(t('team.notifyFailedEdit', { id: updated.id, name: editOwner, error: noticeError }))
      }
    }
  }

  const runTaskAction = async (
    task: TeamTask,
    patch: Omit<TeamTaskUpdateInput, 'taskId' | 'expectedRevision'>,
  ) => {
    setDeleteConfirmId(null)
    const updated = await updateTask(task, patch)
    if (updated && (patch.action === 'cancel' || patch.action === 'delete') && editingTaskId === task.id) {
      closeTaskEditor()
    }
  }

  const confirmDeleteTask = (task: TeamTask) => {
    setDeleteConfirmId(null)
    void updateTask(task, { action: 'delete' }).then((updated) => {
      if (!updated) return
      closeTaskEditor()
    })
  }

  /* ── verification (lead only) ─────────────────────────────────────── */

  const openFeedback = (task: TeamTask) => {
    setTaskError(null)
    setDeleteConfirmId(null)
    setFeedbackTaskId(task.id)
    setFeedbackDraft('')
  }

  const closeFeedback = () => {
    setFeedbackTaskId(null)
    setFeedbackDraft('')
  }

  const acceptTask = (task: TeamTask) => {
    if (feedbackTaskId === task.id) closeFeedback()
    void runTaskAction(task, { action: 'accept' })
  }

  const submitRequestChanges = async (task: TeamTask) => {
    const feedback = feedbackDraft.trim()
    if (!feedback) return
    const updated = await updateTask(task, { action: 'request_changes', feedback })
    if (updated) closeFeedback()
  }

  /** Edit-panel delete stays two-step on the same button; the row's ⋯ menu
   *  delete arms the inline confirmation box under the task row instead. */
  const handleDeleteTask = (task: TeamTask) => {
    if (deleteConfirmId !== task.id) {
      setDeleteConfirmId(task.id)
      return
    }
    confirmDeleteTask(task)
  }

  const openTaskMenu = (event: ReactMouseEvent<HTMLButtonElement>, task: TeamTask) => {
    if (taskMenu?.taskId === task.id) {
      setTaskMenu(null)
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    taskMenuTriggerRef.current = event.currentTarget
    setMemberMenu(null)
    setDeleteConfirmId(null)
    setTaskMenu({ taskId: task.id, x: rect.right, y: rect.bottom + 4 })
  }

  const buildTaskMenuItems = (task: TeamTask): ContextMenuItem[] => {
    const items: ContextMenuItem[] = []
    if (task.status === 'in_progress') {
      items.push({
        label: t('team.taskRelease'),
        onClick: () => { void runTaskAction(task, { action: 'release' }) },
      })
    }
    items.push({
      label: t('team.taskEdit'),
      onClick: () => startTaskEdit(task),
    })
    if (task.status === 'pending' || task.status === 'in_progress' || task.status === 'pending_review') {
      items.push({
        label: t('team.taskCancelAction'),
        onClick: () => { void runTaskAction(task, { action: 'cancel' }) },
      })
    }
    items.push({ label: '' })
    items.push({
      label: t('team.taskDelete'),
      danger: true,
      onClick: () => setDeleteConfirmId(task.id),
    })
    return items
  }

  const sendMessage = async () => {
    if (!snapshot || messageBusy) return
    const text = messageText.trim()
    const to = effectiveMessageTarget
    if (!text || !to) return
    setMessageBusy(true)
    setMessageError(null)
    try {
      const res = await api.post<{ message: TeamMessage; team: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(session.id)}/team/messages`,
        messageSteer ? { to, text, steer: true } : { to, text },
      )
      mergeTeam(res.team)
      setMessageText('')
      setMessageSteer(false)
    } catch (err) {
      setMessageError(writeErrorMessage(t, err))
    } finally {
      setMessageBusy(false)
    }
  }

  /* ── member controls ─────────────────────────────────────────────── */

  const runMemberAction = async (member: SessionInfo, action: 'interrupt' | 'sleep' | 'resume') => {
    if (memberBusyId !== null) return
    setMemberBusyId(member.id)
    setMemberError(null)
    try {
      const url = `/sessions/${encodeURIComponent(member.id)}/${action}`
      if (action === 'resume') await api.post(url, {})
      else await api.post(url)
    } catch (err) {
      const message = writeErrorMessage(t, err)
      setMemberError(message)
      toast.error(message)
    } finally {
      setMemberBusyId(null)
    }
  }

  const openMemberPanel = (member: SessionInfo, kind: MemberPanelKind) => {
    closeMemberPanels()
    setMemberError(null)
    if (kind === 'rename') setRenameDraft(member.team?.name ?? member.title ?? '')
    if (kind === 'permission') setPermModeDraft(canonicalMemberMode(member.permissionMode))
    if (kind === 'config') setConfigDraft(memberConfigDraft(member))
    setMemberPanel({ memberId: member.id, kind })
  }

  const removeMember = async (member: SessionInfo) => {
    if (memberBusyId !== null) return
    setMemberBusyId(member.id)
    setMemberError(null)
    try {
      await api.delete(`/sessions/${encodeURIComponent(member.id)}`)
      closeMemberPanels()
    } catch (err) {
      const message = writeErrorMessage(t, err)
      setMemberError(message)
      toast.error(message)
    } finally {
      setMemberBusyId(null)
    }
  }

  /* ── graceful shutdown + disband ─────────────────────────────────── */

  const submitShutdownRequest = async (member: SessionInfo) => {
    if (memberBusyId !== null) return
    setMemberBusyId(member.id)
    setShutdownError(null)
    try {
      const reason = shutdownReason.trim()
      const res = await api.post<{ request: TeamShutdownRequest; team?: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(session.id)}/team/members/${encodeURIComponent(member.id)}/shutdown-request`,
        reason ? { reason } : {},
      )
      if (res?.team) mergeTeam(res.team)
      closeMemberPanels()
      toast.success(t('team.shutdown.requestedToast', { name: teamMemberDisplayName(member) }))
    } catch (err) {
      setShutdownError(writeErrorMessage(t, err))
    } finally {
      setMemberBusyId(null)
    }
  }

  const disbandTeam = async () => {
    if (disbandBusy) return
    setDisbandBusy(true)
    setDisbandError(null)
    try {
      const res = await api.post<{ session?: SessionInfo; team?: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(rootId)}/team/disband`,
        { confirm: true },
      )
      if (res?.team) mergeTeam(res.team)
      else void refreshSnapshot()
      setDisbandConfirmOpen(false)
      closeMemberPanels()
      setMemberMenu(null)
      toast.success(t('team.disband.success'))
    } catch (err) {
      setDisbandError(writeErrorMessage(t, err))
    } finally {
      setDisbandBusy(false)
    }
  }

  /* ── member permission mode ──────────────────────────────────────── */

  const commitPermissionMode = async (member: SessionInfo) => {
    if (memberBusyId !== null) return
    setMemberBusyId(member.id)
    setPermModeError(null)
    try {
      const res = await api.post<{ session?: SessionInfo; team?: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(rootId)}/team/members/${encodeURIComponent(member.id)}/permission-mode`,
        { mode: permModeDraft },
      )
      if (res?.team) mergeTeam(res.team)
      closeMemberPanels()
      toast.success(t('team.permission.modeChangedToast', {
        name: teamMemberDisplayName(member),
        mode: permissionModeLabel(permModeDraft, tCommon),
      }))
    } catch (err) {
      const message = writeErrorMessage(t, err)
      setPermModeError(message)
      toast.error(message)
    } finally {
      setMemberBusyId(null)
    }
  }

  /* ── member configuration (model / effort / agent) ───────────────── */

  const commitMemberConfig = async (member: SessionInfo) => {
    if (memberBusyId !== null) return
    // Send ONLY the fields that differ from the member's current values.
    const patch: TeamMemberConfigPatch = {}
    if (configDraft.model !== (member.model ?? '')) {
      patch.model = configDraft.model === '' ? null : configDraft.model
    }
    // An agent that pins effort rejects any explicit effort (even null) —
    // omit it and let the pin win.
    if (!configEffortPinned && configDraft.effort !== (member.effortLevel ?? '')) {
      patch.effort = configDraft.effort === '' ? null : (configDraft.effort as ReasoningEffortId)
    }
    if (configDraft.agent !== (member.agent ?? '')) {
      patch.agent = configDraft.agent === '' ? null : configDraft.agent
    }
    if (patch.model === undefined && patch.effort === undefined && patch.agent === undefined) {
      closeMemberPanels()
      return
    }
    setMemberBusyId(member.id)
    setConfigError(null)
    try {
      const res = await api.patch<{ session?: SessionInfo; team: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(rootId)}/team/members/${encodeURIComponent(member.id)}/config`,
        patch,
      )
      if (res?.team) mergeTeam(res.team)
      closeMemberPanels()
      toast.success(t('team.memberConfig.changedToast', { name: teamMemberDisplayName(member) }))
    } catch (err) {
      const message = writeErrorMessage(t, err)
      setConfigError(message)
      toast.error(message)
    } finally {
      setMemberBusyId(null)
    }
  }

  const commitRename = async (member: SessionInfo) => {
    if (memberBusyId !== null) return
    const next = renameDraft.trim()
    const current = member.team?.name ?? ''
    if (!isValidTeamMemberName(next)) {
      const message = t('team.error.nameInvalid')
      setRenameError(message)
      toast.error(message)
      return
    }
    if (members.some((other) => other.id !== member.id && other.team?.name === next)) {
      const message = t('team.error.nameTaken')
      setRenameError(message)
      toast.error(message)
      return
    }
    if (next === current) {
      closeMemberPanels()
      return
    }
    setMemberBusyId(member.id)
    setRenameError(null)
    setMemberError(null)
    try {
      const res = await api.patch<{ session: SessionInfo; team: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(session.id)}/team/members/${encodeURIComponent(member.id)}`,
        { name: next },
      )
      mergeTeam(res.team)
      closeMemberPanels()
    } catch (err) {
      const message = writeErrorMessage(t, err)
      setRenameError(message)
      toast.error(message)
    } finally {
      setMemberBusyId(null)
    }
  }

  const openMemberMenu = (event: ReactMouseEvent<HTMLButtonElement>, member: SessionInfo) => {
    if (memberMenu?.sessionId === member.id) {
      setMemberMenu(null)
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    menuTriggerRef.current = event.currentTarget
    setTaskMenu(null)
    closeMemberPanels()
    setMemberMenu({ sessionId: member.id, x: rect.right, y: rect.bottom + 4 })
  }

  const memberMenuSession = memberMenu ? sessions.find((s) => s.id === memberMenu.sessionId) ?? null : null

  const buildMemberMenuItems = (member: SessionInfo): ContextMenuItem[] => {
    const items: ContextMenuItem[] = []
    const close = () => setMemberMenu(null)
    if (member.running && member.working) {
      items.push({
        label: t('team.memberStop'),
        onClick: () => { close(); void runMemberAction(member, 'interrupt') },
      })
      items.push({
        label: t('team.memberSleep'),
        description: t('team.memberSleepNeedsIdle'),
        disabled: true,
      })
    } else if (member.running && !member.working) {
      items.push({
        label: t('team.memberSleep'),
        onClick: () => { close(); void runMemberAction(member, 'sleep') },
      })
    }
    if (!member.running && !member.terminated) {
      items.push({
        label: t('team.memberWake'),
        description: t('team.memberWakeDesc'),
        onClick: () => { close(); void runMemberAction(member, 'resume') },
      })
    }
    items.push({
      label: t('team.memberRename'),
      disabled: !canWrite,
      onClick: canWrite ? () => { close(); openMemberPanel(member, 'rename') } : undefined,
    })
    const panelDisabled = !canWrite || isMember || member.terminated
    items.push({
      label: t('team.memberConfig.menuItem'),
      disabled: panelDisabled,
      onClick: panelDisabled ? undefined : () => { close(); openMemberPanel(member, 'config') },
    })
    items.push({
      label: t('team.permission.menuItem'),
      disabled: panelDisabled,
      onClick: panelDisabled ? undefined : () => { close(); openMemberPanel(member, 'permission') },
    })
    items.push({
      label: t('team.shutdown.menuItem'),
      disabled: panelDisabled,
      onClick: panelDisabled ? undefined : () => { close(); openMemberPanel(member, 'shutdown') },
    })
    items.push({ label: '' })
    items.push({
      label: t('team.memberRemove'),
      danger: true,
      onClick: () => { close(); openMemberPanel(member, 'remove') },
    })
    return items
  }

  /* ── task board derived views ────────────────────────────────────── */

  const matchesOwner = (task: TeamTask): boolean => {
    if (ownerFilter === 'all') return true
    if (ownerFilter === 'none') return !task.owner
    return task.owner === ownerFilter
  }
  const ownerPool = taskList.filter(matchesOwner)
  const counts: Record<TaskFilter, number> = {
    all: ownerPool.length,
    pending: ownerPool.filter((task) => task.status === 'pending').length,
    in_progress: ownerPool.filter((task) => task.status === 'in_progress').length,
    pending_review: ownerPool.filter((task) => task.status === 'pending_review').length,
    completed: ownerPool.filter((task) => task.status === 'completed').length,
    cancelled: ownerPool.filter((task) => task.status === 'cancelled').length,
  }
  const statusFilterDefs: Array<{ value: TaskFilter; label: string; count: number }> = [
    { value: 'all', label: t('team.filterAll'), count: counts.all },
    { value: 'pending', label: t('team.taskStatus.pending'), count: counts.pending },
    { value: 'in_progress', label: t('team.taskStatus.inProgress'), count: counts.in_progress },
    ...(counts.pending_review > 0
      ? [{ value: 'pending_review' as const, label: t('team.taskStatus.pendingReview'), count: counts.pending_review }]
      : []),
    { value: 'completed', label: t('team.taskStatus.completed'), count: counts.completed },
    ...(counts.cancelled > 0
      ? [{ value: 'cancelled' as const, label: t('team.taskStatus.cancelled'), count: counts.cancelled }]
      : []),
  ]
  const activeFilter: TaskFilter =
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
  const cancelledDoneCount = doneVisible.length - completedDoneCount

  const clearFilters = () => {
    setTaskFilter('all')
    setOwnerFilter('all')
  }

  const markAllRead = () => {
    attentionStore?.markRead(rootId, maxSeq)
  }

  // Derived values for the create form's notify row.
  const newTaskUnavailable = newTaskOwner !== '' && newTaskOwner !== TEAM_LEAD_NAME
    ? notifyUnavailableReason(newTaskOwner)
    : null
  const newTaskNotifyActive = notifyActive(newTaskOwner, newTaskNotify)

  const taskMetaText = (task: TeamTask): string => {
    const parts = [task.id, taskStatusLabel(t, task.status)]
    if (task.owner) parts.push(t('team.ownerLabel', { owner: task.owner }))
    if (task.blockedBy.length > 0) {
      parts.push(t.plural('team.blockedBy', task.blockedBy.length, { count: task.blockedBy.length }))
    }
    if (task.writeScopes.length > 0) {
      parts.push(t.plural('team.taskScopeCount', task.writeScopes.length, { count: task.writeScopes.length }))
    }
    return parts.join(' · ')
  }

  const renderTaskRow = (task: TeamTask) => {
    const editing = editingTaskId === task.id
    const busy = taskBusy === task.id
    const depCandidates = taskList.filter((other) => other.id !== task.id)
    const blockers = teamTaskOpenBlockers(task, taskList)
    const ownerActive = task.owner !== undefined && task.owner !== TEAM_LEAD_NAME
      ? (memberActivity.get(task.owner) ?? false)
      : false
    const stale = deriveTeamTaskStale(task, ownerActive, now)
    const staleAgeMinutes = stale ? Math.max(1, Math.round(stale.ageMs / 60_000)) : 0
    const staleReason = stale ? staleReasonLabel(t, stale.reason) : ''
    const staleAge = stale ? t.plural('team.stale.ageMinutes', staleAgeMinutes, { count: staleAgeMinutes }) : ''
    const editOwnerChanged = editOwner !== (task.owner ?? '')
    const editUnavailable = editOwner !== '' && editOwner !== TEAM_LEAD_NAME
      ? notifyUnavailableReason(editOwner)
      : null
    const done = task.status === 'completed' || task.status === 'cancelled'
    // Verification is the lead's job: member views show the outcome read-only.
    const canVerify = canWrite && !isMember && task.status === 'pending_review'
    const report = task.report
    const verification = task.verification
    return (
      <li key={task.id} className={`side-list-row team-task-row team-task-item${done ? ' done' : ''}`}>
        <div className="team-task-top">
          <SessionStatusDot
            status={teamTaskDotModifier(task.status)}
            className="team-task-status"
            aria-hidden="true"
          />
          <div className="team-task-text">
            <span
              className="team-task-title"
              title={task.description ? `${task.subject}\n${task.description}` : task.subject}
            >
              {task.subject}
            </span>
            <span className="team-task-meta">{taskMetaText(task)}</span>
            {stale && (
              <span
                className="team-stale-badge"
                title={t('team.stale.title', { reason: staleReason, age: staleAge })}
              >
                {t('team.stale.badge', { reason: staleReason, age: staleAge })}
              </span>
            )}
          </div>
          {canWrite && !editing && (
            <div className="team-task-actions">
              {task.status === 'pending' && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={taskBusy !== null || blockers.length > 0}
                  title={blockers.length > 0 ? t('team.taskBlockedTitle', { ids: blockers.join(', ') }) : undefined}
                  onClick={() => void runTaskAction(task, { action: 'claim' })}
                >
                  {t('team.taskClaim')}
                </button>
              )}
              {task.status === 'in_progress' && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={taskBusy !== null}
                  onClick={() => void runTaskAction(task, { action: 'complete' })}
                >
                  {t('team.taskComplete')}
                </button>
              )}
              {done && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={taskBusy !== null}
                  onClick={() => void runTaskAction(task, { action: 'reopen' })}
                >
                  {t('team.taskReopen')}
                </button>
              )}
              {canVerify && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={taskBusy !== null}
                    onClick={() => acceptTask(task)}
                  >
                    {t('team.accept')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={taskBusy !== null}
                    aria-expanded={feedbackTaskId === task.id}
                    onClick={() => (feedbackTaskId === task.id ? closeFeedback() : openFeedback(task))}
                  >
                    {t('team.requestChanges')}
                  </button>
                </>
              )}
              <button
                type="button"
                className="team-icon-btn"
                aria-label={t('team.taskActions', { id: task.id })}
                title={t('team.taskActions', { id: task.id })}
                aria-haspopup="menu"
                aria-expanded={taskMenu?.taskId === task.id}
                disabled={taskBusy !== null}
                onClick={(e) => openTaskMenu(e, task)}
              >
                ⋯
              </button>
            </div>
          )}
        </div>
        {task.acceptanceCriteria && task.acceptanceCriteria.length > 0 && (
          <div className="team-task-detail team-task-criteria">
            <span className="team-task-detail-title">{t('team.acceptanceCriteria')}</span>
            <ul className="team-task-detail-list">
              {task.acceptanceCriteria.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          </div>
        )}
        {report && (
          <div className="team-task-detail team-task-report">
            <div className="team-task-detail-head">
              <span className="team-task-detail-title">{t('team.reportTitle')}</span>
              <span className={`team-report-outcome ${report.outcome}`}>
                {reportOutcomeLabel(t, report.outcome)}
              </span>
              <span className="team-task-detail-by" title={formatFullTimestamp(report.at)}>
                {t('team.reportBy', { by: report.by, time: formatRelativeFromMsLocalized(report.at, locale) })}
              </span>
            </div>
            <p className="team-report-summary">{report.summary}</p>
            {report.evidence?.files !== undefined && report.evidence.files.length > 0 && (
              <div className="team-task-kv">
                <span className="team-task-k">{t('team.reportFiles')}</span>
                <span className="team-task-v">{report.evidence.files.join(', ')}</span>
              </div>
            )}
            {report.evidence?.tests !== undefined && report.evidence.tests.length > 0 && (
              <div className="team-task-kv">
                <span className="team-task-k">{t('team.reportTests')}</span>
                <ul className="team-report-tests">
                  {report.evidence.tests.map((test, index) => (
                    <li
                      key={index}
                      className={`team-report-test ${test.ok ? 'ok' : 'fail'}`}
                      title={test.ok ? t('team.reportTestPassed') : t('team.reportTestFailed')}
                    >
                      <span className="team-report-test-mark" aria-hidden="true">{test.ok ? '✓' : '✗'}</span>
                      <code>{test.command}</code>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {report.evidence?.commit && (
              <div className="team-task-kv">
                <span className="team-task-k">{t('team.reportCommit')}</span>
                <span className="team-task-v team-task-mono">{report.evidence.commit}</span>
              </div>
            )}
            {report.evidence?.branch && (
              <div className="team-task-kv">
                <span className="team-task-k">{t('team.reportBranch')}</span>
                <span className="team-task-v team-task-mono">{report.evidence.branch}</span>
              </div>
            )}
            {report.blocker && (
              <div className="team-task-kv">
                <span className="team-task-k">{t('team.reportBlocker')}</span>
                <span className="team-task-v">{report.blocker}</span>
              </div>
            )}
            {report.question && (
              <div className="team-task-kv">
                <span className="team-task-k">{t('team.reportQuestion')}</span>
                <span className="team-task-v">{report.question}</span>
              </div>
            )}
          </div>
        )}
        {verification && (
          <div className="team-task-detail team-task-verification">
            <div className="team-task-detail-head">
              <span className="team-task-detail-title">{t('team.verificationTitle')}</span>
              <span className={`team-verification-badge ${verification.decision}`}>
                {verificationDecisionLabel(t, verification.decision)}
              </span>
              <span className="team-task-detail-by" title={formatFullTimestamp(verification.at)}>
                {t('team.verificationBy', {
                  by: verification.by,
                  time: formatRelativeFromMsLocalized(verification.at, locale),
                })}
              </span>
            </div>
            {verification.feedback && (
              <div className="team-task-kv">
                <span className="team-task-k">{t('team.feedback')}</span>
                <span className="team-task-v">{verification.feedback}</span>
              </div>
            )}
          </div>
        )}
        {canVerify && feedbackTaskId === task.id && (
          <div className="team-form team-task-feedback">
            <label className="team-field">
              <span>{t('team.feedback')}</span>
              <textarea
                className="textarea"
                rows={2}
                value={feedbackDraft}
                disabled={busy}
                placeholder={t('team.feedbackPlaceholder')}
                onChange={(e) => setFeedbackDraft(e.target.value)}
              />
            </label>
            <div className="team-form-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busy || feedbackDraft.trim() === ''}
                onClick={() => void submitRequestChanges(task)}
              >
                {t('team.sendFeedback')}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={closeFeedback}
              >
                {t('team.cancel')}
              </button>
            </div>
          </div>
        )}
        {canWrite && !editing && deleteConfirmId === task.id && (
          <div className="team-task-remove-confirm">
            <p className="side-card-empty">{t('team.taskDeletePrompt', { id: task.id })}</p>
            <div className="team-form-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={taskBusy !== null}
                onClick={() => confirmDeleteTask(task)}
              >
                {t('team.taskDeleteConfirm')}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setDeleteConfirmId(null)}
              >
                {t('team.cancel')}
              </button>
            </div>
          </div>
        )}
        {canWrite && editing && editDraft && (
          <div className="team-form">
            <TaskDraftFields
              t={t}
              draft={editDraft}
              disabled={busy}
              onChange={(update) => setEditDraft((prev) => (prev ? update(prev) : prev))}
              depCandidates={depCandidates}
              writeScopesLabel={writeScopesLabel}
              ownerField={(
                <>
                  <label className="team-field">
                    <span>{t('team.taskOwner')}</span>
                    <select
                      className="select"
                      value={editOwner}
                      disabled={busy || task.status === 'pending_review'}
                      title={task.status === 'pending_review' ? t('team.taskReassignLocked') : undefined}
                      onChange={(e) => setEditOwner(e.target.value)}
                    >
                      <option value="">{t('team.taskUnassigned')}</option>
                      {ownerNames.map((name) => <option key={name} value={name}>{name}</option>)}
                    </select>
                  </label>
                  {editOwnerChanged && editOwner !== '' && editOwner !== TEAM_LEAD_NAME && (
                    editUnavailable !== null ? (
                      <label className="team-check-row">
                        <Checkbox disabled />
                        <span>{unavailableText(editOwner, editUnavailable)}</span>
                      </label>
                    ) : (
                      <label className="team-check-row">
                        <Checkbox
                          checked={editNotify}
                          disabled={busy}
                          onChange={(e) => setEditNotify(e.target.checked)}
                        />
                        <span>{t('team.notifyOwnerEdit', { owner: editOwner })}</span>
                      </label>
                    )
                  )}
                </>
              )}
            />
            <div className="team-form-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busy || editDraft.subject.trim() === ''}
                onClick={() => void saveTaskEdit(task)}
              >
                {t('team.save')}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={closeTaskEditor}
              >
                {t('team.cancel')}
              </button>
              {(task.status === 'pending' || task.status === 'in_progress' || task.status === 'pending_review') && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => void runTaskAction(task, { action: 'cancel' })}
                >
                  {t('team.taskCancelAction')}
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => handleDeleteTask(task)}
              >
                {deleteConfirmId === task.id ? t('team.taskDeleteConfirm') : t('team.taskDelete')}
              </button>
            </div>
          </div>
        )}
      </li>
    )
  }

  const renderTaskBoard = () => {
    if (!snapshot || taskList.length === 0) {
      return <p className="side-card-empty">{t('team.noTasks')}</p>
    }
    if (activeFilter === 'all') {
      const hasDone = doneVisible.length > 0
      if (activeVisible.length === 0 && !hasDone) {
        if (ownerFilter === 'all') return <p className="side-card-empty">{t('team.noTasks')}</p>
        return (
          <p className="side-card-empty">
            {t('team.noMatchingTasks')}{' '}
            <button type="button" className="btn btn-sm" onClick={clearFilters}>{t('team.clearFilters')}</button>
          </p>
        )
      }
      const doneLabel = cancelledDoneCount > 0
        ? `${t('team.doneGroup', { completed: completedDoneCount })} · ${t('team.cancelledGroup', { cancelled: cancelledDoneCount })}`
        : t('team.doneGroup', { completed: completedDoneCount })
      return (
        <>
          {activeVisible.length > 0 && (
            <ul className="side-list">{activeVisible.map(renderTaskRow)}</ul>
          )}
          {hasDone && (
            <>
              <button
                type="button"
                className="team-done-toggle"
                aria-expanded={showDone}
                title={t('team.toggleDone')}
                onClick={() => setShowDone((value) => !value)}
              >
                <span className={`team-done-chev${showDone ? ' open' : ''}`} aria-hidden>▸</span>
                <span>{doneLabel}</span>
              </button>
              {showDone && (
                <ul className="side-list">{doneVisible.map(renderTaskRow)}</ul>
              )}
            </>
          )}
        </>
      )
    }
    if (statusVisible.length === 0) {
      return (
        <p className="side-card-empty">
          {t('team.noMatchingTasks')}{' '}
          <button type="button" className="btn btn-sm" onClick={clearFilters}>{t('team.clearFilters')}</button>
        </p>
      )
    }
    return <ul className="side-list">{statusVisible.map(renderTaskRow)}</ul>
  }

  return (
    <div className="side-page side-page-team">
      {isMember && (
        <div className="side-card team-page-back">
          <span className="side-card-empty">{t('team.viewingAsMember', { name: session.team?.name ?? '' })}</span>
          {onSelectSession && (
            <button type="button" className="btn btn-sm" onClick={() => onSelectSession(rootId)}>
              {t('team.backToLead')}
            </button>
          )}
        </div>
      )}

      <section className="side-card team-mode-card">
        {error && <p className="side-card-empty team-error" role="alert">{error}</p>}
        {snapshot?.failure && (
          <p className="side-card-empty team-error" role="alert">
            {t('team.storeFailure', { message: snapshot.failure })}
          </p>
        )}
        {!snapshot ? (
          <p className="side-card-empty">{t('team.loading')}</p>
        ) : (
          <>
            <div className="team-mode-bar">
              <span className={`team-mode-dot${snapshot.enabled ? ' on' : ''}`} aria-hidden="true" />
              <span className="team-mode-title">{t('team.modeLabel')}</span>
              <span className="team-mode-state">
                {snapshot.enabled ? t('team.modeOn') : t('team.modeOff')}
              </span>
              {!isMember && snapshot.enabled && snapshot.writeScopesMode === 'enforced' && (
                <span className="team-mode-note">{t('team.writeScopesBadge')}</span>
              )}
              {!isMember && (
                <span className="team-mode-actions">
                  <button
                    type="button"
                    className="team-icon-btn"
                    aria-label={t('team.settings')}
                    aria-expanded={settingsOpen}
                    title={t('team.settings')}
                    onClick={() => setSettingsOpen((open) => !open)}
                  >
                    ⚙
                  </button>
                  {/* A corrupt store blocks enabling (ensure would fail) but still
                      allows disabling so the user is not trapped in Team mode. */}
                  <button
                    type="button"
                    className={`btn btn-sm${snapshot.enabled ? '' : ' btn-primary'}`}
                    disabled={toggling || (Boolean(snapshot.failure) && !snapshot.enabled)}
                    onClick={() => void toggleTeamMode()}
                  >
                    {snapshot.enabled ? t('team.disableMode') : t('team.enableMode')}
                  </button>
                </span>
              )}
            </div>
            {!isMember && snapshot.enabled && (
              <p className="side-card-empty team-archive-hint">{t('team.archiveHint')}</p>
            )}
            {!isMember && settingsOpen && (
              <div className="team-mode-settings">
                {snapshot.enabled ? (
                  <>
                    <label className="team-check-row">
                      <Checkbox
                        checked={snapshot.writeScopesMode === 'enforced'}
                        disabled={settingsBusy || Boolean(snapshot.failure)}
                        onChange={(e) => void updateTeamSettings({ writeScopesMode: e.target.checked ? 'enforced' : 'advisory' })}
                      />
                      <span>{t('team.writeScopesEnforced')}</span>
                    </label>
                    <p className="side-card-empty">{t('team.writeScopesEnforcedHint')}</p>
                    <label className="team-check-row">
                      <Checkbox
                        checked={snapshot.autoClaim === true}
                        disabled={settingsBusy || Boolean(snapshot.failure)}
                        onChange={(e) => void updateTeamSettings({ autoClaim: e.target.checked })}
                      />
                      <span>{t('team.autoClaim.label')}</span>
                    </label>
                    <p className="side-card-empty">{t('team.autoClaim.hint')}</p>
                    <label className="team-check-row">
                      <Checkbox
                        checked={snapshot.staleReminders === true}
                        disabled={settingsBusy || Boolean(snapshot.failure)}
                        onChange={(e) => void updateTeamSettings({ staleReminders: e.target.checked })}
                      />
                      <span>{t('team.staleReminders.label')}</span>
                    </label>
                    <p className="side-card-empty">{t('team.staleReminders.hint')}</p>
                  </>
                ) : (
                  <p className="side-card-empty">{t('team.intro')}</p>
                )}
              </div>
            )}
            {!isMember && snapshot.enabled && (
              <div className="team-danger-zone">
                {disbandConfirmOpen ? (
                  <div className="team-disband-confirm">
                    <p className="team-disband-title">{t('team.disband.confirmTitle')}</p>
                    <p className="side-card-empty">{t('team.disband.confirmHint')}</p>
                    {disbandError && (
                      <p className="side-card-empty team-error" role="alert">{disbandError}</p>
                    )}
                    {disbandBusy && (
                      <p className="side-card-empty">{t('team.disband.working')}</p>
                    )}
                    <div className="team-form-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-danger-solid"
                        disabled={disbandBusy}
                        onClick={() => void disbandTeam()}
                      >
                        {t('team.disband.confirm')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={disbandBusy}
                        onClick={() => { setDisbandConfirmOpen(false); setDisbandError(null) }}
                      >
                        {t('team.cancel')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={disbandBusy}
                    onClick={() => { setDisbandError(null); setDisbandConfirmOpen(true) }}
                  >
                    {t('team.disband.action')}
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </section>

      <TeamApprovalsCard
        rootId={rootId}
        sessions={sessions}
        onSelectSession={onSelectSession}
        permissionRequests={snapshot?.permissionRequests}
      />

      <SideCard title={t('team.members')} aside={String(roster.length)} count>
        {memberError && <p className="side-card-empty team-error" role="alert">{memberError}</p>}
        {roster.length > 0 && (
          <div className="team-totals" title={totalsReadout.title}>
            <span className="team-totals-title">{t('team.totalsTitle')}</span>
            <span className="team-totals-values">{totalsReadout.text}</span>
          </div>
        )}
        {roster.length === 0 ? (
          <p className="side-card-empty">{t('team.noMembers')}</p>
        ) : (
          <ul className="side-list">
            {roster.map((s) => {
              const name = teamMemberDisplayName(s)
              const pending = s.pendingPermissionCount ?? 0
              const status = statusLabel(s, tStatus)
              const branch = s.worktree?.branch ?? s.activeWorktree?.branch
              const isMemberRow = s.team?.role === 'member'
              // Effective composition readout: only the fields that differ from
              // the lead's session (an inherit-only teammate stays quiet).
              const configParts: string[] = []
              const configTitleParts: string[] = []
              if (isMemberRow) {
                if (s.agent !== lead?.agent) {
                  const value = s.agent ?? t('team.configNoAgent')
                  configParts.push(value)
                  configTitleParts.push(value)
                }
                if (s.model !== undefined && s.model !== lead?.model) {
                  configParts.push(shortenModel(s.model, tStatus))
                  configTitleParts.push(s.model)
                }
                const memberPreset = s.permissionMode !== undefined ? presetForMode(s.permissionMode) : undefined
                const leadPreset = lead?.permissionMode !== undefined ? presetForMode(lead.permissionMode) : undefined
                if (s.permissionMode !== undefined && memberPreset !== leadPreset) {
                  const modeLabel = permissionModeLabel(s.permissionMode, tCommon)
                  configParts.push(modeLabel)
                  configTitleParts.push(modeLabel)
                }
                if (s.effortLevel !== lead?.effortLevel) {
                  const effortLabel = s.effortLevel === undefined
                    ? t('panel.effort.default')
                    : s.effortOptions?.find((option) => option.id === s.effortLevel)?.name
                      ?? reasoningEffortName(s.effortLevel)
                  configParts.push(effortLabel)
                  configTitleParts.push(effortLabel)
                }
              }
              const busy = memberBusyId === s.id
              const memberStats = formatMemberStats(s, statsById[s.id], t, locale)
              const shutdown = isMemberRow ? activeShutdowns.get(s.id) : undefined
              // Only one inline member panel exists per page; it renders under
              // its own member's row (a removed member has no row, so no panel).
              const panel = memberPanel !== null && members.some((m) => m.id === memberPanel.memberId)
                ? memberPanel
                : null
              return (
                <li key={s.id} className="team-member-item">
                  <div className="side-list-row team-member-row">
                    <button
                      type="button"
                      className="team-member-open"
                      disabled={!onSelectSession}
                      aria-label={t('team.openMember', { name })}
                      title={`${name} · ${status}`}
                      onClick={() => onSelectSession?.(s.id)}
                    >
                      {pending > 0 && (
                        <span
                          className="session-item-perm-badge"
                          aria-label={t.plural('team.pendingPermissions', pending, { count: pending })}
                        >
                          {pending > 9 ? '9+' : pending}
                        </span>
                      )}
                      <span className="side-list-text">
                        {name}
                        {branch && (
                          <span
                            className="team-member-branch"
                            title={s.worktree?.path ?? s.activeWorktree?.path}
                          >
                            {t('team.memberBranch', { branch })}
                          </span>
                        )}
                      </span>
                      <span className="side-list-num team-member-status">
                        <SessionStatusDot
                          status={teamMemberDotModifier(s)}
                          aria-hidden="true"
                        />
                        {status}
                      </span>
                    </button>
                    {isMemberRow && (
                      <button
                        type="button"
                        className="team-icon-btn"
                        aria-label={t('team.memberActions', { name })}
                        title={t('team.memberActions', { name })}
                        aria-haspopup="menu"
                        aria-expanded={memberMenu?.sessionId === s.id}
                        disabled={busy}
                        onClick={(e) => openMemberMenu(e, s)}
                      >
                        ⋯
                      </button>
                    )}
                  </div>
                  {configParts.length > 0 && (
                    <div className="team-member-config" title={configTitleParts.join(' · ')}>
                      {configParts.join(' · ')}
                    </div>
                  )}
                  <div className="team-member-stats" title={memberStats.title}>
                    {memberStats.text}
                  </div>
                  {shutdown && (
                    <div className="team-member-shutdown">
                      <span
                        className={`team-shutdown-badge${shutdown.state === 'approved' ? ' approved' : ''}`}
                        title={shutdown.reason}
                      >
                        {shutdown.state === 'pending'
                          ? t('team.shutdown.requested')
                          : t('team.shutdown.approved')}
                      </span>
                    </div>
                  )}
                  {panel?.memberId === s.id && panel.kind === 'rename' && (
                    <div className="team-member-panel team-member-rename">
                      <label className="team-field">
                        <span>{t('team.memberRenameLabel')}</span>
                        <input
                          className="input"
                          aria-label={t('team.memberRenameLabel')}
                          value={renameDraft}
                          disabled={busy}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              if (e.nativeEvent.isComposing) return
                              e.preventDefault()
                              void commitRename(s)
                            } else if (e.key === 'Escape') {
                              e.preventDefault()
                              closeMemberPanels()
                            }
                          }}
                        />
                      </label>
                      {renameError && (
                        <p className="side-card-empty team-error team-member-error" role="alert">{renameError}</p>
                      )}
                      <div className="team-form-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => void commitRename(s)}
                        >
                          {t('team.save')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={closeMemberPanels}
                        >
                          {t('team.cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                  {panel?.memberId === s.id && panel.kind === 'config' && (
                    <div className="team-member-panel team-member-config-form">
                      <span className="team-member-panel-title">
                        {t('team.memberConfig.panelLabel', { name })}
                      </span>
                      <label className="team-field">
                        <span>{t('team.memberConfig.modelLabel')}</span>
                        <select
                          className="input"
                          value={configDraft.model}
                          disabled={busy || configModelPinned}
                          onChange={(e) => {
                            const model = e.target.value
                            // Changing the base model drops the explicit effort
                            // (server rule) — reflect that in the draft, unless
                            // the selected agent pins effort (the pin wins and an
                            // explicit effort would be rejected).
                            setConfigDraft((prev) => ({
                              ...prev,
                              model,
                              effort: configEffortPinned || model === prev.model ? prev.effort : '',
                            }))
                          }}
                        >
                          <option value="">
                            {leadModelId !== ''
                              ? t('team.memberConfig.inheritLeadModel', { model: leadModelId })
                              : t('team.memberConfig.inheritLead')}
                          </option>
                          {configModelIds.map((id) => (
                            <option key={id} value={id}>
                              {modelOptions.models.find((model) => model.id === id)?.displayName ?? id}
                            </option>
                          ))}
                        </select>
                      </label>
                      {configModelPinned && (
                        <p className="side-card-empty">{t('team.memberConfig.pinnedHint')}</p>
                      )}
                      <label className="team-field">
                        <span>{t('team.memberConfig.effortLabel')}</span>
                        <select
                          className="input"
                          value={configEffortValue}
                          disabled={busy || configEffortPinned}
                          onChange={(e) => setConfigDraft((prev) => ({ ...prev, effort: e.target.value }))}
                        >
                          <option value="">{t('team.memberConfig.effortDefault')}</option>
                          {configEffortOptions.map((option) => (
                            <option key={option.id} value={option.id}>{option.name}</option>
                          ))}
                        </select>
                      </label>
                      {configEffortPinned && (
                        <p className="side-card-empty">{t('team.memberConfig.pinnedHint')}</p>
                      )}
                      <label className="team-field">
                        <span>{t('team.memberConfig.agentLabel')}</span>
                        <select
                          className="input"
                          value={configDraft.agent}
                          disabled={busy}
                          onChange={(e) => setConfigDraft((prev) => ({ ...prev, agent: e.target.value }))}
                        >
                          <option value="">{t('team.memberConfig.agentNone')}</option>
                          {enabledAgentDefinitions.map((def) => (
                            <option key={def.name} value={def.name}>
                              {def.description ? `${def.name} — ${def.description}` : def.name}
                            </option>
                          ))}
                          {configDraft.agent !== ''
                            && !enabledAgentDefinitions.some((def) => def.name === configDraft.agent) && (
                            <option value={configDraft.agent}>{configDraft.agent}</option>
                          )}
                        </select>
                      </label>
                      {configError && (
                        <p className="side-card-empty team-error team-member-error" role="alert">
                          {configError}
                        </p>
                      )}
                      <div className="team-form-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => void commitMemberConfig(s)}
                        >
                          {t('team.save')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={closeMemberPanels}
                        >
                          {t('team.cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                  {panel?.memberId === s.id && panel.kind === 'permission' && (
                    <div className="team-member-panel team-permission-form">
                      <label className="team-field">
                        <span>{t('team.permission.panelLabel', { name })}</span>
                        <select
                          className="input"
                          value={permModeDraft}
                          disabled={busy}
                          onChange={(e) => setPermModeDraft(e.target.value as TeamMemberPermissionMode)}
                        >
                          {TEAM_MEMBER_PERMISSION_MODES.map((mode) => (
                            <option key={mode} value={mode}>{permissionModeLabel(mode, tCommon)}</option>
                          ))}
                        </select>
                      </label>
                      <p className="side-card-empty">
                        {t('team.permission.panelHint', {
                          mode: permissionModeLabel(canonicalMemberMode(s.permissionMode), tCommon),
                        })}
                      </p>
                      {permModeError && (
                        <p className="side-card-empty team-error team-member-error" role="alert">
                          {permModeError}
                        </p>
                      )}
                      <div className="team-form-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => void commitPermissionMode(s)}
                        >
                          {t('team.permission.confirm')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={closeMemberPanels}
                        >
                          {t('team.cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                  {panel?.memberId === s.id && panel.kind === 'shutdown' && (
                    <div className="team-member-panel team-member-shutdown-form">
                      <label className="team-field">
                        <span>{t('team.shutdown.reasonLabel')}</span>
                        <input
                          className="input"
                          value={shutdownReason}
                          placeholder={t('team.shutdown.reasonPlaceholder')}
                          disabled={busy}
                          maxLength={TEAM_SHUTDOWN_REASON_MAX}
                          onChange={(e) => setShutdownReason(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                              e.preventDefault()
                              void submitShutdownRequest(s)
                            } else if (e.key === 'Escape') {
                              e.preventDefault()
                              closeMemberPanels()
                            }
                          }}
                        />
                      </label>
                      {shutdownError && (
                        <p className="side-card-empty team-error team-member-error" role="alert">
                          {shutdownError}
                        </p>
                      )}
                      <div className="team-form-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => void submitShutdownRequest(s)}
                        >
                          {t('team.shutdown.confirm')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={closeMemberPanels}
                        >
                          {t('team.cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                  {panel?.memberId === s.id && panel.kind === 'remove' && (
                    <div className="team-member-panel team-member-remove-confirm">
                      <p className="side-card-empty">{t('team.memberRemoveConfirm', { name })}</p>
                      <p className="side-card-empty">{t('team.memberRemoveHint')}</p>
                      <div className="team-form-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => void removeMember(s)}
                        >
                          {t('team.memberRemoveConfirmAction')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={closeMemberPanels}
                        >
                          {t('team.cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </SideCard>

      <TeamWorktreesCard rootId={rootId} enabled={snapshot?.enabled ?? false} sessions={sessions} />

      <SideCard
        title={t('team.tasks')}
        aside={snapshot ? String(taskList.length) : undefined}
        count
        action={canWrite ? (
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={newTaskOpen}
            onClick={() => { setNewTaskOpen((open) => !open); setTaskError(null) }}
          >
            {t('team.newTask')}
          </button>
        ) : undefined}
      >
        {taskError && <p className="side-card-empty team-error" role="alert">{taskError}</p>}
        {snapshot && !canWrite && <p className="side-card-empty">{t('team.readonlyNotice')}</p>}
        {canWrite && newTaskOpen && (
          <div className="team-form team-task-create">
            <TaskDraftFields
              t={t}
              draft={newTask}
              disabled={taskBusy !== null}
              onChange={setNewTask}
              depCandidates={taskList}
              writeScopesLabel={writeScopesLabel}
              ownerField={(
                <>
                  <label className="team-field">
                    <span>{t('team.taskOwner')}</span>
                    <select
                      className="select"
                      value={newTaskOwner}
                      disabled={taskBusy !== null}
                      onChange={(e) => setNewTaskOwner(e.target.value)}
                    >
                      <option value="">{t('team.taskUnassigned')}</option>
                      {ownerNames.map((name) => <option key={name} value={name}>{name}</option>)}
                    </select>
                  </label>
                  {newTaskOwner !== '' && newTaskOwner !== TEAM_LEAD_NAME && (
                    newTaskUnavailable !== null ? (
                      <label className="team-check-row">
                        <Checkbox disabled />
                        <span>{unavailableText(newTaskOwner, newTaskUnavailable)}</span>
                      </label>
                    ) : (
                      <label className="team-check-row">
                        <Checkbox
                          checked={newTaskNotify}
                          disabled={taskBusy !== null}
                          onChange={(e) => setNewTaskNotify(e.target.checked)}
                        />
                        <span>{t('team.notifyOwner', { owner: newTaskOwner })}</span>
                      </label>
                    )
                  )}
                </>
              )}
            />
            <div className="team-form-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={taskBusy !== null || newTask.subject.trim() === ''}
                onClick={() => void createTask()}
              >
                {newTaskNotifyActive ? t('team.createAndNotify') : t('team.createTask')}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={taskBusy !== null}
                onClick={() => {
                  setNewTaskOpen(false)
                  setNewTask(EMPTY_TASK_DRAFT())
                  setNewTaskOwner('')
                  setNewTaskNotify(true)
                }}
              >
                {t('team.cancel')}
              </button>
            </div>
          </div>
        )}
        {snapshot && taskList.length > 0 && (
          <div className="team-filter-row">
            {statusFilterDefs.map((filterDef) => (
              <button
                key={filterDef.value}
                type="button"
                className={`team-filter-chip${activeFilter === filterDef.value ? ' on' : ''}`}
                aria-pressed={activeFilter === filterDef.value}
                onClick={() => setTaskFilter(filterDef.value)}
              >
                <span>{filterDef.label}</span>
                <span className="team-filter-count">{filterDef.count}</span>
              </button>
            ))}
            <select
              className="select team-owner-filter"
              aria-label={t('team.filterOwner')}
              value={ownerFilter}
              onChange={(e) => setOwnerFilter(e.target.value)}
            >
              <option value="all">{t('team.filterAllOwners')}</option>
              <option value="none">{t('team.taskUnassigned')}</option>
              {ownerNames.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </div>
        )}
        {renderTaskBoard()}
      </SideCard>

      <SideCard
        title={t('team.messages')}
        aside={snapshot ? String(messages.length) : undefined}
        count
        action={attention.unread > 0 ? (
          <button type="button" className="team-text-btn" onClick={markAllRead}>
            {t('team.markAllRead')}
          </button>
        ) : undefined}
      >
        {messageError && <p className="side-card-empty team-error" role="alert">{messageError}</p>}
        {snapshot && !canWrite && <p className="side-card-empty">{t('team.readonlyNotice')}</p>}
        {messages.length === 0 ? (
          <p className="side-card-empty">{t('team.noMessages')}</p>
        ) : (
          <>
            {filteredMessages.length > visibleMessages.length && (
              <p className="side-card-empty">
                {t('team.messagesTruncated', { shown: visibleMessages.length, total: filteredMessages.length })}
              </p>
            )}
            <div className="team-filter-row">
              {messageFilterDefs.map((def) => (
                <button
                  key={def.value}
                  type="button"
                  className={`team-filter-chip${messageFilter === def.value ? ' on' : ''}`}
                  aria-pressed={messageFilter === def.value}
                  onClick={() => setMessageFilter(def.value)}
                >
                  <span>{def.label}</span>
                </button>
              ))}
            </div>
            {visibleMessages.length === 0 ? (
              <p className="side-card-empty">{t('team.noMatchingMessages')}</p>
            ) : (
              <ul className="side-list">
                {visibleMessages.map((message) => {
                  const unread = isUnreadMessage(message)
                  const isNotice = message.kind === 'notice'
                  const expanded = Boolean(expandedMessages[message.seq])
                  return (
                    <li
                      key={message.seq}
                      className={`side-list-row team-message-row${unread ? ' unread' : ''}`}
                    >
                      <div className="team-message-meta">
                        {unread && <span className="team-message-unread-dot" aria-hidden="true" />}
                        {unread && <span className="sr-only">{t('team.messageUnread')}</span>}
                        <span className="team-message-peers">
                          {t('team.messageFromTo', { from: message.from, to: message.to })}
                        </span>
                        <span className={`team-message-kind${isNotice ? ' notice' : ''}`}>
                          {TeamMessageKindLabel(t, message.kind)}
                        </span>
                        <span className="team-message-time">{formatTeamMessageTime(message.createdAt)}</span>
                      </div>
                      <TeamMessageBody
                        text={message.text}
                        notice={isNotice}
                        expanded={expanded}
                        expandLabel={isNotice ? t('team.messageShowMore') : t('team.messageShowAll')}
                        collapseLabel={t('team.messageCollapse')}
                        onToggle={() => setExpandedMessages((prev) => ({ ...prev, [message.seq]: !prev[message.seq] }))}
                      />
                      {message.delivered === false && (
                        <div className="team-message-error">
                          {message.error
                            ? t('team.deliveryFailed', { error: message.error })
                            : t('team.deliveryFailedUnknown')}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </>
        )}
        {canWrite && messageTargets.length > 0 && (
          <div className="team-form team-message-form">
            <div className="team-form-row">
              <select
                className="select"
                aria-label={t('team.messageTarget')}
                value={effectiveMessageTarget}
                onChange={(e) => setMessageTarget(e.target.value)}
              >
                {messageTargets.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
              <textarea
                className="input team-message-input"
                aria-label={t('team.messageInput')}
                rows={1}
                value={messageText}
                onChange={(e) => setMessageText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void sendMessage()
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={messageBusy || messageText.trim() === ''}
                onClick={() => void sendMessage()}
              >
                {t('team.sendMessage')}
              </button>
            </div>
            <label className="team-check-row">
              <Checkbox
                checked={messageSteer}
                disabled={messageBusy}
                onChange={(e) => setMessageSteer(e.target.checked)}
              />
              <span>{t('team.messageSteer')}</span>
            </label>
            <p className="side-card-empty">{t('team.messageSteerHint')}</p>
          </div>
        )}
      </SideCard>

      {memberMenu && memberMenuSession && (
        <ContextMenu
          x={memberMenu.x}
          y={memberMenu.y}
          placement="below"
          align="end"
          items={buildMemberMenuItems(memberMenuSession)}
          onClose={() => {
            setMemberMenu(null)
          }}
          triggerRef={menuTriggerRef}
          autoFocus
          nonPrimary="close"
        />
      )}

      {canWrite && taskMenu && taskMenuTask && (
        <ContextMenu
          x={taskMenu.x}
          y={taskMenu.y}
          placement="below"
          align="end"
          items={buildTaskMenuItems(taskMenuTask)}
          onClose={() => {
            setTaskMenu(null)
          }}
          triggerRef={taskMenuTriggerRef}
          autoFocus
          nonPrimary="close"
        />
      )}
    </div>
  )
}
