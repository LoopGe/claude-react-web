// Shared ⋯ row menu items for an installed plugin. The installed card and the
// Connectors pane render the same actions, so the two lists cannot drift.
import type { TFunction } from '../../i18n/useT'
import type { ContextMenuItem } from '../ContextMenu'
import { IconInfo, IconTrash } from '../icons/ToolIcons'

export function installedPluginMenuItems(
  t: TFunction<'pluginCenter'>,
  actions: { busy: boolean; onOpen: () => void; onRequestRemove: () => void },
): ContextMenuItem[] {
  return [
    {
      label: t('card.details'),
      icon: <IconInfo size={14} />,
      onClick: actions.onOpen,
    },
    {
      label: `${t('page.removeConfirm')}…`,
      icon: <IconTrash size={14} />,
      danger: true,
      disabled: actions.busy,
      onClick: actions.onRequestRemove,
    },
  ]
}
