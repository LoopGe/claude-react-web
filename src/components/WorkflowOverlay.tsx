// Per-panel right-side overlay that holds a Workflow's full child conversation
// in a TWO-COLUMN layout: a phase-tree sidebar on the left, the message
// stream on the right. Same overlay-inside-the-Chat-column pattern as
// SubagentOverlay / SettingsPanel: absolute positioned, semi-transparent
// backdrop, only covers this column. ESC or backdrop click closes.
//
// The phase tree groups the Workflow's child agents (WorkflowChildAgent[])
// by the `phase` tag the script assigned. Each phase is a collapsible
// <details>; each child is a clickable row that FOCUSES that child's inner
// conversation in the right column (via parentToolUseIdFilter = the child's
// tool_use_id) — the same filtering mechanism SubagentOverlay uses, just
// driven by local focus state instead of a navigation stack.
//
// Why two columns instead of SubagentOverlay's single column:
//   A Workflow's value is the phase/progress STRUCTURE (which phase is
//   running, how many children per branch, which finished). A single flat
//   message stream buries that structure. The sidebar makes the structure
//   the primary view; the right column shows the work for whichever branch
//   the user selects (defaulting to the Workflow's own direct children).

import { memo, useMemo, useState } from 'react'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { MessageList } from './MessageList'
import { workRunStateForStatus } from './message-list/work-run'
import type { TranscriptDetailMode } from '../../shared/transcript-detail'
import { TranscriptDrawerShell } from './TranscriptDrawerShell'
import { ElapsedTimer } from './ElapsedTimer'
import { IconX, IconWorkflow, IconChevronRight } from './icons/ToolIcons'
import { AnimatedDetails } from './AnimatedCollapse'
import {
  agentLiveScope,
  type PlanStatus,
  type ToolResultEntry,
  type ToolStatus,
  type WorkflowChildAgent,
  type WorkflowPhaseMeta,
  type WorkflowRecord,
  type TranscriptItem,
} from '../session-store/types'
import type { QuestionAnswerEntry } from '../utils/question-answers'
import { useT } from '../i18n/useT'

interface Props {
  /** Owning session id — context (resource links/MCP) AND the store whose
   *  live scopes are read for the focused frame's draft. */
  sessionId: string
  /** The Workflow record this overlay is showing. */
  record: WorkflowRecord
  /** Full session transcript — the right column filters it to messages whose
   *  parent_tool_use_id matches the focused frame (the Workflow id, or a
   *  focused child's id). */
  items: TranscriptItem[]
  onClose: () => void
  isExiting?: boolean
  onExited?: () => void
  /** Tool/plan/question lifecycle maps — forwarded to the nested MessageList
   *  so subagent-internal tool cards read the right status (same reason
   *  SubagentOverlay forwards these — see its comment). */
  toolStatus?: ReadonlyMap<string, ToolStatus>
  toolResults?: ReadonlyMap<string, ToolResultEntry>
  planStatus?: ReadonlyMap<string, PlanStatus>
  planContent?: ReadonlyMap<string, string>
  questionAnswers?: ReadonlyMap<string, QuestionAnswerEntry[]>
  /** Owning session's resolved transcript detail mode. */
  transcriptDetail?: TranscriptDetailMode
}

const UNGROUPED = '\u0000ungrouped'

export const WorkflowOverlay = memo(function WorkflowOverlay({
  sessionId,
  record,
  items,
  onClose,
  isExiting = false,
  onExited,
  toolStatus,
  toolResults,
  planStatus,
  planContent,
  questionAnswers,
  transcriptDetail,
}: Props) {
  const t = useT('transcript')
  const setPhaseTreeOs = useOverlayScrollbar({ autoHide: 'leave' })
  // Focused child: null = show the Workflow's direct children (phase tree
  // level). A child's toolUseId = drill into THAT child's inner conversation.
  const [focusedChild, setFocusedChild] = useState<string | null>(null)

  // ESC closes (or unfocuses a drilled-in child first). Two-level only:
  // Workflow → child. Nested-drill beyond a child is out of scope here
  // (a child's own nested subagents surface as SubagentCards in the right
  // column and open the SubagentOverlay via the shared stack).
  //
  // Registered in the escape stack (window CAPTURE + stopPropagation) so the
  // keypress is consumed here and CANNOT fall through to App's bubble-phase
  // interrupt branch — the old bubble listener had no stopPropagation, so Esc
  // while a workflow overlay was open closed it AND interrupted the running
  // session. canClose gates the exit window (swallowed but not acted on during
  // the closing animation). focusedChild is read from the latest render via the
  // hook's opts-ref, so no rebinding is needed as the drill state changes.
  // Escape behavior is supplied to TranscriptDrawerShell below.

  const startedAt = record.startedAt
  const endedAt = record.endedAt
  // Same fix as SubagentOverlay: the header used to compute Date.now() once
  // per render, freezing the elapsed while the workflow was still running.
  const elapsedLive = record.status === 'running'
  const statusText =
    record.status === 'running'
      ? t('workflow.status.running')
      : record.status === 'done'
        ? t('workflow.status.done')
        : record.status === 'rejected'
          ? t('workflow.status.rejected')
          : t('workflow.status.interrupted')

  // Group children by phase. Declared phases come first (in script order);
  // any child whose phase didn't match a declared phase, or has phase ===
  // null, lands in the synthetic UNGROUPED bucket. Children whose phase
  // matches a declared phase but the phase had no declared meta entry are
  // still grouped under their literal phase string.
  const phaseGroups = useMemo(() => {
    const groups = new Map<string, WorkflowChildAgent[]>()
    // Seed declared phases so they appear in order even before children
    // arrive (the tree shows the planned structure up front).
    for (const p of record.phases) groups.set(p.title, [])
    for (const child of record.childAgents) {
      const key = child.phase ?? UNGROUPED
      const arr = groups.get(key)
      if (arr) arr.push(child)
      else groups.set(key, [child])
    }
    // Move UNGROUPED to the end if it exists.
    if (groups.has(UNGROUPED)) {
      const arr = groups.get(UNGROUPED)!
      groups.delete(UNGROUPED)
      groups.set(UNGROUPED, arr)
    }
    return Array.from(groups.entries())
  }, [record.phases, record.childAgents])

  // The right column's filter: the Workflow id (direct children) when no
  // child is focused, otherwise the focused child's id (its inner convo).
  const filterId = focusedChild ?? record.toolUseId
  const focusedChildRecord = focusedChild
    ? record.childAgents.find((c) => c.toolUseId === focusedChild)
    : null
  const turnState = workRunStateForStatus(focusedChildRecord?.status ?? record.status)

  return (
    <TranscriptDrawerShell
      variant="workflow"
      ariaLabel={t('workflow.detailsAria')}
      isExiting={isExiting}
      onClose={onClose}
      onEscape={() => {
        if (focusedChild) setFocusedChild(null)
        else onClose()
      }}
      onExited={onExited}
      header={
        <>
          <div className="workflow-overlay-header">
            <span className="workflow-overlay-icon" aria-hidden>
              <IconWorkflow size={16} />
            </span>
            <div className="workflow-overlay-title">
              <span className="workflow-overlay-current-label">{record.label}</span>
              <span className={`workflow-overlay-status status-${record.status}`}>
                {statusText}
                {startedAt != null && ' · '}
                <ElapsedTimer startedAt={startedAt} endedAt={endedAt} live={elapsedLive} />
              </span>
            </div>
            <button
              type="button"
              className="workflow-overlay-close"
              onClick={onClose}
              disabled={isExiting}
              title={t('workflow.closeEsc')}
              aria-label={t('action.close')}
            >
              <IconX size={14} />
            </button>
          </div>

          {/* Breadcrumb when drilled into a child. Clicking the crumb returns
            to the Workflow-level view (focus = null). */}
          {focusedChildRecord && (
            <div className="workflow-overlay-breadcrumb">
              <button type="button" className="workflow-overlay-crumb" onClick={() => setFocusedChild(null)}>
                {record.label}
              </button>
              <IconChevronRight size={12} aria-hidden />
              <span className="workflow-overlay-crumb workflow-overlay-crumb-current">
                {focusedChildRecord.label}
              </span>
            </div>
          )}
        </>
      }
    >
      <div className="workflow-overlay-body">
        {/* Left column: phase tree. */}
        <aside className="workflow-phase-tree" ref={setPhaseTreeOs}>
          {phaseGroups.length === 0 ? (
            <div className="workflow-phase-empty">{t('workflow.noPhases')}</div>
          ) : (
            phaseGroups.map(([phaseTitle, children]) => (
              <PhaseGroup
                key={phaseTitle}
                title={phaseTitle === UNGROUPED ? t('workflow.ungrouped') : phaseTitle}
                phaseMeta={record.phases.find((p) => p.title === phaseTitle)}
                children_={children}
                focusedChild={focusedChild}
                onFocus={setFocusedChild}
              />
            ))
          )}
        </aside>

        {/* Right column: messages for the focused frame. */}
        <div className="workflow-message-column">
          <MessageList
            items={items}
            sessionId={sessionId}
            liveStoreId={sessionId}
            liveScope={agentLiveScope(filterId)}
            parentToolUseIdFilter={filterId}
            transcriptRevealKey={`workflow:${filterId}`}
            transcriptDetail={transcriptDetail}
            workRunTurnKey={filterId}
            workRunTurnState={turnState}
            toolStatus={toolStatus}
            toolResults={toolResults}
            planStatus={planStatus}
            planContent={planContent}
            questionAnswers={questionAnswers}
            replayReady
            // Like SubagentOverlay: the default ChatEmptyState ("Start a
            // conversation") is for a NEW CHAT, and `items` here is the FULL
            // session transcript — MessageList's `items.length` empty-state
            // gate would never fire for this nested view, and the copy would
            // be wrong even if it did. The right column has no rows when the
            // focused step hasn't produced (visible) output yet.
            emptyStateContent={
              <div className="chat-messages-empty-side">
                <div className="chat-messages-empty-title">
                  {focusedChild ? t('workflow.noStepOutput') : t('workflow.noOutput')}
                </div>
                <div className="chat-messages-empty-hint">
                  {focusedChild
                    ? t('workflow.stepNoOutputHint')
                    : t('workflow.selectStepHint')}
                </div>
              </div>
            }
          />
        </div>
      </div>
    </TranscriptDrawerShell>
  )
})

/** One collapsible phase group in the tree. Renders the phase title + an
 *  aggregate progress chip, and a list of child-agent rows. Each row is a
 *  button that focuses that child's inner conversation in the right column. */
const PhaseGroup = memo(function PhaseGroup({
  title,
  phaseMeta,
  children_,
  focusedChild,
  onFocus,
}: {
  title: string
  phaseMeta?: WorkflowPhaseMeta
  children_: WorkflowChildAgent[]
  focusedChild: string | null
  onFocus: (toolUseId: string | null) => void
}) {
  const t = useT('transcript')
  const running = children_.filter((c) => c.status === 'running').length
  const done = children_.filter((c) => c.status === 'done').length
  const errored = children_.filter((c) => c.status === 'interrupted').length
  const total = children_.length

  const summary = (
    <span className="workflow-phase-summary">
      <span className="workflow-phase-title">{title}</span>
      <span className="workflow-phase-count">
        {done}/{total}
        {running > 0 ? ` · ${t('workflow.active', { count: running })}` : ''}
        {errored > 0 ? ` · ${t('workflow.failed', { count: errored })}` : ''}
      </span>
    </span>
  )

  return (
    <AnimatedDetails
      className="workflow-phase-group"
      defaultOpen
      summary={summary}
      summaryClassName="workflow-phase-group-summary"
      contentClassName="workflow-phase-group-content"
    >
      {children_.length === 0 ? (
        <div className="workflow-phase-no-children">{t('workflow.noAgents')}</div>
      ) : (
        <ul className="workflow-phase-children">
          {children_.map((child) => (
            <li key={child.toolUseId}>
              <button
                type="button"
                className={`workflow-child-row${focusedChild === child.toolUseId ? ' workflow-child-row-focused' : ''} workflow-child-row-${child.status}`}
                onClick={() => onFocus(focusedChild === child.toolUseId ? null : child.toolUseId)}
                title={`${child.toolName}: ${child.label}`}
              >
                <span className={`workflow-child-status workflow-child-status-${child.status}`} aria-hidden />
                <span className="workflow-child-toolname">{child.toolName}</span>
                <span className="workflow-child-label">{child.label}</span>
                {child.toolCount > 0 && <span className="workflow-child-tools">{child.toolCount}</span>}
                <IconChevronRight size={12} className="workflow-child-chevron" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      {phaseMeta?.detail && <div className="workflow-phase-detail">{phaseMeta.detail}</div>}
    </AnimatedDetails>
  )
})
