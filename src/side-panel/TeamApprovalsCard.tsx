// Agent Team approvals card: aggregates pending permission / question /
// plan-review requests across teammates so the user can answer all three
// kinds inline from the lead's Team page without hunting through every member
// session. Writes reuse the per-session permission / plan-review routes — the
// human answers, never the lead model.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PermissionRequest, SessionInfo } from '../types'
import type { TeamPermissionRequest } from '../../shared/team'
import { useWsHub } from '../hooks/useWsHub'
import { api } from '../hooks/useApi'
import { useT, type TFunction } from '../i18n/useT'
import { permissionModeLabel } from '../components/permission-mode-display'
import { SideCard } from './SideCard'
import { TeamAvatar } from './team-page-parts'
import { TeamApprovalRow, type PermissionDecisionBody } from './TeamApprovalRow'
import { teamPermissionErrorText } from './team-permission-errors'
import type { PlanReviewAction } from '../components/PlanReviewDialog'
import type { QuestionAnswer } from '../utils/question-draft'

export interface TeamApprovalsCardProps {
  rootId: string
  sessions: SessionInfo[]
  onSelectSession?: (id: string) => void
  /** Pending permission-collaboration requests from the team snapshot (lead
   *  proposals awaiting the user's decision). Optional: omitted when empty. */
  permissionRequests?: TeamPermissionRequest[]
  /** Reports the pending approval count (0 when the card renders nothing) so
   *  the Team page's "Needs you" strip can aggregate it. */
  onCountChange?: (count: number) => void
  /** Extra class on the card section (transient attention flash). */
  className?: string
  /** Optional DOM id (attention-strip jump target). */
  id?: string
}

function memberSessionPath(memberId: string, suffix: string): string {
  return `/sessions/${encodeURIComponent(memberId)}/${suffix}`
}

/** Localized error for a permission-request decision (shared TEAM_PERMISSION_*
 *  mapping first, then the card's own fallbacks). */
function approvalErrorText(t: TFunction<'chat'>, err: unknown): string {
  const permissionError = teamPermissionErrorText(t, err)
  if (permissionError !== null) return permissionError
  const code = (err as { code?: string }).code
  const detail = err instanceof Error ? err.message : String(err)
  switch (code) {
    case 'TEAM_TARGET_UNAVAILABLE':
      return t('team.error.targetUnavailable', { error: detail })
    case 'TEAM_DISABLED':
      return t('team.error.disabled')
    default:
      return t('team.approvalFailed', { error: detail })
  }
}

export function TeamApprovalsCard({
  rootId,
  sessions,
  onSelectSession,
  permissionRequests,
  onCountChange,
  className,
  id,
}: TeamApprovalsCardProps) {
  const t = useT('chat')
  const tCommon = useT('common')
  const hub = useWsHub()
  const [byMember, setByMember] = useState<Record<string, PermissionRequest[]>>({})
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Synchronous guard so a rapid double-click cannot slip a second POST in
  // before React commits the busy state.
  const busyRef = useRef(false)
  // Permission-request decisions succeed locally before the snapshot
  // broadcast arrives; hide those ids immediately so a stale snapshot still
  // carrying the request cannot resurrect it.
  const [decidedIds, setDecidedIds] = useState<Set<string>>(() => new Set())
  // One open reject-reason input at a time; the draft belongs strictly to
  // `rejectingId`'s row so row A's text can never be sent with row B's Reject.
  const [rejectingId, setRejectingId] = useState<string | null>(null)
  const [rejectReason, setRejectReason] = useState('')

  const pendingPermissions = useMemo(
    () => (permissionRequests ?? []).filter((request) => request.state === 'pending' && !decidedIds.has(request.id)),
    [permissionRequests, decidedIds],
  )

  const members = useMemo(
    () => sessions.filter((s) => s.team?.role === 'member' && s.team.rootId === rootId),
    [sessions, rootId],
  )
  const membersRef = useRef(members)
  useEffect(() => {
    membersRef.current = members
  }, [members])

  const refreshMember = useCallback(async (memberId: string) => {
    try {
      const res = await api.get<{ pending?: PermissionRequest[] }>(
        memberSessionPath(memberId, 'permissions'),
      )
      const list = Array.isArray(res?.pending) ? res.pending : []
      setByMember((prev) => ({ ...prev, [memberId]: list }))
    } catch (err) {
      if ((err as { status?: number }).status === 404) {
        // The member session went dormant or disappeared between updates.
        setByMember((prev) => {
          if (!(memberId in prev)) return prev
          const next = { ...prev }
          delete next[memberId]
          return next
        })
        return
      }
      setError(t('team.approvalFailed', { error: err instanceof Error ? err.message : String(err) }))
    }
  }, [t])

  const pendingSignature = members
    .map((m) => `${m.id}:${m.pendingPermissionCount ?? 0}`)
    .join('|')
  useEffect(() => {
    const current = membersRef.current
    const present = new Set(current.map((m) => m.id))
    setByMember((prev) => {
      let changed = false
      const next: Record<string, PermissionRequest[]> = {}
      for (const [id, requests] of Object.entries(prev)) {
        if (present.has(id)) next[id] = requests
        else changed = true
      }
      return changed ? next : prev
    })
    for (const member of current) {
      if ((member.pendingPermissionCount ?? 0) <= 0) {
        setByMember((prev) => {
          if (!(member.id in prev)) return prev
          const next = { ...prev }
          delete next[member.id]
          return next
        })
        continue
      }
      void refreshMember(member.id)
    }
  }, [pendingSignature, rootId, refreshMember])

  useEffect(() => {
    return hub.addListener((frame) => {
      if (frame.kind === 'global-permission-request') {
        const memberId = frame.sessionId
        if (!membersRef.current.some((m) => m.id === memberId)) return
        const request = frame.request as PermissionRequest | undefined
        if (!request?.id) return
        setError(null)
        setByMember((prev) => {
          const current = prev[memberId] ?? []
          if (current.some((r) => r.id === request.id)) return prev
          return { ...prev, [memberId]: [...current, request] }
        })
      } else if (frame.kind === 'session-update') {
        const next = frame.session
        if (next.team?.role !== 'member' || next.team.rootId !== rootId) return
        if ((next.pendingPermissionCount ?? 0) <= 0) {
          setByMember((prev) => {
            if (!(next.id in prev)) return prev
            const copy = { ...prev }
            delete copy[next.id]
            return copy
          })
        } else {
          // Reconcile on every member update: one request may resolve while
          // another arrives, leaving the count unchanged.
          void refreshMember(next.id)
        }
      } else if (frame.kind === 'session-removed') {
        setByMember((prev) => {
          if (!(frame.id in prev)) return prev
          const copy = { ...prev }
          delete copy[frame.id]
          return copy
        })
      }
    })
  }, [hub, rootId, refreshMember])

  const rows = useMemo(() => {
    const out: Array<{ memberId: string; memberName: string; request: PermissionRequest }> = []
    for (const member of members) {
      const name = member.team?.name ?? member.title ?? member.id.slice(0, 8)
      for (const request of byMember[member.id] ?? []) {
        out.push({ memberId: member.id, memberName: name, request })
      }
    }
    return out
  }, [members, byMember])

  const removeRequest = useCallback((memberId: string, requestId: string) => {
    setByMember((prev) => {
      const current = prev[memberId]
      if (!current) return prev
      const rest = current.filter((r) => r.id !== requestId)
      if (rest.length > 0) return { ...prev, [memberId]: rest }
      const copy = { ...prev }
      delete copy[memberId]
      return copy
    })
  }, [])

  const runAction = async (
    memberId: string,
    request: PermissionRequest,
    path: string,
    body: unknown,
  ) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusyKey(`${memberId}:${request.id}`)
    setError(null)
    try {
      await api.post(path, body)
      removeRequest(memberId, request.id)
    } catch (err) {
      setError(t('team.approvalFailed', { error: err instanceof Error ? err.message : String(err) }))
      void refreshMember(memberId)
    } finally {
      busyRef.current = false
      setBusyKey(null)
    }
  }

  const decidePermission = (
    memberId: string,
    request: PermissionRequest,
    decision: PermissionDecisionBody,
  ) => {
    void runAction(
      memberId,
      request,
      memberSessionPath(memberId, `permissions/${encodeURIComponent(request.id)}/decide`),
      decision,
    )
  }

  const answerQuestion = (
    memberId: string,
    request: PermissionRequest,
    answers: QuestionAnswer[],
  ) => {
    void runAction(
      memberId,
      request,
      memberSessionPath(memberId, `permissions/${encodeURIComponent(request.id)}/answer-question`),
      { answers },
    )
  }

  const clarifyQuestion = (memberId: string, request: PermissionRequest, feedback: string) => {
    void runAction(
      memberId,
      request,
      memberSessionPath(memberId, `permissions/${encodeURIComponent(request.id)}/clarify-question`),
      { feedback },
    )
  }

  const reviewPlan = (
    memberId: string,
    request: PermissionRequest,
    action: PlanReviewAction,
    feedback?: string,
  ) => {
    // Plan reviews settle through their own router; approve/dismiss carry no
    // feedback, revise carries the (possibly empty) trimmed draft.
    const body = action === 'revise' ? { action, feedback: feedback ?? '' } : { action }
    void runAction(
      memberId,
      request,
      memberSessionPath(memberId, `plan-reviews/${encodeURIComponent(request.id)}`),
      body,
    )
  }

  const decidePermissionRequest = async (
    request: TeamPermissionRequest,
    decision: 'approve' | 'reject',
  ) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusyKey(`perm:${request.id}`)
    setError(null)
    try {
      // Only the row whose reject-reason input is open contributes a draft.
      const reason = decision === 'reject' && rejectingId === request.id ? rejectReason.trim() : ''
      const path = `/sessions/${encodeURIComponent(rootId)}/team/permission-requests/${encodeURIComponent(request.id)}/${decision}`
      await api.post(path, reason ? { reason } : {})
      setDecidedIds((prev) => {
        const next = new Set(prev)
        next.add(request.id)
        return next
      })
      // Settling any row clears the shared reject-reason UI (closing an open
      // input on another row and dropping its stale draft).
      setRejectingId(null)
      setRejectReason('')
    } catch (err) {
      setError(approvalErrorText(t, err))
    } finally {
      busyRef.current = false
      setBusyKey(null)
    }
  }

  const approvalCount = rows.length + pendingPermissions.length

  useEffect(() => {
    onCountChange?.(approvalCount)
  }, [approvalCount, onCountChange])

  if (rows.length === 0 && pendingPermissions.length === 0 && !error) return null

  return (
    <SideCard id={id} className={className} title={t('team.approvals')} aside={String(approvalCount)} count>
      {error && <p className="side-card-empty team-error" role="alert">{error}</p>}
      {pendingPermissions.length > 0 && (
        <div className="team-permission-requests">
          <span className="team-permission-requests-title">{t('team.permission.requestsTitle')}</span>
          <ul className="side-list">
            {pendingPermissions.map((request) => {
              const busy = busyKey !== null
              const rejectOpen = rejectingId === request.id
              const label = request.kind === 'permission_mode'
                ? t('team.permission.modeChange', {
                  mode: permissionModeLabel(request.permissionMode, tCommon),
                })
                : t('team.permission.pathAdd', { path: request.allowedPath ?? '' })
              return (
                <li key={request.id} className="side-list-row team-approval-row team-permission-row">
                  <div className="team-approval-main">
                    <TeamAvatar name={request.memberName} size="sm" />
                    <span className="team-approval-member">{request.memberName}</span>
                    <span className="team-approval-label" title={label}>{label}</span>
                  </div>
                  {request.reason && <p className="team-permission-reason">{request.reason}</p>}
                  {rejectOpen && (
                    <input
                      type="text"
                      className="input team-approval-feedback-input"
                      value={rejectReason}
                      onChange={(e) => setRejectReason(e.target.value)}
                      placeholder={t('team.permission.rejectReasonPlaceholder')}
                      aria-label={t('team.permission.rejectReasonPlaceholder')}
                      disabled={busy}
                      // Enter must not accidentally reject — the explicit Reject button does.
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') e.preventDefault()
                      }}
                    />
                  )}
                  <div className="team-approval-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busy}
                      onClick={() => void decidePermissionRequest(request, 'approve')}
                    >
                      {t('team.permission.approve')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => void decidePermissionRequest(request, 'reject')}
                    >
                      {t('team.permission.reject')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      aria-expanded={rejectOpen}
                      onClick={() => {
                        // Switching rows (or closing) always starts from an empty draft.
                        setRejectingId(rejectOpen ? null : request.id)
                        setRejectReason('')
                      }}
                    >
                      {t('team.permission.rejectReasonToggle')}
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        </div>
      )}
      {rows.length > 0 && (
        <ul className="side-list">
          {rows.map(({ memberId, memberName, request }) => (
            <TeamApprovalRow
              key={`${memberId}:${request.id}`}
              memberId={memberId}
              memberName={memberName}
              request={request}
              disabled={busyKey !== null}
              onDecide={decidePermission}
              onAnswerQuestion={answerQuestion}
              onClarifyQuestion={clarifyQuestion}
              onReviewPlan={reviewPlan}
              onSelectSession={onSelectSession}
            />
          ))}
        </ul>
      )}
    </SideCard>
  )
}
