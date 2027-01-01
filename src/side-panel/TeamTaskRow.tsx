// Presentational Team task row: identity/status meta, fold toggle, report and
// verification blocks, inline edit/delete/feedback forms. TeamPage owns state,
// mutations, fold overrides and menu coordinates; this file renders one task.

import type { Dispatch, ReactNode, SetStateAction } from 'react'
import type { TFunction } from '../i18n/useT'
import type { LocaleId } from '../../shared/i18n/locales'
import type { TeamTask, TeamTaskUpdateInput } from '../../shared/team'
import { TEAM_LEAD_NAME, deriveTeamTaskStale, teamTaskOpenBlockers } from '../../shared/team'
import { Checkbox } from '../components/ui/FormControls'
import { SessionStatusDot } from '../components/SessionStatusDot'
import {
  staleReasonLabel,
  teamTaskDotModifier,
} from './team-page-helpers'
import {
  TeamAvatar,
  TeamTaskCriteria,
  TeamTaskReport,
  TeamTaskVerification,
  TaskDraftFields,
  type TaskDraft,
} from './team-page-parts'

export interface TeamTaskRowProps {
  task: TeamTask
  taskList: TeamTask[]
  memberActivity: Map<string, boolean>
  now: number
  t: TFunction<'chat'>
  locale: LocaleId
  canWrite: boolean
  isMember: boolean
  taskBusy: string | null
  editingTaskId: string | null
  editDraft: TaskDraft | null
  editOwner: string
  editNotify: boolean
  deleteConfirmId: string | null
  feedbackTaskId: string | null
  feedbackDraft: string
  taskMenu: { taskId: string } | null
  ownerNames: string[]
  writeScopesLabel: string
  expanded: boolean
  onToggleExpanded: () => void
  notifyUnavailableReason: (ownerName: string) => 'sleeping' | 'terminated' | null
  unavailableText: (ownerName: string, reason: 'sleeping' | 'terminated') => string
  runTaskAction: (
    task: TeamTask,
    patch: Omit<TeamTaskUpdateInput, 'taskId' | 'expectedRevision'>,
  ) => Promise<void>
  acceptTask: (task: TeamTask) => void
  openFeedback: (task: TeamTask) => void
  closeFeedback: () => void
  submitRequestChanges: (task: TeamTask) => Promise<void>
  openTaskMenu: (event: React.MouseEvent<HTMLButtonElement>, task: TeamTask) => void
  confirmDeleteTask: (task: TeamTask) => void
  handleDeleteTask: (task: TeamTask) => void
  saveTaskEdit: (task: TeamTask) => Promise<void>
  closeTaskEditor: () => void
  setDeleteConfirmId: Dispatch<SetStateAction<string | null>>
  setEditDraft: Dispatch<SetStateAction<TaskDraft | null>>
  setEditOwner: Dispatch<SetStateAction<string>>
  setEditNotify: Dispatch<SetStateAction<boolean>>
  setFeedbackDraft: Dispatch<SetStateAction<string>>
}

export function TeamTaskRow(props: TeamTaskRowProps) {
  const {
    task, taskList, memberActivity, now, t, locale, canWrite, isMember,
    taskBusy, editingTaskId, editDraft, editOwner, editNotify, deleteConfirmId,
    feedbackTaskId, feedbackDraft, taskMenu, ownerNames, writeScopesLabel,
    expanded, onToggleExpanded, notifyUnavailableReason, unavailableText,
    runTaskAction, acceptTask, openFeedback, closeFeedback, submitRequestChanges,
    openTaskMenu, confirmDeleteTask, handleDeleteTask, saveTaskEdit,
    closeTaskEditor, setDeleteConfirmId, setEditDraft, setEditOwner,
    setEditNotify, setFeedbackDraft,
  } = props
  const renderTaskMeta = (task: TeamTask, blockers: readonly string[]): ReactNode[] => {
    const parts: ReactNode[] = []
    if (task.owner) {
      parts.push(
        <span key="owner" className="team-who">
          <TeamAvatar name={task.owner} size="sm" />
          <span className="team-who-name">{task.owner}</span>
        </span>,
      )
    } else {
      parts.push(<span key="owner">{t('team.taskUnassigned')}</span>)
    }
    if (task.status === 'pending_review') {
      parts.push(<span key="review" className="team-task-meta-warn">{t('team.taskStatus.pendingReview')}</span>)
    }
    if (task.status === 'cancelled') {
      parts.push(<span key="cancelled">{t('team.taskStatus.cancelled')}</span>)
    }
    if (task.status === 'pending' && blockers.length > 0) {
      parts.push(<span key="blocked">{t('team.taskWaitingOn', { ids: blockers.join(', ') })}</span>)
    }
    if (task.writeScopes.length > 0) {
      parts.push(
        <span key="scopes">
          {t.plural('team.taskScopeCount', task.writeScopes.length, { count: task.writeScopes.length })}
        </span>,
      )
    }
    return parts.flatMap((node, index) => (
      index === 0
        ? [node]
        : [<span key={`sep-${index}`} className="team-task-meta-sep" aria-hidden="true">·</span>, node]
    ))
  }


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
    const feedbackOpen = canVerify && feedbackTaskId === task.id
    const hasDetail = Boolean(
      (task.acceptanceCriteria !== undefined && task.acceptanceCriteria.length > 0)
      || report
      || verification
      || (canWrite && !editing && (done || canVerify)),
    )
    return (
      <li
        id={`team-task-${task.id}`}
        className={`side-list-row team-task-row team-task-item${done ? ' done' : ''}${expanded && hasDetail ? ' expanded' : ''}`}
      >
        <div className="team-task-top">
          <button
            type="button"
            className="team-task-toggle"
            aria-expanded={expanded && hasDetail}
            aria-label={t('team.taskToggleDetails', { subject: task.subject })}
            onClick={() => onToggleExpanded()}
          >
            <SessionStatusDot
              status={teamTaskDotModifier(task.status)}
              className="team-task-status"
              aria-hidden="true"
            />
            <span className="team-task-text">
              <span
                className="team-task-title"
                title={task.description ? `${task.subject}\n${task.description}` : task.subject}
              >
                {task.subject}
              </span>
              <span className="team-task-meta">{renderTaskMeta(task, blockers)}</span>
              {stale && (
                <span
                  className="team-stale-badge"
                  title={t('team.stale.title', { reason: staleReason, age: staleAge })}
                >
                  {t('team.stale.badge', { reason: staleReason, age: staleAge })}
                </span>
              )}
            </span>
          </button>
          <div className="team-task-actions">
            {canWrite && !editing && task.status === 'pending' && (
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
            {canWrite && !editing && task.status === 'in_progress' && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={taskBusy !== null}
                onClick={() => void runTaskAction(task, { action: 'complete' })}
              >
                {t('team.taskComplete')}
              </button>
            )}
            {canWrite && !editing && (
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
            )}
            {hasDetail && (
              <button
                type="button"
                className="team-task-chev"
                tabIndex={-1}
                aria-hidden="true"
                onClick={() => onToggleExpanded()}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3.5 2 6.5 5 3.5 8" />
                </svg>
              </button>
            )}
          </div>
        </div>
        <div className="team-task-body" hidden={!(expanded && hasDetail)}>
          <div className="team-task-detail">
            {task.acceptanceCriteria !== undefined && task.acceptanceCriteria.length > 0 && (
              <TeamTaskCriteria items={task.acceptanceCriteria} t={t} />
            )}
            {report && <TeamTaskReport report={report} t={t} locale={locale} />}
            {verification && <TeamTaskVerification verification={verification} t={t} locale={locale} />}
            {canWrite && !editing && (done || canVerify) && (
              <div className="team-task-footer-actions">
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
                      className="btn btn-sm"
                      disabled={taskBusy !== null}
                      aria-expanded={feedbackOpen}
                      onClick={() => (feedbackOpen ? closeFeedback() : openFeedback(task))}
                    >
                      {t('team.requestChanges')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={taskBusy !== null}
                      onClick={() => acceptTask(task)}
                    >
                      {t('team.accept')}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
          {feedbackOpen && (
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
        </div>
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
