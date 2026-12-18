// Agent Team side-panel page: Team mode switch, member roster (joined from the
// global session list), shared task board (with user writes acting as the
// lead), and team message log with a composer.
//
// The snapshot comes from the host-level TeamStore over the `team-subscribe`
// WS channel (seeded with one complete `team-snapshot`, then one full snapshot
// per mutation) with a REST seed on mount. Members are NOT part of the
// snapshot: they are derived from SessionInfo.team on the sessions prop.

import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import type { SessionInfo } from '../types'
import {
  TEAM_LEAD_NAME,
  isValidTeamMemberName,
  type TeamMessage,
  type TeamSnapshot,
  type TeamTask,
  type TeamTaskCreateInput,
  type TeamTaskStatus,
  type TeamTaskUpdateInput,
} from '../../shared/team'
import { useWsHub } from '../hooks/useWsHub'
import { api } from '../hooks/useApi'
import { useT, type TFunction } from '../i18n/useT'
import { useToast } from '../hooks/useToast'
import { statusLabel } from '../utils/session-status'
import { SideCard } from './SideCard'
import { TeamApprovalsCard } from './TeamApprovalsCard'
import { ContextMenu, type ContextMenuItem } from '../components/ContextMenu'
import {
  preferTeamSnapshot,
  teamMemberDisplayName,
  teamMessageMaxSeq,
  useOptionalTeamAttentionStore,
  useTeamAttention,
} from '../team/team-attention'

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
    case 'completed':
      return t('team.taskStatus.completed')
    case 'cancelled':
      return t('team.taskStatus.cancelled')
  }
}

function TeamMessageKindLabel(t: TFunction<'chat'>, kind: TeamSnapshot['messages'][number]['kind']): string {
  switch (kind) {
    case 'message':
      return t('team.messageKind.message')
    case 'notice':
      return t('team.messageKind.notice')
  }
}

function parseScopes(raw: string): string[] {
  return raw.split(/[,\n]/).map((scope) => scope.trim()).filter((scope) => scope !== '')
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

/** Incomplete dependencies of a task (missing / deleted / not completed). */
function openBlockers(task: TeamTask, tasks: readonly TeamTask[]): string[] {
  if (task.blockedBy.length === 0) return []
  const byId = new Map(tasks.map((candidate) => [candidate.id, candidate] as const))
  return task.blockedBy.filter((depId) => {
    const dep = byId.get(depId)
    return !dep || dep.deletedAt !== undefined || dep.status !== 'completed'
  })
}

function writeErrorMessage(t: TFunction<'chat'>, err: unknown): string {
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
    default:
      return t('team.error.generic', { error: detail })
  }
}

interface TaskDraft {
  subject: string
  description: string
  blockedBy: string[]
  writeScopes: string
}

const EMPTY_TASK_DRAFT = (): TaskDraft => ({ subject: '', description: '', blockedBy: [], writeScopes: '' })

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
      {depCandidates.length > 0 && (
        <div className="team-field">
          <span>{t('team.taskBlockedBy')}</span>
          <div className="team-dep-list">
            {depCandidates.map((other) => (
              <label key={other.id} className="team-dep-item">
                <input
                  type="checkbox"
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
  const [taskFilter, setTaskFilter] = useState<TaskFilter>('all')
  const [ownerFilter, setOwnerFilter] = useState('all')
  const [showDone, setShowDone] = useState(false)
  const [messageError, setMessageError] = useState<string | null>(null)
  const [messageBusy, setMessageBusy] = useState(false)
  const [messageTarget, setMessageTarget] = useState('')
  const [messageText, setMessageText] = useState('')
  const [memberMenu, setMemberMenu] = useState<{ sessionId: string; x: number; y: number } | null>(null)
  const [removeConfirmId, setRemoveConfirmId] = useState<string | null>(null)
  const [memberBusyId, setMemberBusyId] = useState<string | null>(null)
  const [memberError, setMemberError] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    let active = true

    const off = hub.addListener((frame) => {
      if (!active) return
      if (frame.kind !== 'team-snapshot' || frame.rootId !== rootId) return
      const { kind: _kind, ...snap } = frame
      setSnapshot((prev) => preferTeamSnapshot(prev, snap))
    })
    const release = hub.subscribeTeam(rootId)
    void api.get<TeamSnapshot>(`/sessions/${encodeURIComponent(session.id)}/team`)
      .then((snap) => {
        if (!active) return
        setSnapshot((prev) => preferTeamSnapshot(prev, snap))
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : String(err))
      })

    return () => {
      active = false
      off()
      release()
    }
  }, [hub, rootId, session.id])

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
    } catch (err) {
      setError(t('team.toggleFailed', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setToggling(false)
    }
  }

  const setWriteScopesMode = async (mode: TeamSnapshot['writeScopesMode']) => {
    if (!snapshot || settingsBusy) return
    setSettingsBusy(true)
    setError(null)
    try {
      const res = await api.patch<{ team: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(session.id)}/team/settings`,
        { writeScopesMode: mode },
      )
      setSnapshot((prev) => preferTeamSnapshot(prev, res.team))
    } catch (err) {
      setError(writeErrorMessage(t, err))
    } finally {
      setSettingsBusy(false)
    }
  }

  const members = useMemo(
    () =>
      sessions
        .filter((s) => s.team?.role === 'member' && s.team.rootId === rootId)
        .sort((a, b) => (a.team?.name ?? '').localeCompare(b.team?.name ?? '')),
    [sessions, rootId],
  )
  const lead = sessions.find((s) => s.id === rootId) ?? (session.id === rootId ? session : undefined)
  const roster = lead ? [lead, ...members] : members
  const messages = snapshot?.messages ?? []
  const shownMessages = messages.slice(-MESSAGES_SHOWN).reverse()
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
      const description = newTask.description.trim()
      const body: TeamTaskCreateInput = {
        subject,
        ...(description !== '' ? { description: newTask.description } : {}),
        ...(newTaskOwner !== '' ? { owner: newTaskOwner } : {}),
        ...(newTask.blockedBy.length > 0 ? { blockedBy: newTask.blockedBy } : {}),
        ...(scopes.length > 0 ? { writeScopes: scopes } : {}),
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
    setEditingTaskId(task.id)
    setEditDraft({
      subject: task.subject,
      description: task.description,
      blockedBy: [...task.blockedBy],
      writeScopes: task.writeScopes.join('\n'),
    })
    setEditOwner(task.owner ?? '')
    setEditNotify(true)
  }

  const saveTaskEdit = async (task: TeamTask) => {
    if (!editDraft) return
    const subject = editDraft.subject.trim()
    if (!subject) return
    const scopes = parseScopes(editDraft.writeScopes)
    const detailsChanged = subject !== task.subject
      || editDraft.description !== task.description
      || !sameScopes(scopes, task.writeScopes)
    const depsChanged = !sameDepSet(editDraft.blockedBy, task.blockedBy)
    const ownerChanged = editOwner !== (task.owner ?? '')
    if (!detailsChanged && !depsChanged && !ownerChanged) {
      closeTaskEditor()
      return
    }
    let current = task
    if (detailsChanged) {
      const updated = await updateTask(task, {
        action: 'edit',
        subject,
        description: editDraft.description,
        writeScopes: scopes,
      })
      if (!updated) return
      current = updated
    }
    if (depsChanged) {
      const updated = await updateTask(current, {
        action: 'set_dependencies',
        blockedBy: editDraft.blockedBy,
      })
      if (!updated) return
      current = updated
    }
    let notifiedOwner: string | null = null
    if (ownerChanged) {
      const updated = await updateTask(current, {
        action: 'reassign',
        owner: editOwner === '' ? null : editOwner,
      })
      if (!updated) return
      current = updated
      if (editNotify && notifyActive(editOwner, true)) notifiedOwner = editOwner
    }
    closeTaskEditor()
    if (notifiedOwner !== null) {
      const noticeError = await sendAssignmentNotice(current, notifiedOwner)
      if (noticeError !== null) {
        setTaskError(t('team.notifyFailedEdit', { id: current.id, name: notifiedOwner, error: noticeError }))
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

  const handleDeleteTask = (task: TeamTask) => {
    if (deleteConfirmId !== task.id) {
      setDeleteConfirmId(task.id)
      return
    }
    setDeleteConfirmId(null)
    void updateTask(task, { action: 'delete' }).then((updated) => {
      if (!updated) return
      closeTaskEditor()
    })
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
        { to, text },
      )
      mergeTeam(res.team)
      setMessageText('')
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

  const removeMember = async (member: SessionInfo) => {
    if (memberBusyId !== null) return
    setMemberBusyId(member.id)
    setMemberError(null)
    try {
      await api.delete(`/sessions/${encodeURIComponent(member.id)}`)
    } catch (err) {
      const message = writeErrorMessage(t, err)
      setMemberError(message)
      toast.error(message)
    } finally {
      setMemberBusyId(null)
    }
  }

  const startRename = (member: SessionInfo) => {
    setRenamingId(member.id)
    setRenameDraft(member.team?.name ?? member.title ?? '')
    setRenameError(null)
    setMemberError(null)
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
      setRenamingId(null)
      setRenameError(null)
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
      setRenamingId(null)
      setRenameDraft('')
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
      setRemoveConfirmId(null)
      return
    }
    const rect = event.currentTarget.getBoundingClientRect()
    menuTriggerRef.current = event.currentTarget
    setRemoveConfirmId(null)
    setRenamingId(null)
    setRenameError(null)
    setMemberMenu({ sessionId: member.id, x: rect.right, y: rect.bottom + 4 })
  }

  const memberMenuSession = memberMenu ? sessions.find((s) => s.id === memberMenu.sessionId) ?? null : null

  const buildMemberMenuItems = (member: SessionInfo): ContextMenuItem[] => {
    const items: ContextMenuItem[] = []
    const close = () => {
      setMemberMenu(null)
      setRemoveConfirmId(null)
    }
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
      onClick: canWrite ? () => { close(); startRename(member) } : undefined,
    })
    items.push({ label: '' })
    items.push({
      label: t('team.memberRemove'),
      danger: true,
      onClick: () => setRemoveConfirmId(member.id),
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
    completed: ownerPool.filter((task) => task.status === 'completed').length,
    cancelled: ownerPool.filter((task) => task.status === 'cancelled').length,
  }
  const statusFilterDefs: Array<{ value: TaskFilter; label: string; count: number }> = [
    { value: 'all', label: t('team.filterAll'), count: counts.all },
    { value: 'pending', label: t('team.taskStatus.pending'), count: counts.pending },
    { value: 'in_progress', label: t('team.taskStatus.inProgress'), count: counts.in_progress },
    { value: 'completed', label: t('team.taskStatus.completed'), count: counts.completed },
    ...(counts.cancelled > 0
      ? [{ value: 'cancelled' as const, label: t('team.taskStatus.cancelled'), count: counts.cancelled }]
      : []),
  ]
  const activeFilter: TaskFilter = taskFilter === 'cancelled' && counts.cancelled === 0 ? 'all' : taskFilter

  const activeVisible = taskList.filter(
    (task) => (task.status === 'pending' || task.status === 'in_progress') && matchesOwner(task),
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
    const blockers = openBlockers(task, taskList)
    const editOwnerChanged = editOwner !== (task.owner ?? '')
    const editUnavailable = editOwner !== '' && editOwner !== TEAM_LEAD_NAME
      ? notifyUnavailableReason(editOwner)
      : null
    return (
      <li key={task.id} className="side-list-row team-task-row team-task-item">
        <div
          className="team-task-main"
          title={task.description ? `${task.subject}\n${task.description}` : task.subject}
        >
          <span className="side-list-text">{task.subject}</span>
          <span className="side-list-num">{taskMetaText(task)}</span>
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
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={taskBusy !== null}
                  onClick={() => void runTaskAction(task, { action: 'complete' })}
                >
                  {t('team.taskComplete')}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={taskBusy !== null}
                  onClick={() => void runTaskAction(task, { action: 'release' })}
                >
                  {t('team.taskRelease')}
                </button>
              </>
            )}
            {(task.status === 'completed' || task.status === 'cancelled') && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={taskBusy !== null}
                onClick={() => void runTaskAction(task, { action: 'reopen' })}
              >
                {t('team.taskReopen')}
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm team-task-edit"
              aria-label={t('team.taskEdit')}
              title={t('team.taskEdit')}
              disabled={taskBusy !== null}
              onClick={() => startTaskEdit(task)}
            >
              {t('team.taskEdit')}
            </button>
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
                      disabled={busy}
                      onChange={(e) => setEditOwner(e.target.value)}
                    >
                      <option value="">{t('team.taskUnassigned')}</option>
                      {ownerNames.map((name) => <option key={name} value={name}>{name}</option>)}
                    </select>
                  </label>
                  {editOwnerChanged && editOwner !== '' && editOwner !== TEAM_LEAD_NAME && (
                    editUnavailable !== null ? (
                      <label className="team-check-row">
                        <input type="checkbox" disabled />
                        <span>{unavailableText(editOwner, editUnavailable)}</span>
                      </label>
                    ) : (
                      <label className="team-check-row">
                        <input
                          type="checkbox"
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
              {(task.status === 'pending' || task.status === 'in_progress') && (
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

      <SideCard
        title={t('team.modeLabel')}
        aside={snapshot ? (snapshot.enabled ? t('team.modeOn') : t('team.modeOff')) : undefined}
      >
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
            <p className="side-card-empty">{t('team.intro')}</p>
            {!isMember && (
              <div className="team-mode-row">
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
              </div>
            )}
            {!isMember && snapshot.enabled && (
              <>
                <label className="team-check-row">
                  <input
                    type="checkbox"
                    checked={snapshot.writeScopesMode === 'enforced'}
                    disabled={settingsBusy || Boolean(snapshot.failure)}
                    onChange={(e) => void setWriteScopesMode(e.target.checked ? 'enforced' : 'advisory')}
                  />
                  <span>{t('team.writeScopesEnforced')}</span>
                </label>
                <p className="side-card-empty">{t('team.writeScopesEnforcedHint')}</p>
              </>
            )}
          </>
        )}
      </SideCard>

      <TeamApprovalsCard rootId={rootId} sessions={sessions} onSelectSession={onSelectSession} />

      <SideCard title={t('team.members')} aside={String(roster.length)} count>
        {memberError && <p className="side-card-empty team-error" role="alert">{memberError}</p>}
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
              const busy = memberBusyId === s.id
              if (renamingId === s.id) {
                return (
                  <li key={s.id} className="team-member-item">
                    <div className="team-member-rename">
                      <input
                        className="input"
                        aria-label={t('team.memberRenameLabel')}
                        value={renameDraft}
                        disabled={busy}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void commitRename(s)
                          } else if (e.key === 'Escape') {
                            e.preventDefault()
                            setRenamingId(null)
                            setRenameError(null)
                          }
                        }}
                      />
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
                        onClick={() => { setRenamingId(null); setRenameError(null) }}
                      >
                        {t('team.cancel')}
                      </button>
                    </div>
                    {renameError && <p className="side-card-empty team-error team-member-error" role="alert">{renameError}</p>}
                  </li>
                )
              }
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
                      <span className="side-list-num">
                        {s.team?.role === 'lead' ? t('team.roleLead') : t('team.roleMember')} · {status}
                      </span>
                    </button>
                    {isMemberRow && (
                      <button
                        type="button"
                        className="team-member-menu-btn"
                        aria-label={t('team.memberActions', { name })}
                        title={t('team.memberActions', { name })}
                        aria-haspopup="menu"
                        disabled={busy}
                        onClick={(e) => openMemberMenu(e, s)}
                      >
                        ⋯
                      </button>
                    )}
                  </div>
                  {removeConfirmId === s.id && (
                    <div className="team-member-remove-confirm">
                      <p className="side-card-empty">{t('team.memberRemoveConfirm', { name })}</p>
                      <p className="side-card-empty">{t('team.memberRemoveHint')}</p>
                      <div className="team-form-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busy}
                          onClick={() => { setRemoveConfirmId(null); void removeMember(s) }}
                        >
                          {t('team.memberRemoveConfirmAction')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={() => setRemoveConfirmId(null)}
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

      <SideCard title={t('team.tasks')} aside={snapshot ? String(taskList.length) : undefined} count>
        {taskError && <p className="side-card-empty team-error" role="alert">{taskError}</p>}
        {snapshot && !canWrite && <p className="side-card-empty">{t('team.readonlyNotice')}</p>}
        {canWrite && (
          <div className="team-form team-task-create">
            {!newTaskOpen ? (
              <div className="team-form-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => { setNewTaskOpen(true); setTaskError(null) }}
                >
                  {t('team.newTask')}
                </button>
              </div>
            ) : (
              <>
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
                            <input type="checkbox" disabled />
                            <span>{unavailableText(newTaskOwner, newTaskUnavailable)}</span>
                          </label>
                        ) : (
                          <label className="team-check-row">
                            <input
                              type="checkbox"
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
              </>
            )}
          </div>
        )}
        {snapshot && taskList.length > 0 && (
          <div className="team-task-filters">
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

      <SideCard title={t('team.messages')} aside={snapshot ? String(messages.length) : undefined} count>
        {messageError && <p className="side-card-empty team-error" role="alert">{messageError}</p>}
        {snapshot && !canWrite && <p className="side-card-empty">{t('team.readonlyNotice')}</p>}
        {attention.unread > 0 && (
          <div className="team-messages-actions">
            <button type="button" className="btn btn-sm" onClick={markAllRead}>
              {t('team.markAllRead')}
            </button>
          </div>
        )}
        {shownMessages.length === 0 ? (
          <p className="side-card-empty">{t('team.noMessages')}</p>
        ) : (
          <>
            {messages.length > shownMessages.length && (
              <p className="side-card-empty">
                {t('team.messagesTruncated', { shown: shownMessages.length, total: messages.length })}
              </p>
            )}
            <ul className="side-list">
              {shownMessages.map((message) => (
                <li key={message.seq} className="side-list-row team-message-row">
                  <div className="team-message-meta">
                    <span>{t('team.messageFromTo', { from: message.from, to: message.to })}</span>
                    <span>{TeamMessageKindLabel(t, message.kind)}</span>
                  </div>
                  <div className="team-message-text">{message.text}</div>
                  {message.delivered === false && (
                    <div className="team-message-error">
                      {message.error
                        ? t('team.deliveryFailed', { error: message.error })
                        : t('team.deliveryFailedUnknown')}
                    </div>
                  )}
                </li>
              ))}
            </ul>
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
              <input
                className="input"
                aria-label={t('team.messageInput')}
                value={messageText}
                onChange={(e) => setMessageText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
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
    </div>
  )
}
