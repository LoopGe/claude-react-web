// Shared hover body for a session surface (sidebar card, nav-strip tab,
// titlebar tab). Renders the metadata the compact row no longer draws:
// status, a higher-precedence error, the working directory, and the
// model/message/viewer line.
//
// One component keeps the wording and order identical everywhere a session is
// hovered; the surfaces only choose the trigger and placement.

import { useT } from '../../i18n/useT'
import { sessionHoverModel } from '../../utils/session-status'
import { HoverValue } from '../HoverPopover'
import { permissionModeLabel } from '../permission-mode-display'
import { leadTeamRootId, useTeamAttention } from '../../team/team-attention'
import type { SessionInfo } from '../../types'

export function SessionHoverContent({
  session,
  statusText,
}: {
  session: SessionInfo
  /** App-only state the SessionInfo does not carry (a resume in flight). */
  statusText?: string
}) {
  const tStatus = useT('status')
  const tChat = useT('chat')
  const model = sessionHoverModel(session, tStatus, statusText)
  const pending = session.pendingPermissionCount ?? 0
  const teamRootId = leadTeamRootId(session)
  const teamAttention = useTeamAttention(teamRootId)
  const working = teamAttention.workingMembers.length
  const showTeamLine = teamRootId !== null && teamAttention.memberCount > 0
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
      {showTeamLine && (
        <div className="hover-pop-team">
          {tChat(working > 0 ? 'team.attention.hoverWorking' : 'team.attention.hover', {
            members: teamAttention.memberCount,
            running: teamAttention.liveMembers.length,
            working,
            approvals: teamAttention.pendingApprovals,
            unread: teamAttention.unread,
          })}
        </div>
      )}
    </div>
  )
}