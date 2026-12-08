// Show / hide the side panel. Sits at the right end of the session header
// (the visible chat's header row), next to the panel it controls. Carries the
// session's in-flight count so running work stays visible while the panel is
// hidden. Renders nothing without a dock (narrow viewports).

import { useContext } from 'react'
import { HoverHint } from '../components/HoverHint'
import { IconSidebar } from '../components/icons/ToolIcons'
import { formatCombo } from '../utils/format-combo'
import { SidePanelToggleContext } from './dock-context'
import { RunningBadge } from './RunningBadge'
import { useT } from '../i18n/useT'

export function SidePanelToggle({ sessionId }: { sessionId: string }) {
  const t = useT('chat')
  const control = useContext(SidePanelToggleContext)
  if (!control) return null
  const { open, toggle } = control
  const label = open ? t('sidePanel.hide') : t('sidePanel.show')
  return (
    <HoverHint label={`${label} (${formatCombo('mod+alt+b')})`} side="bottom" align="end">
      <button
        type="button"
        className={`btn btn-icon-sm side-panel-toggle${open ? ' active' : ''}`}
        aria-label={label}
        aria-pressed={open}
        // The session header is a drag handle; a press here is a click.
        onPointerDown={(event) => event.stopPropagation()}
        onClick={toggle}
      >
        <IconSidebar size={15} />
        <RunningBadge sessionId={sessionId} />
      </button>
    </HoverHint>
  )
}
