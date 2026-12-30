// Bell button + notification settings popover.
//
// One header button owns both notification switches: clicking the bell opens
// a small anchored popover with two rows — desktop notifications (the
// `notifications.toggle` master switch) and notification sound (the
// localStorage-backed chime preference). Folding the sound switch into the
// bell menu avoids adding a second toolbar icon; the bell glyph and the
// `active` class still reflect the desktop-notification state at a glance.

import { useRef, useState } from 'react'
import type { UseNotifications } from '../hooks/useNotifications'
import { useT } from '../i18n/useT'
import { notificationTooltip } from '../utils/notifications'
import { AnchoredPopover } from './AnchoredPopover'
import { HoverHint } from './HoverHint'
import { Switch } from './Switch'
import { IconBell, IconBellOff } from './icons/ToolIcons'

interface Props {
  notifications: UseNotifications
  soundEnabled: boolean
  onToggleSound: () => void
}

/** One labeled switch row; `label` drives the visible text and the switch's
 *  accessible name so the two cannot drift. */
function ToggleRow({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string
  checked: boolean
  disabled?: boolean
  onChange: (next: boolean) => void
}) {
  return (
    <div className="notification-menu-row">
      <span className="notification-menu-label">{label}</span>
      <Switch label={label} checked={checked} disabled={disabled} onChange={onChange} />
    </div>
  )
}

export function NotificationMenu({ notifications, soundEnabled, onToggleSound }: Props) {
  const tNav = useT('nav')
  const tRuntime = useT('runtime')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const unsupported = notifications.permission === 'unsupported'
  const close = () => setOpen(false)

  return (
    <>
      <HoverHint
        label={notificationTooltip(notifications.permission, notifications.enabled, tRuntime)}
        side="bottom"
        align="end"
      >
        <button
          ref={triggerRef}
          type="button"
          className={`btn btn-icon ${notifications.enabled ? 'active' : ''}`}
          onClick={() => setOpen((v) => !v)}
          aria-label={tNav('shell.notificationsAria')}
          aria-haspopup="dialog"
          aria-expanded={open}
        >
          <span className={`notification-icon ${notifications.enabled ? 'enabled' : 'disabled'}`}>
            <IconBell size={16} className="slot-morph notification-icon-bell" />
            <IconBellOff size={16} className="slot-morph notification-icon-bell-off" />
          </span>
        </button>
      </HoverHint>
      {open && (
        <AnchoredPopover
          className="notification-menu"
          ariaLabel={tNav('shell.notificationsAria')}
          triggerRef={triggerRef}
          placement="below"
          align="end"
          onClose={close}
        >
          <ToggleRow
            label={tRuntime('notify.menu.desktop')}
            checked={notifications.enabled}
            disabled={unsupported}
            onChange={(next) => void notifications.toggle(next)}
          />
          <ToggleRow
            label={tRuntime('notify.menu.sound')}
            checked={soundEnabled}
            onChange={() => onToggleSound()}
          />
        </AnchoredPopover>
      )}
    </>
  )
}
