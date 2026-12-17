// Agent Team approvals card: aggregates pending permission / question /
// plan-review requests across teammates so the user can answer them from the
// lead's Team page without hunting through every member session. Writes reuse
// the per-session permission routes — the human answers, never the lead model.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PermissionRequest, SessionInfo } from '../types'
import { useWsHub } from '../hooks/useWsHub'
import { api } from '../hooks/useApi'
import { useT, type TFunction } from '../i18n/useT'
import { useLocalizedText } from '../i18n/localizedText'
import { permissionRequestLabel } from '../../shared/permission-request'
import { SideCard } from './SideCard'

export interface TeamApprovalsCardProps {
  rootId: string
  sessions: SessionInfo[]
  onSelectSession?: (id: string) => void
}

function approvalKindLabel(t: TFunction<'chat'>, kind: PermissionRequest['kind']): string {
  switch (kind) {
    case 'permission':
      return t('team.approvalKind.permission')
    case 'question':
      return t('team.approvalKind.question')
    case 'plan-review':
      return t('team.approvalKind.planReview')
  }
}

export function TeamApprovalsCard({ rootId, sessions, onSelectSession }: TeamApprovalsCardProps) {
  const t = useT('chat')
  const localize = useLocalizedText()
  const hub = useWsHub()
  const [byMember, setByMember] = useState<Record<string, PermissionRequest[]>>({})
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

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
        `/sessions/${encodeURIComponent(memberId)}/permissions`,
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

  const decide = async (memberId: string, request: PermissionRequest, behavior: 'allow' | 'deny') => {
    const key = `${memberId}:${request.id}`
    if (busyKey !== null) return
    setBusyKey(key)
    setError(null)
    try {
      await api.post(
        `/sessions/${encodeURIComponent(memberId)}/permissions/${encodeURIComponent(request.id)}/decide`,
        { behavior },
      )
      setByMember((prev) => {
        const current = prev[memberId]
        if (!current) return prev
        const rest = current.filter((r) => r.id !== request.id)
        if (rest.length > 0) return { ...prev, [memberId]: rest }
        const copy = { ...prev }
        delete copy[memberId]
        return copy
      })
    } catch (err) {
      setError(t('team.approvalFailed', { error: err instanceof Error ? err.message : String(err) }))
      void refreshMember(memberId)
    } finally {
      setBusyKey(null)
    }
  }

  if (rows.length === 0 && !error) return null

  return (
    <SideCard title={t('team.approvals')} aside={String(rows.length)} count>
      {error && <p className="side-card-empty team-error" role="alert">{error}</p>}
      <ul className="side-list">
        {rows.map(({ memberId, memberName, request }) => {
          const label = permissionRequestLabel(request, localize)
          const key = `${memberId}:${request.id}`
          return (
            <li key={key} className="side-list-row team-approval-row">
              <div className="team-approval-main">
                <span className="team-approval-member">{memberName}</span>
                <span className="team-approval-label" title={label}>{label}</span>
                <span className="team-approval-kind">{approvalKindLabel(t, request.kind)}</span>
              </div>
              <div className="team-approval-actions">
                {request.kind === 'permission' && (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busyKey !== null}
                      onClick={() => void decide(memberId, request, 'allow')}
                    >
                      {t('team.approvalAllow')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busyKey !== null}
                      onClick={() => void decide(memberId, request, 'deny')}
                    >
                      {t('team.approvalDeny')}
                    </button>
                  </>
                )}
                {onSelectSession && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onSelectSession(memberId)}
                  >
                    {t('team.openMember', { name: memberName })}
                  </button>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </SideCard>
  )
}