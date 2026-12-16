// Workflow placeholder card — rendered in place of the default ToolUseBlock for
// Workflow tool calls (the multi-agent orchestration tool).
//
// Mirrors SubagentCard's shape (one-line summary: status, elapsed, child count)
// but reads from the Workflow context (workflowIndex — the full running +
// completed index) instead of the subagent index, and opens the
// WorkflowOverlay (two-column phase tree + messages) rather than the
// single-conversation SubagentOverlay.
//
// The card is the persistent inline entry point: once the Workflow's tool_result
// lands the record is KEPT (status flips to done/interrupted) so the overlay
// stays reopenable — same keep-on-complete discipline as SubagentCard.

import { Fragment, memo, type ReactNode } from 'react'
import { useWorkflowContext } from '../hooks/useWorkflowContext'
import { useEnterOnArrival } from '../hooks/useEnterOnArrival'
import { ElapsedTimer } from './ElapsedTimer'
import { HoverHint } from './HoverHint'
import { ToolResultSection, ToolTile } from './ToolCard'
import { SUBAGENT_STATUS_KEY, SUBAGENT_STATUS_TONE } from './subagent-status'
import { IconExternalLink, IconWorkflow } from './icons/ToolIcons'
import { useT } from '../i18n/useT'

interface Props {
  toolUseId: string
  /** Fallback label — shown when the Workflow hasn't been recorded in the
   *  index yet (stale state during a hard refresh, etc.). */
  fallbackLabel?: string
  searchQuery?: string
  activeMatchIdx?: number
}

export const WorkflowCard = memo(function WorkflowCard({ toolUseId, fallbackLabel, searchQuery, activeMatchIdx }: Props) {
  const t = useT('transcript')
  const ctx = useWorkflowContext()
  // When rendered outside a WorkflowProvider (tests, exports), fall back to a
  // minimal inline display rather than crashing — same defensive pattern as
  // SubagentCard.
  const record = ctx?.index.get(toolUseId)
  const status = record?.status ?? 'running'
  const label = record?.label ?? fallbackLabel ?? t('workflow.fallbackLabel')
  const startedAt = record?.startedAt
  const endedAt = record?.endedAt
  const result = record?.result
  const resultEntering = useEnterOnArrival(result)
  const childCount = record?.childAgents.length ?? 0
  const phaseCount = record?.phases.length ?? 0
  const isRunning = status === 'running'
  const remote = record?.remote === true
  const sessionUrl = record?.sessionUrl

  // The elapsed display self-ticks inside <ElapsedTimer> (a memoized leaf), so
  // a running workflow no longer re-renders this whole card once per second
  // inside the virtualized transcript.

  const statusLabel = t(SUBAGENT_STATUS_KEY[status])
  const statusTone = SUBAGENT_STATUS_TONE[status]

  const metaParts: ReactNode[] = []
  if (remote) {
    metaParts.push(
      <span key="remote" className="workflow-card-remote" title={t('workflow.remoteHint')}>
        {t('workflow.remote')}
      </span>,
    )
  }
  if (phaseCount > 0) {
    metaParts.push(
      <span key="phases" className="workflow-card-phase" title={t('workflow.phasesHint')}>
        {t.plural('workflow.phases', phaseCount, { count: phaseCount })}
      </span>,
    )
  }
  if (childCount > 0) {
    metaParts.push(
      <span key="agents" className="workflow-card-agents" title={t('workflow.agentsHint')}>
        {t.plural('workflow.agents', childCount, { count: childCount })}
      </span>,
    )
  }
  metaParts.push(
    <ElapsedTimer
      key="elapsed"
      startedAt={startedAt}
      endedAt={endedAt}
      live={isRunning}
      className="workflow-card-elapsed"
    />,
  )

  const handleOpen = () => {
    if (!ctx) return
    ctx.open(toolUseId)
  }

  return (
    <div className={`workflow-card file-card tool-card workflow-card-${status}`}>
      <button
        type="button"
        className="workflow-card-header file-card-main"
        onClick={handleOpen}
        disabled={!ctx}
        title={ctx ? t('workflow.openDetails', { label }) : t('workflow.detailsUnavailable')}
      >
        <span className="tool-card-icon" aria-hidden>
          <ToolTile tone="warn"><IconWorkflow /></ToolTile>
        </span>
        <span className="file-card-text">
          <span className="workflow-card-title file-card-name">{t('workflow.title')} · {label}</span>
          <span className="workflow-card-meta file-card-sub">
            {metaParts.map((part, i) => (
              <Fragment key={i}>{i > 0 ? ' · ' : null}{part}</Fragment>
            ))}
          </span>
        </span>
        <span className="tool-card-actions">
          <span className={`pill card-status-pill workflow-card-status is-${statusTone}`}>{statusLabel}</span>
          <span className="workflow-card-open" aria-hidden><IconExternalLink size={14} /></span>
        </span>
      </button>
      {remote && sessionUrl && (
        <HoverHint label={t('workflow.openRemoteHint', { url: sessionUrl })} side="top">
          <a
            className="workflow-card-remote-link"
            href={sessionUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
          >
            <IconExternalLink size={12} />
            <span>{t('workflow.openRemote')}</span>
          </a>
        </HoverHint>
      )}
      {result && <ToolResultSection result={result} entering={resultEntering} searchQuery={searchQuery} activeMatchIdx={activeMatchIdx} />}
    </div>
  )
})
