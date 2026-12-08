// In-flight task / subagent count. Its own component so task churn
// re-renders the badge, not the panel or the header around it.

import { useRunningCount } from './useRunningCount'

export function RunningBadge({ sessionId, className = 'side-badge' }: { sessionId: string; className?: string }) {
  const count = useRunningCount(sessionId)
  if (count === 0) return null
  return (
    <span className={className} aria-label={`${count} running`}>
      {count > 9 ? '9+' : count}
    </span>
  )
}
