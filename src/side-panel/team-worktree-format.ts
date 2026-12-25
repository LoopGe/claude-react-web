// Pure helpers for the Team worktree delivery card: sha/summary formatting,
// merge eligibility, cleanup-vs-discard classification and the localized
// TEAM_WORKTREE_* error mapping. Kept out of TeamWorktreesCard.tsx so the
// component module only exports the component (fast refresh) and the helpers
// stay unit-testable.

import type { TFunction } from '../i18n/useT'
import type {
  TeamWorktreeDelivery,
  TeamWorktreeTarget,
} from '../../shared/team'

/** First 7 chars of a git sha, or '' when absent. */
export function shortSha(sha: string | null | undefined): string {
  if (!sha) return ''
  return sha.slice(0, 7)
}

/** Number of distinct changed paths in the dirty summary (0 when absent).
 *  `files` is capped server-side, so the count always comes from `total`. */
export function dirtyFileCount(delivery: Pick<TeamWorktreeDelivery, 'dirty'>): number {
  return delivery.dirty ? delivery.dirty.total : 0
}

/** Is the delivery's branch/dirty state unreadable? `known: false` means the
 *  branch probe/progress failed; `worktreeExists && dirty === null` means the
 *  worktree status could not be read. Both carry placeholder counts that must
 *  never be presented as real values. */
export function isWorktreeStateUnknown(delivery: TeamWorktreeDelivery): boolean {
  return !delivery.known || (delivery.worktreeExists && delivery.dirty === null)
}

/** `↑ ahead · N files · +I −D` (diff part omitted when unavailable). */
export function formatWorktreeSummary(t: TFunction<'chat'>, delivery: TeamWorktreeDelivery): string {
  // Unknown state carries placeholder ahead/behind values — never present
  // them as a real "↑ 0 ahead" summary.
  if (isWorktreeStateUnknown(delivery)) return t('team.worktree.summaryUnknown')
  if (!delivery.diff) {
    return t('team.worktree.summaryNoDiff', { ahead: delivery.ahead })
  }
  return t('team.worktree.summary', {
    ahead: delivery.ahead,
    files: t.plural('team.worktree.fileCount', delivery.diff.files, { count: delivery.diff.files }),
    insertions: delivery.diff.insertions,
    deletions: delivery.diff.deletions,
  })
}

/** Why the Merge button is disabled for a delivery (null = merge allowed). */
export function mergeBlockReason(
  t: TFunction<'chat'>,
  delivery: TeamWorktreeDelivery,
  target: TeamWorktreeTarget | null,
): string | null {
  if (delivery.busy) return t('team.worktree.busyHint')
  if (!delivery.available) return t('team.worktree.error.unavailable')
  if (isWorktreeStateUnknown(delivery)) return t('team.worktree.error.unavailable')
  if (delivery.merged) return t('team.worktree.merged')
  if (!target) return t('team.worktree.targetMissing')
  if (target.branch === null) return t('team.worktree.error.targetDetached')
  if (target.dirty) return t('team.worktree.error.targetDirty')
  if (delivery.ahead === 0) return t('team.worktree.error.empty')
  const conflictCount = delivery.conflicts?.length ?? 0
  if (conflictCount > 0) return t.plural('team.worktree.error.conflictsPreview', conflictCount, { count: conflictCount })
  return null
}

/** Plain-object REST error body (ApiError carries the parsed body). */
function errorBody(err: unknown): Record<string, unknown> | null {
  const body = (err as { body?: unknown }).body
  return body !== null && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown>
    : null
}

/** Map a worktree action failure onto localized copy (conflict errors carry
 *  the conflicted file list in the error message). */
export function worktreeErrorText(t: TFunction<'chat'>, err: unknown): string {
  const code = (err as { code?: string }).code
  const detail = err instanceof Error ? err.message : String(err)
  switch (code) {
    case 'TEAM_WORKTREE_INVALID':
      return t('team.worktree.error.invalid')
    case 'TEAM_WORKTREE_UNAVAILABLE': {
      const text = detail.trim()
      return text
        ? t('team.worktree.error.unavailableDetail', { detail: text })
        : t('team.worktree.error.unavailable')
    }
    case 'TEAM_WORKTREE_BUSY':
      return t('team.worktree.error.busy')
    case 'TEAM_WORKTREE_DIRTY':
      return t('team.worktree.error.dirty')
    case 'TEAM_WORKTREE_TARGET_DIRTY':
      return t('team.worktree.error.targetDirty')
    case 'TEAM_WORKTREE_TARGET_DETACHED':
      return t('team.worktree.error.targetDetached')
    case 'TEAM_WORKTREE_EMPTY':
      return t('team.worktree.error.empty')
    case 'TEAM_WORKTREE_CONFLICT': {
      // Prefer the structured conflict list in the REST error body (the
      // server message also carries the abort outcome for the model/tool).
      const body = errorBody(err)
      const rawConflicts = body && Array.isArray(body.conflicts) ? body.conflicts : null
      const listed = rawConflicts
        ? rawConflicts.filter((item): item is string => typeof item === 'string' && item.trim() !== '').join(', ')
        : ''
      const files = listed || detail.trim() || t('team.worktree.error.conflictUnknown')
      const base = t('team.worktree.error.conflict', { files })
      return body?.abortFailed === true ? `${base} ${t('team.worktree.error.conflictAbortFailed')}` : base
    }
    case 'TEAM_WORKTREE_CONFIRM_REQUIRED':
      return t('team.worktree.error.confirmRequired')
    case 'TEAM_MEMBER_NOT_FOUND':
      return t('team.error.memberNotFound')
    case 'TEAM_DISABLED':
      return t('team.error.disabled')
    default:
      return t('team.worktree.error.generic', { error: detail })
  }
}

/** Cleanup (non-destructive) only when no unmerged work can be lost AND the
 *  worktree is known to hold no uncommitted changes. Unreadable branch state
 *  (`known: false`, whether or not the branch is still reported available),
 *  and an unreadable dirty state (`worktreeExists` with `dirty === null`) are
 *  never treated as safe — that delivery must go through the destructive
 *  Discard flow instead. A confirmed-missing branch (`available: false,
 *  known: true`) with no dirty files is a safe cleanup, even when only the
 *  member meta is left to clear. */
export function isCleanupDelivery(delivery: TeamWorktreeDelivery): boolean {
  const dirtyClean = delivery.worktreeExists
    ? delivery.dirty !== null && delivery.dirty.total === 0
    : delivery.dirty === null
  const noUnmerged = delivery.merged
    || (delivery.available && delivery.known && delivery.ahead === 0)
    || (!delivery.available && delivery.known)
  return dirtyClean && noUnmerged
}
