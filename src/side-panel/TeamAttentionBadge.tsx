// Team side-tab badge: unread team messages + pending teammate approvals for
// the session's team root. Mirrors RunningBadge's compact count pill; renders
// nothing when there is no attention needed. Hidden members' pending/permission
// activity and member→lead messages surface here without opening the Team page.

import { useT } from '../i18n/useT'
import { useTeamAttention } from '../team/team-attention'

export function TeamAttentionBadge({ rootId, className = 'side-tab-badge' }: { rootId: string; className?: string }) {
  const t = useT('chat')
  const summary = useTeamAttention(rootId)
  if (summary.total <= 0) return null
  const parts: string[] = []
  if (summary.unread > 0) {
    parts.push(t.plural('team.attention.unread', summary.unread, { count: summary.unread }))
  }
  if (summary.pendingApprovals > 0) {
    parts.push(t.plural('team.attention.approvals', summary.pendingApprovals, { count: summary.pendingApprovals }))
  }
  const label = parts.join(' · ')
  return (
    <span className={`${className} team-attention-badge`} aria-label={label} title={label}>
      {summary.total > 9 ? '9+' : summary.total}
    </span>
  )
}
