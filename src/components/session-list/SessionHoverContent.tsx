// Shared hover body for a session surface (sidebar card, nav-strip tab,
// titlebar tab). Renders the metadata the compact row no longer draws:
// status, a higher-precedence error, the working directory, and the
// model/message/viewer line.
//
// One component keeps the wording and order identical everywhere a session is
// hovered; the surfaces only choose the trigger and placement.

import { useT } from '../../i18n/useT'
import { providerLabel } from '../../utils/provider-display'
import { sessionHoverModel } from '../../utils/session-status'
import { HoverValue } from '../HoverPopover'
import { permissionModeLabel } from '../permission-mode-display'
import type { SessionInfo } from '../../types'

export function SessionHoverContent({
  session,
  statusText,
  slot,
}: {
  session: SessionInfo
  /** App-only state the SessionInfo does not carry (a resume in flight). */
  statusText?: string
  /** The sidebar card's open-panel slot; omitted on header-tab surfaces. */
  slot?: { index: number; focused: boolean } | null
}) {
  const tStatus = useT('status')
  const model = sessionHoverModel(session, tStatus, statusText)
  const pending = session.pendingPermissionCount ?? 0
  return (
    <div className="hover-pop-stack">
      <div className="hover-pop-status">{model.status}</div>
      {model.error !== null && (
        <div className="hover-pop-error">{tStatus('session.hover.error', { error: model.error })}</div>
      )}
      {model.cwd !== null && <div className="hover-pop-path">{model.cwd}</div>}
      <div className="hover-pop-meta">
        <HoverValue>{model.meta.model}</HoverValue>
        {' · '}
        <HoverValue>{model.meta.messages}</HoverValue>
        {model.meta.viewers !== null && (
          <>
            {' · '}
            <HoverValue>{model.meta.viewers}</HoverValue>
          </>
        )}
      </div>
      {slot != null && (
        <div>
          {tStatus('session.hover.slotLabel')} <HoverValue>{slot.index}</HoverValue> ·{' '}
          {tStatus(slot.focused ? 'session.hover.focused' : 'session.hover.open')}
          {' · '}
          {tStatus(slot.focused ? 'session.hover.refocusHint' : 'session.hover.focusHint', {
            index: slot.index,
          })}
        </div>
      )}
      <div>
        {tStatus('session.hover.providerLabel')}:{' '}
        <HoverValue>{providerLabel(session.provider, tStatus)}</HoverValue>
      </div>
      <div>
        {tStatus('session.hover.permissionModeLabel')}:{' '}
        <HoverValue>{permissionModeLabel(session.permissionMode ?? 'default', tStatus)}</HoverValue>
      </div>
      {pending > 0 && (
        <div>
          <HoverValue>{pending}</HoverValue>{' '}
          {tStatus.plural('session.hover.pendingRequestsSuffix', pending, { count: pending })}
        </div>
      )}
    </div>
  )
}