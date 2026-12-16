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
// The list is a compact master view; a task's output lives on its own
// detail page (the approved "A" structure). Rows never grow inline, so the
// roster keeps one reading rhythm however chatty a background run gets.
//
// Actions:
//   - Stop a running task (POST /sessions/:id/tasks/:taskId/stop) — the
//     SDK emits a terminal task_notification which flips the row via the
//     normal snapshot path; no optimistic state here.
//   - Copy a task result, open its subagent transcript, or open the task
//     preview — all from the row menu or the detail footer.

import { memo, useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useCountUp } from '../hooks/useCountUp'
import { useSessionField, useSessionTaskCounts } from '../session-store/selectors'
import { api } from '../hooks/useApi'
import { useToast } from '../hooks/useToast'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { useMergedRef } from '../utils/mergedRef'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { ElapsedTimer } from './ElapsedTimer'
import { HoverHint } from './HoverHint'
import { formatElapsed } from '../utils/format'
import type { TaskRecordUi } from '../types'
import { isSubagentTask, isTerminalTaskStatus } from '../../shared/tasks.js'
import { SubagentTranscriptDialog } from './SubagentTranscriptDialog'
import type { TranscriptDetailMode } from '../../shared/transcript-detail'
import { IconArrowLeft, IconChevronRight, IconCopy, IconEye, IconFileText, IconLoader, IconX } from './icons/ToolIcons'
import { taskResource } from '../../shared/resource-address'
import { useOptionalOpenResource } from '../resources/context'
import { TaskStatusIcon, TaskTypeIcon } from './task-parts'
import { TaskResultView } from './TaskResultView'
import { TaskOutputPane } from './TaskOutputPane'
import { formatError } from '../utils/format-error'
import { useT, type TFunction } from '../i18n/useT'
import { RowMenu } from './RowMenu'
import type { ContextMenuItem } from './ContextMenu'
import { Markdown } from './Markdown'
import { stripAnsi } from '../utils/ansi'
import { writeClipboard } from '../hooks/useCopy'
import type { TasksKey } from '../../shared/i18n/dictionaries/en/tasks'

type TaskFilter = 'all' | 'running' | 'finished'

const STATUS_LABEL: Record<TaskRecordUi['status'], TasksKey> = {
  pending: 'row.status.pending',
  running: 'row.status.running',
  completed: 'row.status.completed',
  failed: 'row.status.failed',
  killed: 'row.status.killed',
  stopped: 'row.status.stopped',
  paused: 'row.status.paused',
}

const FILTERS: { id: TaskFilter; label: TasksKey }[] = [
  { id: 'all', label: 'panel.filterAll' },
  { id: 'running', label: 'panel.filterRunning' },
  { id: 'finished', label: 'panel.filterFinished' },
]

/** A run with a byte lane: only shell / monitor produce stdout+stderr; a
 *  subagent's progress rides its transcript instead. */
function isShellLane(task: TaskRecordUi): boolean {
  return task.taskType === 'shell' || task.taskType === 'monitor'
}

function isLiveStatus(status: TaskRecordUi['status']): boolean {
  return status === 'running' || status === 'pending'
}

/** Turn one markdown/ANSI line into list-preview prose. The roster is not a
 *  report surface: heading hashes, bold markers and colour codes all read as
 *  noise at 12px. Code fences and rules are skipped rather than shown empty. */
function previewLine(raw: string): string {
  let line = raw.trim()
  if (!line || /^(?:```|~~~)/.test(line) || /^[-=_*]{3,}$/.test(line)) return ''
  line = line.replace(/^#{1,6}\s+/, '')
  line = line.replace(/^(?:[-*+>]|\d+[.)])\s+/, '')
  line = line.replace(/\*\*|__|`/g, '')
  return line.replace(/\s+/g, ' ').trim()
}

/** One-line result preview for the compact list. The value is capped here as
 *  well as by CSS: a single-line JSON result would otherwise hand the DOM the
 *  whole megabyte just to clip it. */
function taskPreview(task: TaskRecordUi, t: TFunction<'tasks'>): string | null {
  if (!isTerminalTaskStatus(task.status)) return null
  const result = task.result
  if (result) {
    for (const raw of stripAnsi(result).split(/\r?\n/)) {
      const line = previewLine(raw)
      if (line) return line.length > 240 ? line.slice(0, 240) : line
    }
  }
  return task.resultRef?.hasResult ? t('row.resultAvailable') : null
}

function taskKindLabel(task: TaskRecordUi, t: TFunction<'tasks'>): string {
  if (task.subagentType) return `${t('row.kind.agent')} · ${task.subagentType}`
  if (task.workflowName) return `${t('row.kind.workflow')} · ${task.workflowName}`
  if (isSubagentTask(task)) return t('row.kind.agent')
  switch (task.taskType) {
    case 'shell': return t('row.kind.shell')
    case 'monitor': return t('row.kind.monitor')
    case 'workflow': return t('row.kind.workflow')
    default: return t('row.kind.task')
  }
}

/** Live elapsed span for a running row, rendered inside the meta line.
 *  Terminal rows render a static formatElapsed span instead. The shared
 *  <ElapsedTimer> owns the isolation (only its own text node re-renders). */
const RowTimer = memo(function RowTimer({ startedAt }: { startedAt?: number }) {
  return <ElapsedTimer startedAt={startedAt} live className="tasks-row-timer" />
})

export const TasksPanel = memo(function TasksPanel({
  sessionId,
  cwd,
  transcriptDetail,
  panelVisible = true,
  liveOutputSupported = true,
  onClose,
}: {
  sessionId: string
  /** Session working directory — forwarded to the transcript dialog so its
   *  tool rows can resolve relative paths. */
  cwd?: string
  /** Owning session's resolved transcript detail mode. */
  transcriptDetail?: TranscriptDetailMode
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
  const backRef = useRef<HTMLButtonElement>(null)
  const listScrollTopRef = useRef(0)
  const toast = useToast()
  const [stopping, setStopping] = useState<Set<string>>(new Set())
  const [transcript, setTranscript] = useState<{ agentId: string; label: string } | null>(null)
  const [filter, setFilter] = useState<TaskFilter>('all')
  const [finishedCollapsed, setFinishedCollapsed] = useState(false)
  const [detailId, setDetailId] = useState<string | null>(null)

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

  const copyResult = useCallback(
    async (task: TaskRecordUi) => {
      if (!task.result) return
      const ok = await writeClipboard(task.result)
      if (ok) toast.success(t('action.copiedConfirmation'))
      else toast.error(t('panel.copyFailed'))
    },
    [toast, t],
  )

  const active = tasks.filter((task) => !isTerminalTaskStatus(task.status))
  const finished = tasks.filter((task) => isTerminalTaskStatus(task.status))
  const liveActive = active.some((task) => isLiveStatus(task.status))
  // The header count comes from the SHARED indicator selector, not from
  // `active.length`: the panel lists ambient housekeeping (the SDK says it may
  // appear in a tasks panel) but must not COUNT it, because the WorkingBubble
  // pill reads the same selector and the two numbers have to agree. The
  // ambient remainder is surfaced separately instead of being folded in.
  const { indicator: indicatorCount } = useSessionTaskCounts(sessionId)
  const ambientActive = active.length - indicatorCount
  const animatedActive = Math.round(useCountUp(indicatorCount, 300))

  // A snapshot is the full authority. If a focused record is evicted while
  // its detail page is open, fall back to the list instead of leaving a stale
  // page (and never let a later same-id record silently reopen it).
  const detailTask = detailId ? tasks.find((task) => task.taskId === detailId) : undefined
  useEffect(() => {
    if (detailId && !detailTask) setDetailId(null)
  }, [detailId, detailTask])

  const openDetail = useCallback((taskId: string) => {
    listScrollTopRef.current = scrollRef.current?.scrollTop ?? 0
    setDetailId(taskId)
  }, [])

  const closeDetail = useCallback(() => setDetailId(null), [])

  // Opening a detail page starts at its top; going back restores the roster
  // position the user left. The back control takes focus on open so keyboard
  // users land on the one control that exits the page.
  useEffect(() => {
    const box = scrollRef.current
    if (!box) return
    if (detailId) {
      box.scrollTop = 0
      backRef.current?.focus({ preventScroll: true })
    } else if (listScrollTopRef.current > 0) {
      box.scrollTop = listScrollTopRef.current
      listScrollTopRef.current = 0
    }
  }, [detailId])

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
  useAutoHeightTransition(
    scrollRef,
    `${active.length}|${finished.length}|${detailId ?? 'list'}|${filter}|${finishedCollapsed ? 'folded' : 'open'}`,
    {
      measureTargetHeight: measureScrollHeight,
      observe: bodyRef,
    },
  )

  const chooseFilter = (next: TaskFilter) => {
    setFilter(next)
    if (next === 'finished') setFinishedCollapsed(false)
  }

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
          {finished.length > 0 && (
            <span className="tasks-panel-count-finished">
              {' · '}{t('panel.finishedCount', { count: finished.length })}
            </span>
          )}
        </span>
        <span className="tasks-panel-spacer" />
        <button className="icon-btn tasks-panel-icon-btn" onClick={onClose} aria-label={t('action.close')}>
          <IconX size={14} />
        </button>
      </header>
      {tasks.length > 0 && !detailTask && (
        <div className="tasks-panel-filters" role="group" aria-label={t('panel.filterAria')}>
          {FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="tasks-panel-filter"
              aria-pressed={filter === item.id}
              onClick={() => chooseFilter(item.id)}
            >
              {t(item.label)}
            </button>
          ))}
        </div>
      )}
      {/* Scroll region is a CHILD of the card, mirroring GitPanel. The overlay
          scrollbar attaches its track to the scroller's PARENT, so a scroller
          that IS the card (even when the card is centered inside a much wider
          overlay backdrop) would leave the track pinned to the backdrop's
          right edge. Nesting it makes the parent the card, whose right edge is
          where the thumb belongs. */}
      <div className="tasks-panel-scroll" ref={scrollRefMerged}>
        <div className="tasks-panel-body" ref={bodyRef}>
          {detailTask ? (
            <TaskDetail
              sessionId={sessionId}
              task={detailTask}
              panelVisible={panelVisible}
              liveOutputSupported={liveOutputSupported}
              stopping={stopping.has(detailTask.taskId)}
              backRef={backRef}
              onBack={closeDetail}
              onStop={stopTask}
              onCopy={copyResult}
              onViewTranscript={openTranscript}
            />
          ) : (
            <>
              {tasks.length === 0 && (
                <div className="tasks-panel-empty">{t('panel.empty')}</div>
              )}
              {tasks.length > 0 && filter === 'running' && active.length === 0 && (
                <div className="tasks-panel-empty">{t('panel.emptyRunning')}</div>
              )}
              {tasks.length > 0 && filter === 'finished' && finished.length === 0 && (
                <div className="tasks-panel-empty">{t('panel.emptyFinished')}</div>
              )}
              {active.length > 0 && filter !== 'finished' && (
                <section className="tasks-panel-section">
                  <div className="tasks-panel-section-title tasks-panel-section-head">
                    {liveActive && <span className="side-live-dot" aria-hidden />}
                    <span>{t('panel.active')}</span>
                    <span className="tasks-panel-section-count">{active.length}</span>
                  </div>
                  {active.map((task) => (
                    <TaskRow
                      key={`${task.taskId}:${task.runId ?? ''}`}
                      sessionId={sessionId}
                      task={task}
                      liveOutputSupported={liveOutputSupported}
                      stopping={stopping.has(task.taskId)}
                      onStop={stopTask}
                      onOpen={openDetail}
                      onCopy={copyResult}
                      onViewTranscript={openTranscript}
                    />
                  ))}
                </section>
              )}
              {finished.length > 0 && filter !== 'running' && (
                <section className="tasks-panel-section">
                  <div className="tasks-panel-section-title tasks-panel-section-head">
                    <button
                      type="button"
                      className="tasks-panel-section-toggle"
                      aria-expanded={!finishedCollapsed}
                      aria-label={t('row.finishedToggle')}
                      onClick={() => setFinishedCollapsed((collapsed) => !collapsed)}
                    >
                      <IconChevronRight
                        size={12}
                        className="tasks-panel-section-chevron"
                        data-collapsed={finishedCollapsed || undefined}
                      />
                      <span>{t('panel.finished')}</span>
                      <span className="tasks-panel-section-count">{finished.length}</span>
                    </button>
                  </div>
                  {!finishedCollapsed && finished.map((task) => (
                    <TaskRow
                      key={`${task.taskId}:${task.runId ?? ''}`}
                      sessionId={sessionId}
                      task={task}
                      liveOutputSupported={liveOutputSupported}
                      stopping={false}
                      onStop={stopTask}
                      onOpen={openDetail}
                      onCopy={copyResult}
                      onViewTranscript={openTranscript}
                    />
                  ))}
                </section>
              )}
            </>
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
          transcriptDetail={transcriptDetail}
          onClose={() => setTranscript(null)}
        />
      )}
    </aside>
  )
})

/** One compact roster row. The whole head is a mouse target; the labeled
 *  View control is the keyboard path, and the ⋯ menu owns the secondary
 *  actions (the old icon row forced four targets into every task). */
const TaskRow = memo(function TaskRow({
  sessionId,
  task,
  liveOutputSupported,
  stopping,
  onStop,
  onOpen,
  onCopy,
  onViewTranscript,
}: {
  sessionId: string
  task: TaskRecordUi
  /** Provider can stream a running shell/monitor's stdout/stderr. */
  liveOutputSupported: boolean
  stopping: boolean
  onStop: (taskId: string) => void
  onOpen: (taskId: string) => void
  onCopy: (task: TaskRecordUi) => void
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
  const preview = taskPreview(task, t)
  const label = task.description || task.taskId

  const menuItems: ContextMenuItem[] = []
  if (terminal && task.result) {
    menuItems.push({
      label: t('row.copyResult'),
      icon: <IconCopy size={14} />,
      onClick: () => onCopy(task),
    })
  }
  if (canViewTranscript && onViewTranscript) {
    menuItems.push({
      label: t('row.openTranscript'),
      icon: <IconFileText size={14} />,
      onClick: () => onViewTranscript(task),
    })
  }
  if (openResource) {
    menuItems.push({
      label: t('row.openPreview'),
      icon: <IconEye size={14} />,
      onClick: () => openResource(sessionId, taskResource(sessionId, task.taskId)),
    })
  }
  if (!terminal) {
    if (menuItems.length > 0) menuItems.push({})
    menuItems.push({
      label: t('row.stop'),
      icon: <IconX size={14} />,
      danger: true,
      disabled: stopping,
      onClick: () => onStop(task.taskId),
    })
  }

  const elapsedNode = task.startedAt == null ? null
    : terminal
      ? (task.endedAt != null
          ? <span className="tasks-row-timer tasks-row-timer-final">{formatElapsed(Math.max(0, task.endedAt - task.startedAt))}</span>
          : null)
      : <RowTimer startedAt={task.startedAt} />

  return (
    <div
      className={`tasks-row${terminal ? ' tasks-row-terminal' : ' tasks-row-active'}`}
      data-task-id={task.taskId}
    >
      <div
        className="tasks-row-head"
        onClick={(event) => {
          // Nested controls (View / ⋯) own their clicks; the head is the
          // mouse shortcut for the rest of the row.
          if ((event.target as Element).closest('button')) return
          onOpen(task.taskId)
        }}
      >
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
          <HoverHint label={label} side="top" disabled={!task.description}>
            <span className="tasks-row-desc">
              {label}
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
          {preview && <span className="tasks-row-summary" title={preview}>{preview}</span>}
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
        <span className="tasks-row-actions">
          <button
            type="button"
            className="tasks-row-view-link"
            aria-label={t('row.viewHint', { label })}
            onClick={() => onOpen(task.taskId)}
          >
            {t('row.view')}
            <IconChevronRight size={12} aria-hidden />
          </button>
          {menuItems.length > 0 && <RowMenu label={t('row.more')} items={menuItems} />}
        </span>
      </div>
    </div>
  )
})

/** The task's own page. It owns the result body (markdown report, paged
 *  result, or live output pane) and keeps the roster untouched behind it. */
const TaskDetail = memo(function TaskDetail({
  sessionId,
  task,
  panelVisible,
  liveOutputSupported,
  stopping,
  backRef,
  onBack,
  onStop,
  onCopy,
  onViewTranscript,
}: {
  sessionId: string
  task: TaskRecordUi
  panelVisible: boolean
  liveOutputSupported: boolean
  stopping: boolean
  backRef: RefObject<HTMLButtonElement | null>
  onBack: () => void
  onStop: (taskId: string) => void
  onCopy: (task: TaskRecordUi) => void
  onViewTranscript?: (task: TaskRecordUi) => void
}) {
  const t = useT('tasks')
  const openResource = useOptionalOpenResource()
  const terminal = isTerminalTaskStatus(task.status)
  const label = task.description || task.taskId
  const canViewTranscript = (terminal || liveOutputSupported) && isSubagentTask(task)
  const hasOutputLane = liveOutputSupported && isShellLane(task)
  const hasResult = (task.result?.length ?? 0) > 0 || (task.resultRef?.totalChars ?? 0) > 0
  // Full subagent reports render as prose; paged results still go through the
  // pre-based viewer so a page boundary can never break a code fence.
  const reportText = isSubagentTask(task) && task.result && task.resultRef?.projection !== 'partial'
    ? task.result
    : null

  return (
    <section className="tasks-detail" role="region" aria-label={t('row.detailAria', { label })}>
      <div className="tasks-detail-bar">
        <button
          ref={backRef}
          type="button"
          className="tasks-detail-back"
          aria-label={t('row.backHint')}
          onClick={onBack}
        >
          <IconArrowLeft size={14} aria-hidden />
          {t('row.back')}
        </button>
      </div>
      <header className="tasks-detail-header">
        <div className="tasks-detail-title">{label}</div>
        <div className="tasks-detail-chips">
          <span className="pill tasks-detail-chip tasks-detail-chip-kind">
            <TaskTypeIcon task={task} />
            {taskKindLabel(task, t)}
          </span>
          <span className="pill tasks-detail-chip tasks-detail-chip-status" data-status={task.status}>
            {isLiveStatus(task.status) && <span className="side-live-dot" aria-hidden />}
            {t(STATUS_LABEL[task.status])}
          </span>
          {task.startedAt != null && (
            <span className="pill tasks-detail-chip tasks-detail-chip-time">
              <ElapsedTimer
                startedAt={task.startedAt}
                endedAt={task.endedAt}
                live={!terminal}
              />
            </span>
          )}
        </div>
      </header>

      {!terminal && (
        <div className="tasks-detail-running">
          <span className="tasks-detail-running-icon">
            <TaskStatusIcon status={task.status} />
          </span>
          <span className="tasks-detail-running-text">
            {t(task.status === 'running' || task.status === 'pending' ? 'row.runningFallback' : 'row.activeFallback')}
          </span>
          <button
            type="button"
            className="btn tasks-detail-stop"
            disabled={stopping}
            onClick={() => onStop(task.taskId)}
          >
            {stopping ? <IconLoader size={12} className="tasks-row-spin" /> : <IconX size={12} />}
            {t('row.stop')}
          </button>
        </div>
      )}

      {hasOutputLane ? (
        <div className="tasks-detail-output">
          <TaskOutputPane
            sessionId={sessionId}
            taskId={task.taskId}
            {...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {})}
            enabled={panelVisible}
            settled={terminal}
            {...(task.result ? { fallbackResult: task.result } : {})}
          />
        </div>
      ) : terminal && hasResult ? (
        <section className="tasks-detail-card">
          <header className="tasks-detail-card-head">
            <TaskTypeIcon task={task} />
            <span className="tasks-detail-card-title">
              {isSubagentTask(task) ? t('row.report') : t('row.result')}
            </span>
          </header>
          <div className="tasks-detail-card-body">
            {reportText
              ? <div className="tasks-detail-md"><Markdown text={reportText} /></div>
              : <TaskResultView sessionId={sessionId} task={task} enabled={panelVisible} />}
          </div>
        </section>
      ) : terminal ? (
        <div className="tasks-detail-empty">{t('row.noResult')}</div>
      ) : null}

      {((task.result && !hasOutputLane) || canViewTranscript || openResource) && (
        <div className="tasks-detail-actions">
          {task.result && !hasOutputLane && (
            <button type="button" className="btn" onClick={() => onCopy(task)}>
              <IconCopy size={14} aria-hidden />
              {t('row.copyResult')}
            </button>
          )}
          {canViewTranscript && onViewTranscript && (
            <button type="button" className="btn" onClick={() => onViewTranscript(task)}>
              <IconFileText size={14} aria-hidden />
              {t('row.openTranscript')}
            </button>
          )}
          {openResource && (
            <button
              type="button"
              className="btn"
              onClick={() => openResource(sessionId, taskResource(sessionId, task.taskId))}
            >
              <IconEye size={14} aria-hidden />
              {t('row.openPreview')}
            </button>
          )}
        </div>
      )}
    </section>
  )
})