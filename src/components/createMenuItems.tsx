// Create-menu item definitions shared by the sidebar, header nav strip and
// desktop titlebar. The optional default-session row appears on every surface
// that wires onNewDefaultSession (all three create entry points do), so the
// menus stay consistent. Same contract as groupMenuItems — the builder owns
// the item rows AND the create-group prompt copy so the surfaces cannot drift;
// the caller injects the dialog host and the side effects as plain callbacks.

import { ContextMenuItem } from './ContextMenu'
import { IconMessageCircle, IconFolder } from './icons/ToolIcons'
import type { PromptRequest } from '../hooks/useDialogHosts'
import type { TFunction } from '../i18n/useT'

export function buildCreateMenuItems(opts: {
  t: TFunction<'nav'>
  onNewSession: () => void
  /** Immediate create from server defaults. When omitted the menu keeps the
   *  two-row form; every create entry point supplies it. */
  onNewDefaultSession?: () => void
  /** Called with the NEW name after the create prompt confirms. */
  onCreateGroup: (name: string) => void
  askPrompt: (config: PromptRequest) => void
  /** Park both New session rows (e.g. the titlebar is at panel capacity).
   *  New group… stays available — it consumes no panel slot. */
  newSessionDisabled?: boolean
}): ContextMenuItem[] {
  const { t, onNewSession, onNewDefaultSession, onCreateGroup, askPrompt, newSessionDisabled = false } = opts
  return [
    {
      label: t('createMenu.newSession'),
      icon: <IconMessageCircle size={14} />,
      disabled: newSessionDisabled,
      onClick: () => onNewSession(),
    },
    ...(onNewDefaultSession
      ? [{
          label: t('createMenu.newDefault'),
          icon: <IconMessageCircle size={14} />,
          disabled: newSessionDisabled,
          onClick: () => onNewDefaultSession(),
        }]
      : []),
    {
      label: t('createMenu.newGroup'),
      icon: <IconFolder size={14} />,
      onClick: () => {
        askPrompt({
          title: t('createMenu.promptTitle'),
          message: <p>{t('createMenu.promptMessage')}</p>,
          defaultValue: '',
          confirmLabel: t('action.create'),
          placeholder: t('createMenu.promptPlaceholder'),
          onConfirm: async (value) => {
            onCreateGroup(value)
          },
        })
      },
    },
  ]
}
