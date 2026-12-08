// Per-session Tasks overlay — live view of every background task the
// session owns: backgrounded Bash commands, subagents (including
// skip_transcript "ambient" ones that never appear in the transcript),
// and workflows. Mirrors the GitPanel overlay pattern: mounted inside
// the Chat panel behind a `.tasks-overlay` backdrop whose click-outside
// / Escape handling is the shared <Overlay> component.
//
// Data source is the dedicated `tasks` WS channel — the server folds
// task_started / task_updated / task_progress / task_notification frames
// into TaskRecordUi state and pushes whole-array snapshots. The panel
// reads the mirrored list straight from the session store (useSessionField),
// so it re-renders only when the task list actually changes.
//
// Actions:
//   - Stop a running task (POST /sessions/:id/tasks/:taskId/stop) — the
//     SDK emits a terminal task_notification which flips the row via the
//     normal snapshot path; no optimistic state here.

import { memo, useCallback, useRef, useState } from 'react'
import { useSessionField, useSessionTaskCounts } from '../session-store/selectors'
import { api } from '../hooks/useApi'
import { useToast } from '../hooks/useToast'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { useMergedRef } from '../utils/mergedRef'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { AnimatedCollapse } from './AnimatedCollapse'
import { useCountUp } from '../hooks/useCountUp'
import { ElapsedTimer } from './ElapsedTimer'
import { HoverHint } from './HoverHint'
import { formatElapsed } from '../utils/format'
import type { TaskRecordUi } from '../types'
import { isSubagentTask, isTerminalTaskStatus } from '../../shared/tasks.js'
import { SubagentTranscriptDialog } from './SubagentTranscriptDialog'
import { IconChevronsUpDown, IconEye, IconFileText, IconLoader, IconX } from './icons/ToolIcons'
import { taskResource } from '../../shared/resource-address'
import { useOptionalOpenResource } from '../resources/context'
import { TaskStatusIcon, TaskTypeIcon } from './task-parts'
import { TaskResultView } from './TaskResultView'
import { TaskOutputPane } from './TaskOutputPane'
import { formatError } from '../utils/format-error'
import { useT } from '../i18n/useT'

/** A run with a byte lane: only shell / monitor produce stdout+stderr; a
 *  subagent's progress rides its transcript instead. */
function isShellLane(task: TaskRecordUi): boolean {
  return task.taskType === 'shell' || task.taskType === 'monitor'
}

/** Live elapsed span for a running row, rendered inside the meta line.
 *  Terminal rows render a static formatElapsed span instead. The shared
 *  <ElapsedTimer> owns the isolation (only its own text node re-renders). */
const RowTimer = memo(function RowTimer({ startedAt }: { startedAt?: number }) {
  return <ElapsedTimer startedAt={startedAt} live className="tasks-row-timer" />
})

/** On-demand body for a task's completion output. Mounted only while the
 *  row's expand toggle is open — a background command can emit megabytes
 *  of stdout, and tasks-snapshot re-renders this row often. The toggle
 *  itself lives in the row-end control cluster beside .tasks-row-view
 *  (spec §3.8: the two are the row's "see more" affordances), so the
 *  expand state rides TaskRow and gates this block. */

export const TasksPanel = memo(function TasksPanel({
  sessionId,
  cwd,
  panelVisible = true,
  liveOutputSupported = true,
  onClose,
}: {
  sessionId: string
  /** Session working directory — forwarded to the transcript dialog so its
   *  tool rows can resolve relative paths. */
  cwd?: string
  panelVisible?: boolean
  /** Provider can stream a running shell/monitor's stdout/stderr. Claude
   *  sessions pass false and keep the terminal-result-only UI. */
  liveOutputSupported?: boolean
  onClose: () => void
}) {
  const t = useT('tasks')
  const tasks = useSessionField(sessionId, 'tasks')
  const setPanelOs = useOverlayScrollbar({ autoHide: 'leave' })
  const scrollRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const scrollRefMerged = useMergedRef(scrollRef, setPanelOs)
  const toast = useToast()
  const [stopping, setStopping] = useState<Set<string>>(new Set())
  const [transcript, setTranscript] = useState<{ agentId: string; label: string } | null>(null)

  // A terminal SUBAGENT task's taskId is the Agent's agentId (the watcher /
  // task_started seed it from the SDK), which keys the on-disk
  // subagents/agent-<id>.jsonl transcript. Only those rows offer the
  // disk-transcript viewer — shell tasks and ambient housekeeping have none.
  const openTranscript = useCallback(
    (task: TaskRecordUi) => setTranscript({ agentId: task.taskId, label: task.description || task.taskId }),
    [],
  )

  const stopTask = useCallback(
    async (taskId: string) => {
      setStopping((prev) => new Set(prev).add(taskId))
      try {
        await api.post(`/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/stop`, {})
      } catch (err) {
        const msg = formatError(err)
        toast.error(t('panel.stopFailed', { message: msg }))
        setStopping((prev) => {
          const next = new Set(prev)
          next.delete(taskId)
          return next
        })
      }
      // On success the terminal task_notification flips the row via the
      // tasks-snapshot path; leave the stop button disabled (spinner)
      // until then. A wedged notification is recovered by closing the panel.
    },
    [sessionId, toast, t],
  )

  const active = tasks.filter((t) => !isTerminalTaskStatus(t.status))
  const finished = tasks.filter((t) => isTerminalTaskStatus(t.status))
  // The header count comes from the SHARED indicator selector, not from
  // `active.length`: the panel lists ambient housekeeping (the SDK says it may
  // appear in a tasks panel) but must not COUNT it, because the WorkingBubble
  // pill reads the same selector and the two numbers have to agree. The
  // ambient remainder is surfaced separately instead of being folded in.
  const { indicator: indicatorCount } = useSessionTaskCounts(sessionId)
  const ambientActive = active.length - indicatorCount
  const animatedActive = Math.round(useCountUp(indicatorCount, 300))

  // The scroll region grows/shrinks as task rows mount/unmount from WS
  // snapshots; tween its height instead of jumping. The measure caps at the
  // card ceiling (pin-independent) so a short panel does not overshoot and
  // snap. `.tasks-panel-body` is the content-sized wrapper the observer
  // watches; the key also drives the tween without ResizeObserver. A row's
  // result fold (AnimatedCollapse below) owns its own height motion — the
  // hook stands down for it and follows natively (see claimCollapseMotionInside).
  const measureScrollHeight = useCallback(() => {
    const box = scrollRef.current
    const content = bodyRef.current
    const card = box?.closest('.tasks-panel') as HTMLElement | null
    if (!box || !content || !card) return null
    return measureCappedContentHeight(box, content, card)
  }, [])
  useAutoHeightTransition(scrollRef, `${active.length}|${finished.length}`, {
    measureTargetHeight: measureScrollHeight,
    observe: bodyRef,
  })

  return (
    <aside className="tasks-panel" role="region" aria-label={t('panel.aria')}>
      <header className="tasks-panel-header">
        <span className="tasks-panel-title">{t('panel.title')}</span>
        <span className="tasks-panel-count">
          {animatedActive > 0 ? t('panel.running', { count: animatedActive }) : t('panel.idle')}
          {ambientActive > 0 && (
            <HoverHint label={t('panel.ambientHint')} side="top">
              <span className="tasks-panel-count-ambient">
                {' '}{t('panel.ambient', { count: ambientActive })}
              </span>
            </HoverHint>
          )}
        </span>
        <span className="tasks-panel-spacer" />
        <button className="icon-btn tasks-panel-icon-btn" onClick={onClose} aria-label={t('action.close')}>
          <IconX size={14} />
        </button>
      </header>
      {/* Scroll region is a CHILD of the card, mirroring GitPanel. The overlay
          scrollbar attaches its track to the scroller's PARENT, so a scroller
          that IS the card (even when the card is centered inside a much wider
          overlay backdrop) would leave the track pinned to the backdrop's
          right edge. Nesting it makes the parent the card, whose right edge is
          where the thumb belongs. */}
      <div className="tasks-panel-scroll" ref={scrollRefMerged}>
        <div className="tasks-panel-body" ref={bodyRef}>
          {tasks.length === 0 && (
            <div className="tasks-panel-empty">{t('panel.empty')}</div>
          )}
          {active.length > 0 && (
            <section className="tasks-panel-section">
              {active.map((t) => (
                <TaskRow key={`${t.taskId}:${t.runId ?? ''}`} sessionId={sessionId} task={t} panelVisible={panelVisible} liveOutputSupported={liveOutputSupported} stopping={stopping.has(t.taskId)} onStop={stopTask} onViewTranscript={openTranscript} />
              ))}
            </section>
          )}
          {finished.length > 0 && (
            <section className="tasks-panel-section">
              <div className="tasks-panel-section-title">{t('panel.finished')}</div>
              {finished.map((t) => (
                <TaskRow key={`${t.taskId}:${t.runId ?? ''}`} sessionId={sessionId} task={t} panelVisible={panelVisible} liveOutputSupported={liveOutputSupported} stopping={false} onStop={stopTask} onViewTranscript={openTranscript} />
              ))}
            </section>
          )}
        </div>
      </div>
      {transcript && (
        <SubagentTranscriptDialog
          sessionId={sessionId}
          agentId={transcript.agentId}
          label={transcript.label}
          visible={panelVisible}
          cwd={cwd}
          onClose={() => setTranscript(null)}
        />
      )}
    </aside>
  )
})

const TaskRow = memo(function TaskRow({
  sessionId,
  task,
  panelVisible,
  liveOutputSupported,
  stopping,
  onStop,
  onViewTranscript,
}: {
  sessionId: string
  task: TaskRecordUi
  panelVisible: boolean
  /** Provider can stream a running shell/monitor's stdout+stderr. */
  liveOutputSupported: boolean
  stopping: boolean
  onStop: (taskId: string) => void
  onViewTranscript?: (task: TaskRecordUi) => void
}) {
  const t = useT('tasks')
  const openResource = useOptionalOpenResource()
  const terminal = isTerminalTaskStatus(task.status)
  // A subagent row opens the transcript viewer. On the native provider the
  // taskId IS the Agent's agentId, so a RUNNING row can be watched live (the
  // hub serves live frames; the on-disk JSONL may not exist yet). Claude only
  // has the finished on-disk read, so it stays terminal-gated there.
  const canViewTranscript = (terminal || liveOutputSupported) && isSubagentTask(task)
  // The expand gate uses result metadata so a paged result does not depend on
  // its inline preview being present. On a native row with a byte lane the
  // OUTPUT pane is the richer surface (whole spool + exit code) and the capped
  // model string is already in the transcript as the completion injection, so
  // the result toggle is dropped there. Claude rows are untouched. The lane
  // needs `liveOutputSupported`, which claude never declares.
  const resultBodyPresent = (task.resultRef?.totalChars ?? task.result?.length ?? 0) > 0
  const hasResultBody = terminal && !(liveOutputSupported && isShellLane(task)) && resultBodyPresent
  // Only a shell / monitor run has a byte lane; a subagent's progress rides
  // its transcript instead.
  const hasOutputLane = liveOutputSupported && isShellLane(task)
  // Expand state rides the row because the toggle lives in the row-end
  // control cluster while the body nests under the row content.
  const [resultOpen, setResultOpen] = useState(false)
  const [outputOpen, setOutputOpen] = useState(false)
  // Elapsed readout for the meta line: running rows tick live; terminal rows
  // freeze at the recorded delta (a terminal row without endedAt shows none).
  const elapsedNode = task.startedAt == null ? null
    : terminal
      ? (task.endedAt != null
          ? <span className="tasks-row-timer tasks-row-timer-final">{formatElapsed(Math.max(0, task.endedAt - task.startedAt))}</span>
          : null)
      : <RowTimer startedAt={task.startedAt} />
  return (
    <div className={`tasks-row${terminal ? ' tasks-row-terminal' : ''}`}>
      <div className="tasks-row-head">
        <span className="tasks-row-icon">
          <TaskStatusIcon status={task.status} />
        </span>
        <HoverHint
          label={task.subagentType ?? task.workflowName ?? task.taskType}
          side="top"
          disabled={!(task.subagentType ?? task.workflowName ?? task.taskType)}
        >
          <span className="tasks-row-type">
            <TaskTypeIcon task={task} />
          </span>
        </HoverHint>
        <span className="tasks-row-main">
          <HoverHint label={task.description} side="top" disabled={!task.description}>
            <span className="tasks-row-desc">
              {task.description || task.taskId}
            </span>
          </HoverHint>
          {((task.subagentType || task.workflowName || task.taskType) || elapsedNode) && (
            <span className="tasks-row-meta">
              {[task.subagentType ?? task.workflowName ?? task.taskType, task.isBackgrounded ? t('row.background') : null, task.skipTranscript || task.ambient ? t('row.ambient') : null, task.reason === 'worker_restart' ? t('row.workerRestarted') : null]
                .filter(Boolean)
                .join(' · ')}
              {elapsedNode && (task.subagentType || task.workflowName || task.taskType) && ' · '}
              {elapsedNode}
            </span>
          )}
          {task.progressSummary && <span className="tasks-row-summary">{task.progressSummary}</span>}
          {task.resourceLinks && task.resourceLinks.length > 0 && (
            <HoverHint
              label={(
                <div className="hover-pop-stack">
                  {task.resourceLinks.map((r) => <div key={r.uri}>{r.uri}</div>)}
                </div>
              )}
              side="top"
            >
              <span className="tasks-row-summary">
                {task.resourceLinks.map((r) => r.title ?? r.name).join(', ')}
              </span>
            </HoverHint>
          )}
        </span>
        {openResource && (
          <HoverHint label={t('row.openPreviewHint', { label: task.description || task.taskId })} side="top">
            <button
              type="button"
              className="icon-btn tasks-row-open"
              aria-label={t('row.openPreviewAria')}
              onClick={() => openResource(sessionId, taskResource(sessionId, task.taskId))}
            >
              <IconEye size={12} />
            </button>
          </HoverHint>
        )}
        {canViewTranscript && onViewTranscript && (
          <HoverHint label={t('row.transcriptHint', { label: task.description || task.taskId })} side="top">
            <button
              type="button"
              className="icon-btn tasks-row-view"
              aria-label={t('row.transcriptAria')}
              onClick={() => onViewTranscript(task)}
            >
              <IconFileText size={12} />
            </button>
          </HoverHint>
        )}
        {hasOutputLane && (
          <HoverHint
            label={outputOpen ? t('row.hideOutput') : terminal ? t('row.showOutput') : t('row.watchOutput')}
            side="top"
          >
            <button
              type="button"
              className="icon-btn tasks-row-output-toggle"
              aria-label={outputOpen ? t('row.hideOutput') : t('row.showOutput')}
              aria-pressed={outputOpen}
              onClick={() => setOutputOpen((v) => !v)}
            >
              <IconChevronsUpDown size={12} />
            </button>
          </HoverHint>
        )}
        {hasResultBody && (
          <HoverHint label={resultOpen ? t('row.hideOutput') : t('row.showOutput')} side="top">
            <button
              type="button"
              className="icon-btn tasks-row-result-toggle"
              aria-label={resultOpen ? t('row.hideOutput') : t('row.showOutput')}
              aria-pressed={resultOpen}
              onClick={() => setResultOpen((v) => !v)}
            >
              <IconChevronsUpDown size={12} />
            </button>
          </HoverHint>
        )}
        {!terminal && (
          <HoverHint label={t('row.stopHint', { label: task.description || task.taskId })} side="top">
            <button
              type="button"
              className="icon-btn tasks-row-stop"
              disabled={stopping}
              onClick={() => onStop(task.taskId)}
            >
              {stopping ? <IconLoader size={12} className="tasks-row-spin" /> : <IconX size={12} />}
            </button>
          </HoverHint>
        )}
      </div>
      {/* Expanded bodies live BELOW the header row and span the row's full
          inner width — inside .tasks-row-main they were boxed into the title
          column, ~80px short of the row's right edge. */}
      {hasOutputLane && (
        <AnimatedCollapse open={outputOpen} animateResize className="tasks-row-output-collapse">
          {outputOpen && (
            <TaskOutputPane
              sessionId={sessionId}
              taskId={task.taskId}
              {...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {})}
              enabled={panelVisible}
            />
          )}
        </AnimatedCollapse>
      )}
      {hasResultBody && (
        <AnimatedCollapse open={resultOpen} animateResize className="tasks-row-result-collapse">
          {resultOpen && <TaskResultView sessionId={sessionId} task={task} enabled={panelVisible} />}
        </AnimatedCollapse>
      )}
    </div>
  )
})
