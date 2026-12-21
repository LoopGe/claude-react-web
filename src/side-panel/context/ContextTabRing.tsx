// Tiny context-usage ring shown in the Context side-panel tab label.

import { useSessionField } from '../../session-store/selectors'
import { contextUsageStats } from '../../utils/context-usage'

export function ContextTabRing({ sessionId }: { sessionId: string }) {
  const usage = useSessionField(sessionId, 'contextUsage')
  const stats = contextUsageStats(usage)
  const pct = stats.bounded == null ? 0 : Math.max(0, Math.min(100, stats.bounded))
  const level = stats.level === 'danger' ? ' danger' : stats.level === 'warn' ? ' warn' : ''
  return (
    <span className={`ctx-tab-ring${level}`} aria-hidden>
      <svg viewBox="0 0 16 16">
        <circle className="ctx-tab-ring-track" cx="8" cy="8" r="6" />
        <circle
          className="ctx-tab-ring-fill"
          cx="8"
          cy="8"
          r="6"
          pathLength={100}
          style={{ strokeDashoffset: 100 - pct }}
        />
      </svg>
    </span>
  )
}
