// Shared tail for the delete-confirmation dialog of worktree-isolated
// sessions, used by SessionContextMenu's "Delete session" item. The warning
// text lives here so it cannot drift between the two delete menu entries
// (ordinary and permanent).
//
// The status probe (GET /sessions/:id/worktree-status, Task 8) must resolve
// BEFORE the ConfirmDialog opens — appending the line after the fact would
// mean the user confirms against a message that then changes.

import type { ReactNode } from 'react'
import { api } from '../../hooks/useApi'
import type { TFunction } from '../../i18n/useT'
import type { SessionInfo } from '../../types'

/** Shape of GET /sessions/:id/worktree-status (server/routes/sessions.ts). */
interface WorktreeStatus {
  available: boolean
  dirty?: boolean
  branch?: string
  mainRepoPath?: string
}

/** Extra confirm-dialog line for deleting an isolated session whose worktree
 *  still holds uncommitted changes. Null when the session isn't isolated,
 *  the worktree is gone/clean, or the probe fails — the warning is strictly
 *  advisory, so a failed probe falls back to the plain confirm instead of
 *  blocking the delete flow (the delete itself re-fails loudly if the
 *  session is really gone). */
export async function worktreeDeleteWarning(
  session: Pick<SessionInfo, 'id' | 'worktree'>,
  t: TFunction<'nav'>,
): Promise<ReactNode> {
  if (!session.worktree) return null
  let st: WorktreeStatus
  try {
    st = await api.get<WorktreeStatus>(`/sessions/${session.id}/worktree-status`)
  } catch {
    return null
  }
  if (!st.available || !st.dirty) return null
  return (
    <p>
      {t('delete.worktreePrefix')} {st.branch ?? session.worktree.branch}{' '}
      {t('delete.worktreeSuffix')}
    </p>
  )
}
