// The turn-level Work Run summary row (L2 density control).
//
// One row per contiguous run of process rows between visible boundaries. The
// header owns the run's member rows and renders them inside an
// AnimatedCollapse body — the same height-animation primitive ToolGroupCard
// uses — so expanding/collapsing tweens the card's height instead of jumping.
// The members are no longer separate Virtuoso rows; the body is one measured
// box, and the transcript's fold-lockstep (collapse-animation) already knows
// how to pace an AnimatedCollapse.

import { memo, useId, useMemo, useRef, type ReactNode } from 'react'
import { AnimatedCollapse } from '../AnimatedCollapse'
import { ElapsedTimer } from '../ElapsedTimer'
import { ToolTile } from '../ToolCard'
import { IconChevronRight, IconGauge } from '../icons/ToolIcons'
import { useT } from '../../i18n/useT'
import { formatElapsed } from '../../utils/format'
import type { TranscriptRow } from './transcript-rows'
import type { WorkRun } from './work-run'

/** How many count categories fit the summary line before the +N tail. */
const SUMMARY_PART_CAP = 3

export const WorkRunRow = memo(function WorkRunRow({
  workRun,
  onToggle,
  renderBody,
}: {
  workRun: WorkRun
  onToggle: (open: boolean) => void
  /** Render the member rows for the body. Called only once the body has been
   *  mounted (first open), so a historical collapsed run stays header-only. */
  renderBody: (rows: readonly TranscriptRow[]) => ReactNode
}) {
  const t = useT('transcript')
  const summary = workRun.summary
  const steps = summary.rows
  const bodyId = useId()
  const bodyOpen = workRun.open || workRun.liveTail > 0
  // ToolGroupCard's everOpened pattern: a run that has never been open is a
  // header-only row; after the first open the body stays mounted so the exit
  // height tween has content (and the members keep their inner state).
  const everOpenedRef = useRef(bodyOpen)
  if (bodyOpen) everOpenedRef.current = true
  const bodyMounted = everOpenedRef.current
  // While a run is live but not expanded, the body is the live-tail preview.
  // Once expanded it owns the full member list. Keep the last tail rows while
  // a running run closes on completion: AnimatedCollapse renders live children
  // during the exit tween (unmountOnExit=false), so switching to the full list
  // there would flash the run's first rows as the body collapses.
  const tailRows = workRun.state === 'running' && !workRun.open
    ? workRun.memberRows.slice(-workRun.liveTail)
    : null
  const closingTailRowsRef = useRef<readonly TranscriptRow[] | null>(tailRows)
  if (tailRows !== null) closingTailRowsRef.current = tailRows
  else if (workRun.open) closingTailRowsRef.current = null
  const bodyRows = tailRows
    ?? (workRun.open ? workRun.memberRows : (closingTailRowsRef.current ?? workRun.memberRows))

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
    // Generic/MCP calls are real work even when they match no category.
    const categorized = summary.commands + summary.reads + summary.edits + summary.subagents
    const otherTools = Math.max(0, summary.toolCalls - categorized)
    if (otherTools > 0) {
      all.push(t.plural('workRun.toolCalls', otherTools, { count: otherTools }))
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

  return (
    <div
      className="work-run-card"
      data-component="work-run"
      data-work-run-id={workRun.id}
      data-work-run-state={workRun.state}
      data-work-run-open={workRun.open ? 'true' : 'false'}
      data-work-run-body-open={bodyOpen ? 'true' : 'false'}
    >
      <button
        type="button"
        className="work-run-toggle file-card-main"
        data-testid="work-run-toggle"
        aria-expanded={workRun.open}
        aria-controls={bodyMounted ? bodyId : undefined}
        onClick={() => onToggle(!workRun.open)}
      >
        <span className="tool-card-icon" aria-hidden>
          <ToolTile tone="neutral"><IconGauge /></ToolTile>
        </span>
        <span className="file-card-text">
          <span className="work-run-title file-card-name">{title}</span>
          {(counts !== '' || duration != null) && (
            <span className="file-card-sub">
              {counts !== '' && <span className="work-run-counts">{counts}</span>}
              {counts !== '' && duration != null && ' · '}
              {duration}
            </span>
          )}
        </span>
        <span className="tool-card-actions">
          <span className="work-run-dot" data-state={workRun.state} aria-hidden />
          <span className="work-run-chevron" aria-hidden>
            <IconChevronRight size={14} />
          </span>
        </span>
      </button>
      <AnimatedCollapse
        open={bodyOpen}
        appear
        unmountOnExit={false}
        className="work-run-collapse"
        contentClassName="work-run-body"
        id={bodyId}
        animateResize
      >
        {bodyMounted ? renderBody(bodyRows) : null}
      </AnimatedCollapse>
    </div>
  )
})