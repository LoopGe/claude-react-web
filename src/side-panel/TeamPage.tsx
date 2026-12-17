// Agent Team side-panel page: Team mode switch, member roster (joined from
// the global session list), shared task board, and team message log.
//
// The snapshot comes from the host-level TeamStore over the `team-subscribe`
// WS channel (seeded with one complete `team-snapshot`, then one full snapshot
// per mutation) with a REST seed on mount. Members are NOT part of the
// snapshot: they are derived from SessionInfo.team on the sessions prop.

import { useEffect, useMemo, useState } from 'react'
import type { SessionInfo } from '../types'
import type { TeamSnapshot, TeamTaskStatus } from '../../shared/team'
import { useWsHub } from '../hooks/useWsHub'
import { api } from '../hooks/useApi'
import { useT, type TFunction } from '../i18n/useT'
import { statusLabel } from '../utils/session-status'
import { SideCard } from './SideCard'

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
 *  numeric guard; otherwise a regressing snapshot is dropped. */
function preferSnapshot(prev: TeamSnapshot | null, next: TeamSnapshot): TeamSnapshot {
  if (!prev) return next
  if (Boolean(next.failure) !== Boolean(prev.failure)) return next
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

export function TeamPage({ session, sessions, onSelectSession }: TeamPageProps) {
  const t = useT('chat')
  const tStatus = useT('status')
  const hub = useWsHub()
  const rootId = session.team?.rootId ?? session.id
  const isMember = session.team?.role === 'member'
  const [snapshot, setSnapshot] = useState<TeamSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [toggling, setToggling] = useState(false)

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
          </>
        )}
      </SideCard>

      <SideCard title={t('team.members')} aside={String(roster.length)} count>
        {roster.length === 0 ? (
          <p className="side-card-empty">{t('team.noMembers')}</p>
        ) : (
          <ul className="side-list">
            {roster.map((s) => {
              const name = s.team?.name ?? s.title ?? s.id.slice(0, 8)
              const pending = s.pendingPermissionCount ?? 0
              const status = statusLabel(s, tStatus)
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
                    <span className="side-list-text">{name}</span>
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
        {!snapshot || snapshot.tasks.length === 0 ? (
          <p className="side-card-empty">{t('team.noTasks')}</p>
        ) : (
          <ul className="side-list">
            {snapshot.tasks.map((task) => (
              <li
                key={task.id}
                className="side-list-row team-task-row"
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
              </li>
            ))}
          </ul>
        )}
      </SideCard>

      <SideCard title={t('team.messages')} aside={snapshot ? String(messages.length) : undefined} count>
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
      </SideCard>
    </div>
  )
}