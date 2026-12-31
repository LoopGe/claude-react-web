// Agent Team worktrees card: the delivery loop for worktree-isolated
// teammates. Derived status (ahead/behind, dirty, diff summary, merged,
// conflict preview) is fetched on demand from the host (no WS channel, no
// polling): on mount, when an isolated member's phase changes, after every
// action, and on the manual refresh button. Review opens the existing diff
// resource; merge and discard/cleanup confirm inline (never a modal).
//
// Like TeamApprovalsCard, this card renders nothing when Team mode is off or
// the roster has no worktree members — no fetch happens in that case.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SessionInfo } from '../types'
import { api } from '../hooks/useApi'
import { useT } from '../i18n/useT'
import { useToast } from '../hooks/useToast'
import { useOptionalOpenResource } from '../resources/context'
import { diffResource } from '../../shared/resource-address'
import {
  type TeamWorktreeDelivery,
  type TeamWorktreeDiscardResult,
  type TeamWorktreeMergeResult,
  type TeamWorktreeStatus,
} from '../../shared/team'
import { SideCard } from './SideCard'
import { TeamAvatar } from './team-page-parts'
import { Checkbox } from '../components/ui/FormControls'
import { IconRefresh } from '../components/icons/ToolIcons'
import { teamMemberDisplayName } from '../team/team-attention'
import { isWorktreeStateUnknown } from './team-worktree-format'
import {
  dirtyFileCount,
  formatWorktreeSummary,
  isCleanupDelivery,
  mergeBlockReason,
  shortSha,
  worktreeErrorText,
} from './team-worktree-format'

export interface TeamWorktreesCardProps {
  rootId: string
  enabled: boolean
  sessions: SessionInfo[]
}

function worktreeUrl(rootId: string, memberId?: string, action?: 'merge' | 'discard'): string {
  const base = `/sessions/${encodeURIComponent(rootId)}/team/worktrees`
  if (memberId === undefined) return base
  const member = encodeURIComponent(memberId)
  return action === undefined ? `${base}/${member}` : `${base}/${member}/${action}`
}

export function TeamWorktreesCard({ rootId, enabled, sessions }: TeamWorktreesCardProps) {
  const t = useT('chat')
  const toast = useToast()
  const openResource = useOptionalOpenResource()
  const [status, setStatus] = useState<TeamWorktreeStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<{ kind: 'merge' | 'discard'; memberId: string } | null>(null)
  const [includeUncommitted, setIncludeUncommitted] = useState(false)
  const [actionError, setActionError] = useState<{ memberId: string; message: string } | null>(null)
  const requestSeq = useRef(0)

  const worktreeMembers = useMemo(
    () =>
      sessions.filter(
        (s) => s.team?.role === 'member' && s.team.rootId === rootId && s.worktree !== undefined,
      ),
    [sessions, rootId],
  )
  const visible = enabled && worktreeMembers.length > 0
  // Refetch when an isolated member settles or starts a turn (working -> idle)
  // or when the worktree roster changes.
  const phaseSignature = worktreeMembers.map((m) => `${m.id}:${m.phase}`).join('|')
  const nameById = useMemo(
    () => new Map(worktreeMembers.map((m) => [m.id, teamMemberDisplayName(m)] as const)),
    [worktreeMembers],
  )

  // Fetch the derived status. State only changes in the promise callbacks so
  // the mount/phase effect never sets state synchronously.
  const fetchStatus = useCallback(() => {
    const seq = requestSeq.current + 1
    requestSeq.current = seq
    return api.get<TeamWorktreeStatus>(worktreeUrl(rootId)).then(
      (res) => {
        if (requestSeq.current !== seq) return
        setStatus(res)
        setError(null)
      },
      (err: unknown) => {
        if (requestSeq.current !== seq) return
        const detail = err instanceof Error ? err.message : String(err)
        setError(t('team.worktree.error.generic', { error: detail }))
      },
    )
  }, [rootId, t])

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      await fetchStatus()
    } finally {
      setLoading(false)
    }
  }, [fetchStatus])

  useEffect(() => {
    if (!visible) return
    void fetchStatus()
  }, [visible, rootId, phaseSignature, fetchStatus])

  if (!visible) return null

  const target = status?.target ?? null
  const targetBranch = target?.branch ?? t('team.worktree.targetDetached')

  const closeConfirm = () => {
    setConfirm(null)
    setIncludeUncommitted(false)
  }

  const toggleConfirm = (kind: 'merge' | 'discard', memberId: string) => {
    setActionError(null)
    setIncludeUncommitted(false)
    setConfirm((prev) =>
      prev && prev.kind === kind && prev.memberId === memberId ? null : { kind, memberId },
    )
  }

  const toggleReview = (memberId: string) => {
    setExpandedId((prev) => (prev === memberId ? null : memberId))
  }

  const submitMerge = async (delivery: TeamWorktreeDelivery) => {
    if (busyKey !== null) return
    setBusyKey(`merge:${delivery.memberId}`)
    setActionError(null)
    try {
      const res = await api.post<TeamWorktreeMergeResult>(
        worktreeUrl(rootId, delivery.memberId, 'merge'),
        includeUncommitted && dirtyFileCount(delivery) > 0 ? { commitUncommitted: true } : {},
      )
      closeConfirm()
      toast.success(
        res.alreadyMerged
          ? t('team.worktree.mergeAlreadyMerged', { branch: delivery.branch })
          : t('team.worktree.mergeSuccess', { branch: delivery.branch, target: res.targetBranch }),
      )
      await refresh()
    } catch (err) {
      setActionError({ memberId: delivery.memberId, message: worktreeErrorText(t, err) })
    } finally {
      setBusyKey(null)
    }
  }

  const submitDiscard = async (delivery: TeamWorktreeDelivery) => {
    if (busyKey !== null) return
    setBusyKey(`discard:${delivery.memberId}`)
    setActionError(null)
    try {
      await api.post<TeamWorktreeDiscardResult>(
        worktreeUrl(rootId, delivery.memberId, 'discard'),
        { confirm: true },
      )
      closeConfirm()
      toast.success(
        isCleanupDelivery(delivery)
          ? t('team.worktree.cleanupSuccess', { branch: delivery.branch })
          : t('team.worktree.discardSuccess', { branch: delivery.branch }),
      )
      await refresh()
    } catch (err) {
      setActionError({ memberId: delivery.memberId, message: worktreeErrorText(t, err) })
    } finally {
      setBusyKey(null)
    }
  }

  const openDiff = (
    memberId: string,
    cwd: string,
    path: string,
    basis: { type: 'range'; from: string; to: string; mergeBase: true } | { type: 'worktree' },
  ) => {
    if (!openResource) return
    openResource(memberId, diffResource({ sessionId: memberId, cwd, path, basis }))
  }

  const renderReview = (delivery: TeamWorktreeDelivery) => (
    <div className="team-worktree-review">
      {delivery.files.length === 0 ? (
        <p className="side-card-empty">{t('team.worktree.noFiles')}</p>
      ) : (
        <ul className="team-worktree-files">
          {delivery.files.map((file) => (
            <li key={file.path}>
              <button
                type="button"
                className="team-worktree-file"
                title={file.renamedFrom ? `${file.renamedFrom} → ${file.path}` : file.path}
                onClick={() =>
                  openDiff(delivery.memberId, delivery.path, file.path, {
                    type: 'range',
                    from: delivery.baseSha,
                    to: delivery.branch,
                    mergeBase: true,
                  })
                }
              >
                <span className="team-worktree-file-status">{file.status}</span>
                <span className="team-worktree-file-path">{file.path}</span>
                <span className="team-worktree-file-stat">{`+${file.insertions} −${file.deletions}`}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {delivery.filesTruncated && (
        <p className="side-card-empty">
          {t('team.worktree.filesTruncated', { shown: delivery.files.length })}
        </p>
      )}
      {dirtyFileCount(delivery) > 0 && delivery.dirty && (
        <>
          <span className="team-worktree-section-label">
            {t('team.worktree.dirtyFiles', { count: dirtyFileCount(delivery) })}
          </span>
          <ul className="team-worktree-files">
            {delivery.dirty.files.map((path) => (
              <li key={path}>
                <button
                  type="button"
                  className="team-worktree-file"
                  title={path}
                  onClick={() => openDiff(delivery.memberId, delivery.path, path, { type: 'worktree' })}
                >
                  <span className="team-worktree-file-status">?</span>
                  <span className="team-worktree-file-path">{path}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )

  const renderConfirm = (delivery: TeamWorktreeDelivery) => {
    if (!confirm || confirm.memberId !== delivery.memberId) return null
    const rowBusy = busyKey === `${confirm.kind}:${delivery.memberId}`
    const dirtyN = dirtyFileCount(delivery)
    if (confirm.kind === 'merge') {
      return (
        <div className="team-worktree-confirm">
          <p className="team-worktree-confirm-title">
            {t('team.worktree.mergeConfirmTitle', { branch: delivery.branch, target: targetBranch })}
          </p>
          <p className="side-card-empty">{formatWorktreeSummary(t, delivery)}</p>
          {dirtyN > 0 && (
            <>
              <label className="team-check-row">
                <Checkbox
                  checked={includeUncommitted}
                  disabled={rowBusy}
                  onChange={(e) => setIncludeUncommitted(e.target.checked)}
                />
                <span>{t('team.worktree.includeUncommitted')}</span>
              </label>
              <p className="side-card-empty">
                {t('team.worktree.includeUncommittedHint', { count: dirtyN, branch: delivery.branch })}
              </p>
            </>
          )}
          <div className="team-form-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={rowBusy}
              onClick={() => void submitMerge(delivery)}
            >
              {t('team.worktree.mergeConfirm')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={rowBusy}
              onClick={closeConfirm}
            >
              {t('team.cancel')}
            </button>
          </div>
        </div>
      )
    }
    const cleanup = isCleanupDelivery(delivery)
    // Unknown state (unreadable branch progress or unreadable dirty state)
    // carries placeholder numbers — never format them as a reassuring
    // "0 commits / 0 files will be lost" count in a destructive confirmation.
    const unknownState = isWorktreeStateUnknown(delivery)
    // Cleanup implies no uncommitted files, so any remaining discard loses
    // commits, dirty files, or both — never report a misleading "0 commits".
    const lostCommits = delivery.merged ? 0 : delivery.ahead
    const commits = t.plural('team.worktree.discardCommits', lostCommits, { count: lostCommits })
    const dirty = t.plural('team.worktree.discardDirty', dirtyN, { count: dirtyN })
    let body: string
    if (cleanup) {
      body = t('team.worktree.cleanupConfirmBody', { branch: delivery.branch })
    } else if (unknownState) {
      body = t('team.worktree.discardConfirmUnknown', { branch: delivery.branch })
    } else if (lostCommits === 0) {
      body = t('team.worktree.discardConfirmDirtyOnly', { branch: delivery.branch, dirty })
    } else if (dirtyN === 0) {
      body = t('team.worktree.discardConfirmCommitsOnly', { branch: delivery.branch, commits })
    } else {
      body = t('team.worktree.discardConfirmBody', { branch: delivery.branch, commits, dirty })
    }
    return (
      <div className="team-worktree-confirm">
        <p className="team-worktree-confirm-title">
          {cleanup
            ? t('team.worktree.cleanupConfirmTitle', { branch: delivery.branch })
            : t('team.worktree.discardConfirmTitle', { branch: delivery.branch })}
        </p>
        <p className="side-card-empty">{body}</p>
        <div className="team-form-actions">
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={rowBusy}
            onClick={() => void submitDiscard(delivery)}
          >
            {cleanup ? t('team.worktree.cleanupConfirm') : t('team.worktree.discardConfirm')}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={rowBusy}
            onClick={closeConfirm}
          >
            {t('team.cancel')}
          </button>
        </div>
      </div>
    )
  }

  const renderRow = (delivery: TeamWorktreeDelivery) => {
    const name = delivery.name.trim() || nameById.get(delivery.memberId) || delivery.memberId
    const dirtyN = dirtyFileCount(delivery)
    const conflicts = delivery.conflicts ?? []
    const expanded = expandedId === delivery.memberId
    const confirmOpen = confirm?.memberId === delivery.memberId ? confirm : null
    const rowBusy = busyKey !== null
    const mergeReason = mergeBlockReason(t, delivery, target)
    // Discard/cleanup is allowed even when the branch and worktree directory
    // are both gone: the backend still clears the member's worktree meta and
    // returns it to the shared workspace.
    const discardDisabled = delivery.busy
    const discardReason = discardDisabled ? t('team.worktree.busyHint') : undefined
    const cleanup = isCleanupDelivery(delivery)
    const rowError = actionError?.memberId === delivery.memberId ? actionError.message : null
    return (
      <li key={delivery.memberId} className="side-list-row team-worktree-row">
        <div className="team-worktree-head">
          <TeamAvatar name={name} size="sm" />
          <span className="team-worktree-name">{name}</span>
          <span className="team-member-branch">{t('team.memberBranch', { branch: delivery.branch })}</span>
        </div>
        <div className="team-worktree-badges">
          {delivery.merged && (
            <span className="team-worktree-badge merged">{t('team.worktree.merged')}</span>
          )}
          {conflicts.length > 0 && (
            <span
              className="team-worktree-badge conflicts"
              title={conflicts.join(', ')}
            >
              {t.plural('team.worktree.conflicts', conflicts.length, { count: conflicts.length })}
            </span>
          )}
          {delivery.behind > 0 && (
            <span className="team-worktree-badge behind">
              {t.plural('team.worktree.behind', delivery.behind, { count: delivery.behind })}
            </span>
          )}
          {dirtyN > 0 && (
            <span className="team-worktree-badge dirty">
              {t.plural('team.worktree.dirtyBadge', dirtyN, { count: dirtyN })}
            </span>
          )}
          {isWorktreeStateUnknown(delivery) && (
            <span className="team-worktree-badge unavailable">{t('team.worktree.unknownState')}</span>
          )}
          {!delivery.available && delivery.known && (
            <span className="team-worktree-badge unavailable">{t('team.worktree.unavailable')}</span>
          )}
          {!delivery.worktreeExists && (
            <span className="team-worktree-badge unavailable">{t('team.worktree.worktreeMissing')}</span>
          )}
        </div>
        <div className="team-worktree-summary">{formatWorktreeSummary(t, delivery)}</div>
        {delivery.busy && (
          <p className="side-card-empty team-worktree-busy">{t('team.worktree.busyHint')}</p>
        )}
        <div className="team-worktree-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={delivery.busy}
            title={delivery.busy ? t('team.worktree.busyHint') : undefined}
            aria-expanded={expanded}
            onClick={() => toggleReview(delivery.memberId)}
          >
            {expanded ? t('team.worktree.reviewHide') : t('team.worktree.review')}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={mergeReason !== null || rowBusy}
            title={mergeReason ?? undefined}
            aria-expanded={confirmOpen?.kind === 'merge'}
            onClick={() => toggleConfirm('merge', delivery.memberId)}
          >
            {t('team.worktree.merge')}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={discardDisabled || rowBusy}
            title={discardReason}
            aria-expanded={confirmOpen?.kind === 'discard'}
            onClick={() => toggleConfirm('discard', delivery.memberId)}
          >
            {cleanup ? t('team.worktree.cleanup') : t('team.worktree.discard')}
          </button>
        </div>
        {expanded && renderReview(delivery)}
        {confirmOpen && renderConfirm(delivery)}
        {rowError && (
          <p className="side-card-empty team-error" role="alert">{rowError}</p>
        )}
      </li>
    )
  }

  const count = status ? status.worktrees.length : worktreeMembers.length

  return (
    <SideCard
      title={t('team.worktree.title')}
      aside={String(count)}
      count
      action={(
        <button
          type="button"
          className="team-icon-btn"
          aria-label={t('team.worktree.refresh')}
          title={t('team.worktree.refresh')}
          disabled={loading || busyKey !== null}
          onClick={() => void refresh()}
        >
          <IconRefresh size={14} />
        </button>
      )}
    >
      {error && <p className="side-card-empty team-error" role="alert">{error}</p>}
      {!status && !error && <p className="side-card-empty">{t('team.worktree.loading')}</p>}
      {status && (
        <>
          {target === null ? (
            <p className="side-card-empty team-worktree-warning">{t('team.worktree.targetMissing')}</p>
          ) : (
            <>
              <div className="team-worktree-target">
                {t('team.worktree.target', {
                  branch: targetBranch,
                  sha: shortSha(target.headSha) || '—',
                })}
              </div>
              {target.branch === null && (
                <p className="side-card-empty team-worktree-warning">
                  {t('team.worktree.targetDetachedWarning')}
                </p>
              )}
              {target.dirty && (
                <p className="side-card-empty team-worktree-warning">
                  {t('team.worktree.targetDirtyWarning')}
                </p>
              )}
            </>
          )}
          {status.worktrees.length === 0 ? (
            <p className="side-card-empty">{t('team.worktree.none')}</p>
          ) : (
            <ul className="side-list">
              {status.worktrees.map(renderRow)}
            </ul>
          )}
        </>
      )}
    </SideCard>
  )
}
