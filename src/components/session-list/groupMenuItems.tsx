// Group context-menu item definitions, shared by the two surfaces that offer
// group management: the sidebar's group pills (SessionList) and the
// header nav strip's group chips (App-level menu).
//
// The builder owns the item rows AND the confirm/prompt dialog copy (single
// source — the text must not drift between surfaces); the caller injects the
// dialog hosts via `dialogs` and the side effects (create/move/rename/delete)
// as plain callbacks.

import { ContextMenuItem } from '../ContextMenu'
import { IconChevronUp, IconChevronDown, IconPencil, IconPlus, IconTrash } from '../icons/ToolIcons'
import type { TFunction } from '../../i18n/useT'
import type { SessionGroup } from '../../types'

/** Dialog hosts the caller provides. Each opens the caller's dialog state;
 *  the builder only supplies the config (copy + onConfirm wiring). */
export interface GroupMenuDialogs {
  askConfirm: (config: {
    title: string
    message: React.ReactNode
    confirmLabel: string
    destructive?: boolean
    /** Uncontrolled opt-in checkbox — the dialog hands the live value to
     *  onConfirm so the builder stays stateless. */
    checkboxLabel?: string
    checkboxDefaultChecked?: boolean
    onConfirm: (checkboxChecked: boolean) => void | Promise<void>
  }) => void
  askPrompt: (config: {
    title: string
    message: React.ReactNode
    defaultValue: string
    confirmLabel: string
    placeholder?: string
    onConfirm: (value: string) => void | Promise<void>
  }) => void
}

/** Delete a group. `alsoDeleteSessions` mirrors the confirm dialog's opt-in
 *  checkbox: when false (the default) the sessions survive as ungrouped. */
export type GroupDeleteHandler = (groupId: string, opts?: { alsoDeleteSessions?: boolean }) => void

export function buildGroupContextMenuItems(opts: {
  group: SessionGroup
  canMoveUp: boolean
  canMoveDown: boolean
  /** Per-group capacity — the create row disables (with a full-count label)
   *  at capacity, matching handleAddToGroup's refuse-not-evict rule. */
  maxGroupSize: number
  onMove: (groupId: string, direction: 'up' | 'down') => void
  /** Opens the new-session dialog pre-targeted at this group. */
  onNewSession: (groupId: string) => void
  /** Called with the NEW name after the rename prompt confirms. */
  onRename: (groupId: string, name: string) => void
  onDelete: GroupDeleteHandler
  dialogs: GroupMenuDialogs
  t: TFunction<'nav'>
}): ContextMenuItem[] {
  const { group, canMoveUp, canMoveDown, maxGroupSize, onMove, onNewSession, onRename, onDelete, dialogs, t } = opts
  const full = group.sessionIds.length >= maxGroupSize
  // Deleting a group never deletes its sessions by default — they fall back to
  // the sidebar's Ungrouped section. The opt-in checkbox is the ONE way to
  // take the members with it, so "Delete group" can mean either and the copy
  // says which. Hidden for an empty group (nothing to delete).
  const memberCount = group.sessionIds.length
  const memberLabel = `${memberCount} ${t.plural('group.sessionsSuffix', memberCount)}`
  return [
    {
      label: full
        ? t('groupMenu.newSessionFull', {
            count: group.sessionIds.length,
            max: maxGroupSize,
          })
        : t('groupMenu.newSession'),
      icon: <IconPlus size={14} />,
      disabled: full,
      onClick: () => onNewSession(group.id),
    },
    { label: '' }, // separator (ContextMenu trims/merges)
    {
      label: t('menu.moveUp'),
      icon: <IconChevronUp size={14} />,
      disabled: !canMoveUp,
      onClick: () => onMove(group.id, 'up'),
    },
    {
      label: t('menu.moveDown'),
      icon: <IconChevronDown size={14} />,
      disabled: !canMoveDown,
      onClick: () => onMove(group.id, 'down'),
    },
    { label: '' }, // separator (ContextMenu trims/merges)
    {
      label: t('groupMenu.rename'),
      icon: <IconPencil size={14} />,
      onClick: () => {
        dialogs.askPrompt({
          title: t('groupMenu.renameTitle'),
          message: <p>{t('groupMenu.renameMessage', { name: group.name })}</p>,
          defaultValue: group.name,
          confirmLabel: t('groupMenu.renameConfirm'),
          placeholder: t('groupMenu.groupName'),
          onConfirm: async (value) => {
            onRename(group.id, value)
          },
        })
      },
    },
    {
      label: t('groupMenu.delete'),
      icon: <IconTrash size={14} />,
      danger: true,
      onClick: () => {
        dialogs.askConfirm({
          title: t('groupMenu.deleteTitle'),
          message: (
            <p>
              {t('groupMenu.deleteMessage', { name: group.name })}
              {memberCount > 0 ? (
                <> {t('groupMenu.deleteHasMembers', { members: memberLabel })}</>
              ) : (
                <> {t('groupMenu.deleteEmpty')}</>
              )}
            </p>
          ),
          confirmLabel: t('menu.delete.confirm'),
          destructive: true,
          checkboxLabel:
            memberCount > 0
              ? t('groupMenu.alsoDelete', { members: memberLabel })
              : undefined,
          checkboxDefaultChecked: false,
          onConfirm: async (alsoDeleteSessions) => {
            onDelete(group.id, { alsoDeleteSessions: !!alsoDeleteSessions })
          },
        })
      },
    },
  ]
}
