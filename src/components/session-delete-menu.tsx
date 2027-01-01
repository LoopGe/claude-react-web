import type { ReactNode } from 'react'
import type { ContextMenuItem } from './ContextMenu'
import { IconTrash } from './icons/ToolIcons'
import type { SessionInfo } from '../types'
import { sessionTitleOrFallback } from '../utils/session-title'
import type { TFunction } from '../i18n/useT'
import { worktreeDeleteWarning } from './session-list/worktree-delete-warning'

export interface SessionDeleteOptions {
  deleteTranscript?: boolean
}

export type SessionDeleteHandler = (sessionId: string, opts?: SessionDeleteOptions) => void

export type SessionAskConfirm = (config: {
  title: string
  message: ReactNode
  confirmLabel: string
  destructive?: boolean
  checkboxLabel?: string
  checkboxChecked?: boolean
  onCheckboxChange?: (checked: boolean) => void
  onConfirm: () => void | Promise<void>
}) => void

/** Shared by the sidebar and chat context menus so the destructive copy and
 *  transcript opt-in cannot drift between the two permanent-delete entries. */
export function permanentDeleteMenuItem(
  session: SessionInfo,
  onDelete: SessionDeleteHandler,
  t: TFunction<'nav'>,
  onAskConfirm?: SessionAskConfirm,
): ContextMenuItem {
  return {
    label: t('deletePermanent.label'),
    icon: <IconTrash size={14} />,
    danger: true,
    onClick: async () => {
      const title = sessionTitleOrFallback(session)
      if (onAskConfirm) {
        onAskConfirm({
          title: t('deletePermanent.title'),
          message: (
            <>
              <p>{t('deletePermanent.message', { name: title })}</p>
              <p>{t('deletePermanent.detail')}</p>
              {await worktreeDeleteWarning(session, t)}
            </>
          ),
          confirmLabel: t('deletePermanent.label'),
          destructive: true,
          onConfirm: () => onDelete(session.id, { deleteTranscript: true }),
        })
        return
      }
      onDelete(session.id, { deleteTranscript: true })
    },
  }
}
