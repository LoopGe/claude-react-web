// The turn-level Work Run summary row (L2 density control).
//
// One row per contiguous run of process rows between visible boundaries. The
// header is a quiet one-line summary (opencode-style) and owns the run's
// member rows inside an AnimatedCollapse body — the same height-animation
// primitive ToolGroupCard uses — so expanding/collapsing tweens the card's
// height instead of jumping. The body is a timeline: member rows are grouped
// by tool kind (commands / reads / edits / …) under one hairline rail.
//
// The members are not separate Virtuoso rows; the body is one measured box,
// and the transcript's fold-lockstep (collapse-animation) already knows how
// to pace an AnimatedCollapse.

import { memo, useId, useMemo, useRef, type ReactNode } from 'react'
import { AnimatedCollapse } from '../AnimatedCollapse'
import { ElapsedTimer } from '../ElapsedTimer'
import { IconChevronRight } from '../icons/ToolIcons'
import { useT } from '../../i18n/useT'
import { formatElapsed } from '../../utils/format'
import type { TranscriptRow } from './transcript-rows'
import { workRunRowGroup, type WorkRun, type WorkRunRowGroup } from './work-run'
import { WorkRunToolContext } from './work-run-tool-context'

/** How many count categories fit the summary line before the +N tail. */
const SUMMARY_PART_CAP = 3

const GROUP_LABEL_KEY = {
  commands: 'workRun.group.commands',
  reads: 'workRun.group.reads',
  edits: 'workRun.group.edits',
  subagents: 'workRun.group.subagents',
  thoughts: 'workRun.group.thoughts',
  replies: 'workRun.group.replies',
  monitors: 'workRun.group.monitors',
  other: 'workRun.group.other',
} as const satisfies Record<WorkRunRowGroup, string>

export const WorkRunRow = memo(function WorkRunRow({
  workRun,
  onToggle,
  renderBody,
}: {
  workRun: WorkRun
  onToggle: (open: boolean) => void
  /** Render the member rows for the body. Called only once the body has been
   *  mounted (first open), so a collapsed run stays header-only. */
  renderBody: (rows: readonly TranscriptRow[]) => ReactNode
}) {
  const t = useT('transcript')
  const summary = workRun.summary
  const steps = summary.rows
  const bodyId = useId()
  const bodyOpen = workRun.open
  // ToolGroupCard's everOpened pattern: a run that has never been open is a
  // header-only row; after the first open the body stays mounted so the exit
  // height tween has content (and the members keep their inner state).
  const everOpenedRef = useRef(bodyOpen)
  if (bodyOpen) everOpenedRef.current = true
  const bodyMounted = everOpenedRef.current
  const bodyRows = workRun.memberRows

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

  const title = workRun.state === 'failed'
    ? t.plural('workRun.failed', steps, { count: steps })
    : workRun.state === 'stopped'
      ? t.plural('workRun.stopped', steps, { count: steps })
      : counts !== ''
        ? counts
        : workRun.state === 'running'
          ? t('workRun.running')
          : t.plural('workRun.worked', steps, { count: steps })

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

  // Group member rows by tool kind, preserving first-appearance group order
  // and chronological order inside each group.
  const groupMap = new Map<WorkRunRowGroup, TranscriptRow[]>()
  for (const row of bodyRows) {
    const kind = workRunRowGroup(row)
    const list = groupMap.get(kind)
    if (list) list.push(row)
    else groupMap.set(kind, [row])
  }
  const groups = [...groupMap.entries()].map(([kind, rows]) => ({ kind, rows }))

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
        className="work-run-toggle"
        data-testid="work-run-toggle"
        aria-expanded={workRun.open}
        aria-controls={bodyMounted ? bodyId : undefined}
        onClick={() => onToggle(!workRun.open)}
      >
        <span className="work-run-title">{title}</span>
        {duration}
        <span className="work-run-chevron" aria-hidden>
          <IconChevronRight size={14} />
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
        {bodyMounted ? (
          <WorkRunToolContext.Provider value={true}>
            <div className="work-run-timeline">
              {groups.map((group) => (
                <div className="work-run-group" key={group.kind}>
                  <div className="work-run-group-label">
                    <span>{t(GROUP_LABEL_KEY[group.kind])}</span>
                    <span className="work-run-group-count">{group.rows.length}</span>
                  </div>
                  <div className="work-run-group-rows">
                    {renderBody(group.rows)}
                  </div>
                </div>
              ))}
            </div>
          </WorkRunToolContext.Provider>
        ) : null}
      </AnimatedCollapse>
    </div>
  )
})
