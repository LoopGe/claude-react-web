// Compact subagent summary — rendered in place of the default ToolUseBlock
// for Agent / Task / Explore calls. Its details controls open SubagentOverlay,
// which owns the full conversation, tool history, and result; the inline card only
// summarizes current work and never grows with the number of child tools.

import { Fragment, memo, useMemo, type ReactNode } from 'react'
import { useSubagentContext } from '../hooks/useSubagentContext'
import { useBackgroundTool } from '../hooks/useBackgroundTool'
import { useEnterOnArrival } from '../hooks/useEnterOnArrival'
import { ElapsedTimer } from './ElapsedTimer'
import { HoverHint } from './HoverHint'
import { BackgroundToolButton, ToolTile } from './ToolCard'
import { GridClipEnter } from './GridClipEnter'
import type { SubagentChildCall } from '../session-store/types'
import { SUBAGENT_STATUS_KEY, SUBAGENT_STATUS_TONE } from './subagent-status'
import { IconBot, IconChevronRight } from './icons/ToolIcons'
import { useT } from '../i18n/useT'

interface Props {
  toolUseId: string
  /** Fallback label — shown when the subagent hasn't been recorded in
   *  the index yet (stale state during a hard refresh, etc.). */
  fallbackLabel?: string
}

export const SubagentCard = memo(function SubagentCard({ toolUseId, fallbackLabel }: Props) {
  const t = useT('transcript')
  const ctx = useSubagentContext()
  // Session-level per-tool background action (same context the Bash card
  // reads). Only used for synchronous subagents.
  const backgroundTool = useBackgroundTool()
  // When rendered outside a SubagentProvider (e.g. tests, exports), fall
  // back to a minimal inline display rather than crashing.
  const record = ctx?.index.get(toolUseId)
  const status = record?.status ?? 'running'
  const label = record?.label ?? fallbackLabel ?? t('subagent.fallbackLabel')
  const startedAt = record?.startedAt
  const endedAt = record?.endedAt
  const isAsync = record?.isAsync
  // 'pending' is still in-flight but the parent turn has ended, so the timer
  // stays frozen at the last-known endedAt. Child activity can continue.
  const isRunning = status === 'running' || status === 'background'

  const showActions = record != null && status === 'running' && !isAsync && backgroundTool
  const actionsEntering = useEnterOnArrival(showActions ? record : null)

  // Pre-computed in the reducer's updateIndexes — no message scanning needed.
  const toolCount = record?.toolCount ?? 0
  const childToolCalls = record?.childToolCalls
  const latestChild = useMemo(() => {
    if (!isRunning && status !== 'pending') return undefined
    const calls = childToolCalls ?? []
    let latest: SubagentChildCall | undefined = calls[calls.length - 1]
    // Parallel calls can settle out of order. Prefer the newest still-running
    // call over a newer settled one so the activity line never looks idle
    // while one of the subagent's tools is actually still in flight.
    for (let i = calls.length - 1; i >= 0; i--) {
      if (calls[i].status === 'running') {
        latest = calls[i]
        break
      }
    }
    return latest
  }, [childToolCalls, isRunning, status])

  const handleOpen = () => {
    if (!ctx) return
    ctx.open(toolUseId)
  }

  const statusLabel = t(SUBAGENT_STATUS_KEY[status])
  const metaParts: ReactNode[] = []
  if (isAsync != null) {
    metaParts.push(
      <HoverHint
        key="mode"
        label={isAsync ? t('subagent.asyncHint') : t('subagent.syncHint')}
        side="top"
      >
        <span className={`subagent-card-mode subagent-card-mode-${isAsync ? 'async' : 'sync'}`}>
          {isAsync ? t('subagent.async') : t('subagent.sync')}
        </span>
      </HoverHint>,
    )
  }
  metaParts.push(
    <ElapsedTimer
      key="elapsed"
      startedAt={startedAt}
      endedAt={endedAt}
      live={isRunning}
      className="subagent-card-elapsed"
    />,
  )
  if (toolCount > 0) {
    metaParts.push(
      <span
        key="tools"
        className="subagent-card-tools"
        title={`${toolCount} ${t.plural('subagent.tool', toolCount)}`}
      >
        {toolCount} {t.plural('subagent.tool', toolCount)}
      </span>,
    )
  }

  return (
    <div className={`subagent-card file-card tool-card subagent-card-${status}`}>
      <div className="subagent-card-header file-card-main">
        <button
          type="button"
          className="subagent-card-details"
          onClick={handleOpen}
          disabled={!ctx}
          title={ctx ? t('subagent.openDetails', { label }) : t('subagent.detailsUnavailable')}
        >
          <span className="tool-card-icon" aria-hidden>
            <ToolTile tone="warn"><IconBot /></ToolTile>
          </span>
          <span className="file-card-text">
            <span className="subagent-card-label file-card-name">{label}</span>
            <span className="subagent-card-meta file-card-sub">
              {metaParts.map((part, i) => (
                <Fragment key={i}>{i > 0 ? ' · ' : null}{part}</Fragment>
              ))}
            </span>
          </span>
        </button>
        <span className="tool-card-actions">
          <span
            className={`pill card-status-pill subagent-card-status is-${SUBAGENT_STATUS_TONE[status]}`}
            role="img"
            aria-label={t('subagent.statusAria', { status })}
          >
            {statusLabel}
          </span>
          {showActions && (
            <GridClipEnter entering={actionsEntering}>
              <div className="subagent-card-background-action">
                <BackgroundToolButton
                  onClick={() => backgroundTool(toolUseId)}
                  title={t('tool.backgroundHint')}
                  ariaLabel={t('tool.backgroundAria')}
                />
              </div>
            </GridClipEnter>
          )}
          <button
            type="button"
            className="icon-btn subagent-card-open"
            onClick={handleOpen}
            disabled={!ctx}
            title={ctx ? t('subagent.openDetails', { label }) : t('subagent.detailsUnavailable')}
            aria-label={ctx ? t('subagent.openDetails', { label }) : t('subagent.detailsUnavailable')}
          >
            <IconChevronRight size={14} />
          </button>
        </span>
      </div>
      {/* One non-interactive activity line. The full ordered tool history and
          every result remain available through the header's detail drawer. */}
      {latestChild && (
        <div
          className={`subagent-card-latest subagent-child-row-${latestChild.status}`}
          aria-busy={latestChild.status === 'running' || undefined}
        >
          <span
            className={`subagent-child-dot subagent-child-dot-${latestChild.status}${latestChild.status === 'running' ? ' subagent-child-dot-pulse' : ''}`}
            aria-hidden
          />
          <span className="subagent-child-name">{latestChild.toolName}</span>
          {latestChild.argSummary && <span className="subagent-child-arg">{latestChild.argSummary}</span>}
        </div>
      )}
    </div>
  )
})
