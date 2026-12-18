// Agent Team side-panel page: Team mode switch, member roster (joined from
// the global session list), shared task board (with user writes acting as the
// lead), and team message log with a composer.
//
// The snapshot comes from the host-level TeamStore over the `team-subscribe`
// WS channel (seeded with one complete `team-snapshot`, then one full snapshot
// per mutation) with a REST seed on mount. Members are NOT part of the
// snapshot: they are derived from SessionInfo.team on the sessions prop.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { SessionInfo } from '../types'
import {
  TEAM_LEAD_NAME,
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
import { statusLabel } from '../utils/session-status'
import { SideCard } from './SideCard'
import { TeamApprovalsCard } from './TeamApprovalsCard'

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

/** Keep the newer complete snapshot. A failure snapshot has no stored rev
 *  (0 on a corrupt file), so failure/repair transitions always win over the
 *  numeric guard; otherwise a regressing snapshot is dropped. An empty rev-0
 *  snapshot is a cleared/absent store (e.g. the root was deleted by another
 *  host, or the team was recreated with a fresh rev counter) — accept it as
 *  the new baseline so later snapshots start cleanly. */
function preferSnapshot(prev: TeamSnapshot | null, next: TeamSnapshot): TeamSnapshot {
  if (!prev) return next
  if (Boolean(next.failure) !== Boolean(prev.failure)) return next
  if (!next.failure && next.rev === 0 && next.tasks.length === 0 && next.messages.length === 0) return next
  return prev.rev > next.rev ? prev : next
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

/** Shared create/edit task fields (subject, description, owner slot, write
 *  scopes, dependency checkboxes). */
function TaskDraftFields({
  t,
  draft,
  onChange,
  depCandidates,
  ownerField,
}: {
  t: TFunction<'chat'>
  draft: TaskDraft
  onChange: (update: (prev: TaskDraft) => TaskDraft) => void
  depCandidates: TeamTask[]
  ownerField: ReactNode
}) {
  return (
    <>
      <label className="team-field">
        <span>{t('team.taskSubject')}</span>
        <input
          className="input"
          value={draft.subject}
          onChange={(e) => onChange((prev) => ({ ...prev, subject: e.target.value }))}
        />
      </label>
      <label className="team-field">
        <span>{t('team.taskDescription')}</span>
        <textarea
          className="textarea"
          rows={2}
          value={draft.description}
          onChange={(e) => onChange((prev) => ({ ...prev, description: e.target.value }))}
        />
      </label>
      {ownerField}
      <label className="team-field">
        <span>{t('team.taskWriteScopes')}</span>
        <textarea
          className="textarea"
          rows={2}
          value={draft.writeScopes}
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
  const hub = useWsHub()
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
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState<TaskDraft | null>(null)
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)
  const [messageError, setMessageError] = useState<string | null>(null)
  const [messageBusy, setMessageBusy] = useState(false)
  const [messageTarget, setMessageTarget] = useState(TEAM_LEAD_NAME)
  const [messageText, setMessageText] = useState('')

  useEffect(() => {
    let active = true

    const off = hub.addListener((frame) => {
      if (!active) return
      if (frame.kind !== 'team-snapshot' || frame.rootId !== rootId) return
      const { kind: _kind, ...snap } = frame
      setSnapshot((prev) => preferSnapshot(prev, snap))
    })
    const release = hub.subscribeTeam(rootId)
    void api.get<TeamSnapshot>(`/sessions/${encodeURIComponent(session.id)}/team`)
      .then((snap) => {
        if (!active) return
        setSnapshot((prev) => preferSnapshot(prev, snap))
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

  const toggleTeamMode = async () => {
    if (!snapshot || toggling) return
    setToggling(true)
    setError(null)
    try {
      const res = await api.post<{ session: SessionInfo; team: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(session.id)}/team-mode`,
        { enabled: !snapshot.enabled },
      )
      setSnapshot((prev) => preferSnapshot(prev, res.team))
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
      setSnapshot((prev) => preferSnapshot(prev, res.team))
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
  const ownerNames = [
    TEAM_LEAD_NAME,
    ...members.map((member) => member.team?.name).filter((name): name is string => Boolean(name)),
  ]

  const mergeTeam = (team: TeamSnapshot) => {
    setSnapshot((prev) => preferSnapshot(prev, team))
  }

  const refreshSnapshot = async (): Promise<string | null> => {
    try {
      const snap = await api.get<TeamSnapshot>(`/sessions/${encodeURIComponent(session.id)}/team`)
      setSnapshot((prev) => preferSnapshot(prev, snap))
      return null
    } catch (err) {
      return t('team.error.refreshFailed', { error: err instanceof Error ? err.message : String(err) })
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
      setNewTask(EMPTY_TASK_DRAFT())
      setNewTaskOwner('')
      setNewTaskOpen(false)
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

  const toggleTaskEditor = (task: TeamTask) => {
    setTaskError(null)
    setDeleteConfirmId(null)
    if (editingTaskId === task.id) {
      setEditingTaskId(null)
      setEditDraft(null)
      return
    }
    setEditingTaskId(task.id)
    setEditDraft({
      subject: task.subject,
      description: task.description,
      blockedBy: [...task.blockedBy],
      writeScopes: task.writeScopes.join('\n'),
    })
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
    if (!detailsChanged && !depsChanged) {
      setEditingTaskId(null)
      setEditDraft(null)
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
    }
    setEditingTaskId(null)
    setEditDraft(null)
    setDeleteConfirmId(null)
  }

  const runTaskAction = async (
    task: TeamTask,
    patch: Omit<TeamTaskUpdateInput, 'taskId' | 'expectedRevision'>,
  ) => {
    setDeleteConfirmId(null)
    await updateTask(task, patch)
  }

  const handleDeleteTask = (task: TeamTask) => {
    if (deleteConfirmId !== task.id) {
      setDeleteConfirmId(task.id)
      return
    }
    setDeleteConfirmId(null)
    void updateTask(task, { action: 'delete' }).then((updated) => {
      if (!updated) return
      setEditingTaskId(null)
      setEditDraft(null)
    })
  }

  const reassignTask = (task: TeamTask, owner: string) => {
    void updateTask(task, { action: 'reassign', owner: owner === '' ? null : owner })
  }

  const sendMessage = async () => {
    if (!snapshot || messageBusy) return
    const text = messageText.trim()
    if (!text) return
    setMessageBusy(true)
    setMessageError(null)
    try {
      const res = await api.post<{ message: TeamMessage; team: TeamSnapshot }>(
        `/sessions/${encodeURIComponent(session.id)}/team/messages`,
        { to: messageTarget, text },
      )
      mergeTeam(res.team)
      setMessageText('')
    } catch (err) {
      setMessageError(writeErrorMessage(t, err))
    } finally {
      setMessageBusy(false)
    }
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
        {roster.length === 0 ? (
          <p className="side-card-empty">{t('team.noMembers')}</p>
        ) : (
          <ul className="side-list">
            {roster.map((s) => {
              const name = s.team?.name ?? s.title ?? s.id.slice(0, 8)
              const pending = s.pendingPermissionCount ?? 0
              const status = statusLabel(s, tStatus)
              const branch = s.worktree?.branch ?? s.activeWorktree?.branch
              return (
                <li key={s.id}>
                  <button
                    type="button"
                    className="side-list-row team-member-row"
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
                </li>
              )
            })}
          </ul>
        )}
      </SideCard>

      <SideCard title={t('team.tasks')} aside={snapshot ? String(snapshot.tasks.length) : undefined} count>
        {taskError && <p className="side-card-empty team-error" role="alert">{taskError}</p>}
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
                  onChange={setNewTask}
                  depCandidates={taskList}
                  ownerField={(
                    <label className="team-field">
                      <span>{t('team.taskOwner')}</span>
                      <select
                        className="select"
                        value={newTaskOwner}
                        onChange={(e) => setNewTaskOwner(e.target.value)}
                      >
                        <option value="">{t('team.taskUnassigned')}</option>
                        {ownerNames.map((name) => <option key={name} value={name}>{name}</option>)}
                      </select>
                    </label>
                  )}
                />
                <div className="team-form-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={taskBusy !== null || newTask.subject.trim() === ''}
                    onClick={() => void createTask()}
                  >
                    {t('team.createTask')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={taskBusy !== null}
                    onClick={() => {
                      setNewTaskOpen(false)
                      setNewTask(EMPTY_TASK_DRAFT())
                      setNewTaskOwner('')
                    }}
                  >
                    {t('team.cancel')}
                  </button>
                </div>
              </>
            )}
          </div>
        )}
        {!snapshot || snapshot.tasks.length === 0 ? (
          <p className="side-card-empty">{t('team.noTasks')}</p>
        ) : (
          <ul className="side-list">
            {snapshot.tasks.map((task) => {
              const editing = editingTaskId === task.id
              const depCandidates = snapshot.tasks.filter((other) => other.id !== task.id)
              const busy = taskBusy === task.id
              return (
                <li key={task.id} className="side-list-row team-task-row team-task-item">
                  <div
                    className="team-task-main"
                    title={task.description ? `${task.subject}\n${task.description}` : task.subject}
                  >
                    <span className="side-list-text">{task.subject}</span>
                    <span className="side-list-num">
                      {task.id} · {taskStatusLabel(t, task.status)}
                      {task.owner ? ` · ${t('team.ownerLabel', { owner: task.owner })}` : ''}
                      {task.blockedBy.length > 0
                        ? ` · ${t.plural('team.blockedBy', task.blockedBy.length, { count: task.blockedBy.length })}`
                        : ''}
                    </span>
                  </div>
                  {canWrite && (
                    <div className="team-task-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => toggleTaskEditor(task)}
                      >
                        {editing ? t('team.cancel') : t('team.taskEdit')}
                      </button>
                    </div>
                  )}
                  {canWrite && editing && editDraft && (
                    <div className="team-form">
                      <TaskDraftFields
                        t={t}
                        draft={editDraft}
                        onChange={(update) => setEditDraft((prev) => (prev ? update(prev) : prev))}
                        depCandidates={depCandidates}
                        ownerField={(
                          <label className="team-field">
                            <span>{t('team.taskOwner')}</span>
                            <select
                              className="select"
                              value={task.owner ?? ''}
                              disabled={busy}
                              onChange={(e) => reassignTask(task, e.target.value)}
                            >
                              <option value="">{t('team.taskUnassigned')}</option>
                              {ownerNames.map((name) => <option key={name} value={name}>{name}</option>)}
                            </select>
                          </label>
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
                        {task.status === 'pending' && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busy}
                            onClick={() => void runTaskAction(task, { action: 'claim' })}
                          >
                            {t('team.taskClaim')}
                          </button>
                        )}
                        {task.status === 'in_progress' && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busy}
                            onClick={() => void runTaskAction(task, { action: 'release' })}
                          >
                            {t('team.taskRelease')}
                          </button>
                        )}
                        {(task.status === 'pending' || task.status === 'in_progress') && (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() => void runTaskAction(task, { action: 'complete' })}
                            >
                              {t('team.taskComplete')}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() => void runTaskAction(task, { action: 'cancel' })}
                            >
                              {t('team.taskCancelAction')}
                            </button>
                          </>
                        )}
                        {(task.status === 'completed' || task.status === 'cancelled') && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busy}
                            onClick={() => void runTaskAction(task, { action: 'reopen' })}
                          >
                            {t('team.taskReopen')}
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
            })}
          </ul>
        )}
      </SideCard>

      <SideCard title={t('team.messages')} aside={snapshot ? String(messages.length) : undefined} count>
        {messageError && <p className="side-card-empty team-error" role="alert">{messageError}</p>}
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
        {canWrite && (
          <div className="team-form team-message-form">
            <div className="team-form-row">
              <select
                className="select"
                aria-label={t('team.messageTarget')}
                value={messageTarget}
                onChange={(e) => setMessageTarget(e.target.value)}
              >
                {ownerNames.map((name) => <option key={name} value={name}>{name}</option>)}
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
    </div>
  )
}