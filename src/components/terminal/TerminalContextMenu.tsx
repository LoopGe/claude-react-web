// Terminal right-click menu: Copy / Paste / Select all.
//
// Presentational: TerminalBody owns the position + selection snapshot and the
// clipboard actions (reads, writes, toasts, refocus). Mounted only while open,
// so the xterm body carries no menu state while the menu is closed.
// Right-click interception lives in TerminalBody's capture-phase listeners; by
// the time this renders, xterm's own right-click handler has been stopped.
//
// Focus stays in the (right-click-replacement) terminal textarea: ContextMenu
// defaults to autoFocus=false, and the floating-surface Escape handler
// (window capture) closes the menu before xterm sees the key, so Escape never
// leaks to the PTY. Each action refocuses the terminal in TerminalBody because
// clicking a menu button moves focus onto the button, which then unmounts.

import { ContextMenu } from '../ContextMenu'
import { IconCopy, IconDownload } from '../icons/ToolIcons'
import { useT } from '../../i18n/useT'

export interface TerminalMenuState {
  x: number
  y: number
  hasSelection: boolean
  selection: string
}

export interface TerminalContextMenuProps extends TerminalMenuState {
  /** True only while a shell generation is running — paste is a no-op sent
   *  through the channel's live-anchor guard otherwise. */
  canPaste: boolean
  onClose: () => void
  onCopy: (text: string) => void
  onPaste: () => void
  onSelectAll: () => void
}

export function TerminalContextMenu({
  x,
  y,
  hasSelection,
  selection,
  canPaste,
  onClose,
  onCopy,
  onPaste,
  onSelectAll,
}: TerminalContextMenuProps) {
  const t = useT('chat')

  return (
    <ContextMenu
      x={x}
      y={y}
      onClose={onClose}
      items={[
        {
          label: t('terminal.menu.copy'),
          icon: <IconCopy size={14} />,
          onClick: () => onCopy(selection),
          disabled: !hasSelection,
        },
        {
          label: t('terminal.menu.paste'),
          icon: <IconDownload size={14} />,
          onClick: onPaste,
          disabled: !canPaste,
        },
        {
          label: t('terminal.menu.selectAll'),
          onClick: onSelectAll,
        },
      ]}
    />
  )
}
