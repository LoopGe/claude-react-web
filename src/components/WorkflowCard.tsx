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

import { memo } from 'react'
import { useWorkflowContext } from '../hooks/useWorkflowContext'
import { useEnterOnArrival } from '../hooks/useEnterOnArrival'
import { ElapsedTimer } from './ElapsedTimer'
import { HoverHint } from './HoverHint'
import { ToolResultSection } from './ToolCard'
import {
  IconCheck,
  IconCircleDot,
  IconAlertTriangle,
  IconChevronRight,
  IconExternalLink,
  IconWorkflow,
} from './icons/ToolIcons'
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

  const statusIcon =
    status === 'running' ? <IconCircleDot size={12} />
    : status === 'done' ? <IconCheck size={12} />
    : <IconAlertTriangle size={12} />

  const handleOpen = () => {
    if (!ctx) return
    ctx.open(toolUseId)
  }

  return (
    <div className={`workflow-card workflow-card-${status}`}>
      <button
        type="button"
        className="workflow-card-header"
        onClick={handleOpen}
        disabled={!ctx}
        title={ctx ? t('workflow.openDetails', { label }) : t('workflow.detailsUnavailable')}
      >
        <span className="workflow-card-marker" aria-hidden><IconChevronRight size={12} /></span>
        <span className="workflow-card-icon" aria-hidden><IconWorkflow size={14} /></span>
        <span className="workflow-card-title">{t('workflow.title')}</span>
        <span className="workflow-card-label">{label}</span>
        <span className="workflow-card-meta">
          {remote && (
            <span className="workflow-card-remote" title={t('workflow.remoteHint')}>
              {t('workflow.remote')}
            </span>
          )}
          {phaseCount > 0 && (
            <span className="workflow-card-phase" title={t('workflow.phasesHint')}>
              {t.plural('workflow.phases', phaseCount, { count: phaseCount })}
            </span>
          )}
          {childCount > 0 && (
            <span className="workflow-card-agents" title={t('workflow.agentsHint')}>
              {t.plural('workflow.agents', childCount, { count: childCount })}
            </span>
          )}
          <span className="workflow-card-status" aria-label={status}>
            {statusIcon}
          </span>
          <ElapsedTimer
            startedAt={startedAt}
            endedAt={endedAt}
            live={isRunning}
            className="workflow-card-elapsed"
          />
          <span className="workflow-card-open" aria-hidden><IconExternalLink size={12} /></span>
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
