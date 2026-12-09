// The turn-level Work Run summary row (L2 density control).
//
// One row per contiguous run of process rows between visible boundaries. It
// owns only the header; expanded members stay ordinary Virtuoso rows, so the
// transcript never nests its virtualization. The row is deliberately quieter
// than ToolGroupCard: a summary band, not a second card chrome.

import { memo, useMemo } from 'react'
import { ElapsedTimer } from '../ElapsedTimer'
import { IconChevronDown, IconChevronRight } from '../icons/ToolIcons'
import { useT } from '../../i18n/useT'
import { formatElapsed } from '../../utils/format'
import type { WorkRun } from './work-run'

/** How many count categories fit the summary line before the +N tail. */
const SUMMARY_PART_CAP = 3

export const WorkRunRow = memo(function WorkRunRow({
  workRun,
  onToggle,
}: {
  workRun: WorkRun
  onToggle: (open: boolean) => void
}) {
  const t = useT('transcript')
  const summary = workRun.summary
  const steps = summary.rows

  const title = workRun.state === 'running'
    ? t('workRun.running')
    : workRun.state === 'failed'
      ? t.plural('workRun.failed', steps, { count: steps })
      : workRun.state === 'stopped'
        ? t.plural('workRun.stopped', steps, { count: steps })
        : t.plural('workRun.worked', steps, { count: steps })

  const { parts, overflow } = useMemo(() => {
    const all: string[] = []
    if (summary.commands > 0) {
      all.push(t.plural('workRun.commands', summary.commands, { count: summary.commands }))
    }
    if (summary.reads > 0) {
      all.push(t.plural('workRun.reads', summary.reads, { count: summary.reads }))
    }
    if (summary.edits > 0) {
      all.push(t.plural('workRun.edits', summary.edits, { count: summary.edits }))
    }
    if (summary.subagents > 0) {
      all.push(t.plural('workRun.subagents', summary.subagents, { count: summary.subagents }))
    }
    if (summary.thoughts > 0) {
      all.push(t.plural('workRun.thoughts', summary.thoughts, { count: summary.thoughts }))
    }
    if (summary.monitors > 0) {
      all.push(t.plural('workRun.monitors', summary.monitors, { count: summary.monitors }))
    }
    if (summary.replies > 0) {
      all.push(t.plural('workRun.replies', summary.replies, { count: summary.replies }))
    }
    // No category counts (e.g. only generic/MCP calls): fall back to the
    // total so the header still says something quantitative.
    if (all.length === 0 && summary.toolCalls > 0) {
      all.push(t.plural('workRun.toolCalls', summary.toolCalls, { count: summary.toolCalls }))
    }
    return {
      parts: all.slice(0, SUMMARY_PART_CAP),
      overflow: Math.max(0, all.length - SUMMARY_PART_CAP),
    }
  }, [t, summary])

  const counts = [
    ...parts,
    ...(overflow > 0 ? [t('workRun.more', { count: overflow })] : []),
  ].join(` ${t('workRun.separator')} `)

  const duration = workRun.state === 'running' ? (
    <ElapsedTimer
      startedAt={workRun.startedAt}
      live
      fallbackToMount
      className="work-run-duration"
    />
  ) : summary.durationMs !== undefined ? (
    <span className="work-run-duration">{formatElapsed(summary.durationMs)}</span>
  ) : null

  const ariaLabel = counts === '' ? title : `${title} ${t('workRun.separator')} ${counts}`

  return (
    <div
      className="work-run-card"
      data-component="work-run"
      data-work-run-id={workRun.id}
      data-work-run-state={workRun.state}
      data-work-run-open={workRun.open ? 'true' : 'false'}
    >
      <button
        type="button"
        className="work-run-toggle"
        data-testid="work-run-toggle"
        aria-expanded={workRun.open}
        aria-label={ariaLabel}
        onClick={() => onToggle(!workRun.open)}
      >
        <span className="work-run-chevron" aria-hidden>
          {workRun.open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
        </span>
        <span className="work-run-dot" data-state={workRun.state} aria-hidden />
        <span className="work-run-title">{title}</span>
        {counts !== '' && <span className="work-run-counts">{counts}</span>}
        {duration}
      </button>
    </div>
  )
})