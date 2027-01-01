// Transcript right-click menu for Chat: copy/search selection, plugin items,
// scroll navigation, rewind/export actions and session/panel management.

import type { RefObject } from 'react'
import type { SessionInfo, SdkMessage } from '../types'
import type { TFunction } from '../i18n/useT'
import { useToast } from '../hooks/useToast'
import { useT } from '../i18n/useT'
import { writeClipboard } from '../hooks/useCopy'
import { exportConversation, exportConversationJson } from '../utils/exportConversation'
import { sessionTitleOrFallback } from '../utils/session-title'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import { permanentDeleteMenuItem, type SessionAskConfirm, type SessionDeleteHandler } from './session-delete-menu'
import {
  IconArrowDown,
  IconArrowDownToLine,
  IconArrowUp,
  IconCopy,
  IconFileCode,
  IconFileText,
  IconRotateCcw,
  IconSearch,
  IconSettings,
  IconTrash,
  IconX,
} from './icons/ToolIcons'
import type { ScrollNavigator } from './MessageList'

export interface ChatContextMenuPosition {
  x: number
  y: number
  selection: string
  targetId?: string
}

export interface ChatContextMenuProps {
  position: ChatContextMenuPosition
  session: SessionInfo
  fullMessages: SdkMessage[]
  rewindAnchors: { available: boolean; anchorIds: ReadonlySet<string> }
  isRewindableUserMessage: (uuid: string | undefined) => boolean
  isRewindableWithSnapshot: (uuid: string | undefined) => boolean
  openRewindConfirm: (messageId: string) => void
  buildPluginMenuItems: (selection: string) => ContextMenuItem[]
  openSearch: (query?: string) => void
  scrollNavRef: RefObject<ScrollNavigator | null>
  onClose: () => void
  onOpenSettingsPanel?: (sessionId: string) => void
  onCloseGroupPanels?: () => void
  groupLabel?: string
  onClosePanel?: (sessionId: string) => void
  onDelete?: SessionDeleteHandler
  onAskConfirm?: SessionAskConfirm
}

export function ChatContextMenu({
  position,
  session,
  fullMessages,
  rewindAnchors,
  isRewindableUserMessage,
  isRewindableWithSnapshot,
  openRewindConfirm,
  buildPluginMenuItems,
  openSearch,
  scrollNavRef,
  onClose,
  onOpenSettingsPanel,
  onCloseGroupPanels,
  groupLabel,
  onClosePanel,
  onDelete,
  onAskConfirm,
}: ChatContextMenuProps) {
  const tChat: TFunction<'chat'> = useT('chat')
  const tRuntime: TFunction<'runtime'> = useT('runtime')
  const tNav: TFunction<'nav'> = useT('nav')
  const toast = useToast()

  return (
    <ContextMenu
      x={position.x}
      y={position.y}
      onClose={onClose}
      items={[
        ...(position.selection.trim()
          ? [
              {
                label: tChat('menu.copy'),
                icon: <IconCopy size={14} />,
                onClick: () => {
                  // The menu closes on click, so there is no inline
                  // affordance to flip: failure toasts, success stays
                  // silent like the native Ctrl+C this mirrors.
                  void writeClipboard(position.selection).then((ok) => {
                    if (!ok) toast.error(tRuntime('copy.failed'))
                  })
                },
              },
              { label: '' },
            ]
          : []),
        // Plugin selection-menu items (e.g. Translate) — injected above
        // "Search messages" when the user has a selection and a plugin
        // contributes a matching command.
        ...(() => {
          const pluginItems = buildPluginMenuItems(position.selection)
          return pluginItems.length > 0 ? [...pluginItems, { label: '' } as ContextMenuItem] : []
        })(),
        {
          label: tChat('menu.searchMessages'),
          icon: <IconSearch size={14} />,
          onClick: () => openSearch(position.selection),
        },
        { label: '' },
        {
          label: tChat('menu.prevUser'),
          icon: <IconArrowUp size={14} />,
          onClick: () => scrollNavRef.current?.prev(),
        },
        {
          label: tChat('menu.nextUser'),
          icon: <IconArrowDown size={14} />,
          onClick: () => scrollNavRef.current?.next(),
        },
        {
          // Replaces the removed floating jump-to-bottom button as the
          // away-state's way back. Always enabled: jumpToBottom no-ops
          // when the viewport is already at the bottom (the rAF loop
          // finds remaining ≈ 0 and finalizes).
          label: tChat('menu.scrollBottom'),
          icon: <IconArrowDownToLine size={14} />,
          onClick: () => scrollNavRef.current?.toBottom(),
        },
        { label: '' },
        // File-snapshot rewind: restore worktree files to their state
        // at the right-clicked user message. Requires a recorded
        // snapshot anchor — the server re-guards phase on the real POST
        // (409 if working, 410/412 for terminated/dormant).
        {
          label: tChat('menu.rewindFiles'),
          icon: <IconRotateCcw size={14} />,
          danger: true,
          disabled: !isRewindableWithSnapshot(position.targetId),
          title: !isRewindableUserMessage(position.targetId)
            ? tChat('menu.rewindNotUser')
            : !rewindAnchors.available
              ? tChat('menu.rewindNoSnapshots')
              : !rewindAnchors.anchorIds.has(position.targetId ?? '')
                ? tChat('menu.rewindNoSnapshot')
                : undefined,
          onClick: () => {
            const mid = position.targetId
            if (mid && isRewindableWithSnapshot(mid)) {
              openRewindConfirm(mid)
            }
          },
        } as ContextMenuItem,
        { label: '' },
        {
          label: tChat('menu.exportMarkdown'),
          icon: <IconFileText size={14} />,
          onClick: () => {
            exportConversation(fullMessages, sessionTitleOrFallback(session))
            toast.success(tRuntime('chat.exportedMarkdown'))
          },
        },
        {
          label: tChat('menu.exportJson'),
          icon: <IconFileCode size={14} />,
          onClick: () => {
            exportConversationJson(fullMessages, sessionTitleOrFallback(session))
            toast.success(tRuntime('chat.exportedJson'))
          },
        },
        { label: '' },
        ...(onOpenSettingsPanel
          ? [
              {
                label: tChat('menu.settings'),
                icon: <IconSettings size={14} />,
                onClick: () => onOpenSettingsPanel(session.id),
              },
            ]
          : []),
        // Deactivate the whole group: close every open panel in it while
        // keeping membership (App.closeGroupPanels). Distinct from the
        // "Remove from <group>" item below, which closes just this panel
        // and ungroups it. Only offered for grouped sessions.
        ...(onCloseGroupPanels && groupLabel
          ? [
              {
                label: tChat('menu.closeGroup', { name: groupLabel }),
                icon: <IconX size={14} />,
                onClick: () => onCloseGroupPanels(),
              },
            ]
          : []),
        ...(onClosePanel
          ? [
              {
                label: groupLabel
                  ? tChat('menu.removeFromGroup', { name: groupLabel })
                  : tChat('menu.closePanel'),
                icon: <IconX size={14} />,
                onClick: () => onClosePanel(session.id),
              },
            ]
          : []),
        // Delete the session entirely (same handler as the sidebar's
        // Delete). Always confirm first, even for empty scratch
        // sessions. Mirrors SessionContextMenu's Delete row.
        ...(onDelete
          ? [
              { label: '' },
              {
                label: tChat('menu.delete'),
                icon: <IconTrash size={14} />,
                danger: true,
                onClick: () => {
                  const title = sessionTitleOrFallback(session)
                  if (onAskConfirm) {
                    onAskConfirm({
                      title: tChat('menu.deleteTitle'),
                      message: (
                        <>
                          <p>{tChat('menu.deleteMessage', { name: title })}</p>
                          <p>{tChat('menu.deleteDetail')}</p>
                        </>
                      ),
                      confirmLabel: tChat('action.delete'),
                      destructive: true,
                      onConfirm: () => onDelete(session.id),
                    })
                    return
                  }
                  onDelete(session.id)
                },
              },
              { label: '' },
              permanentDeleteMenuItem(session, onDelete, tNav, onAskConfirm),
            ]
          : []),
      ]}
    />
  )
}
