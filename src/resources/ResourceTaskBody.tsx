// Body for a `task` resource (Phase 3): the TaskRecordUi lifecycle record.
// Mirror-backed — no registry provider; the record is read from the session
// store's tasks snapshot. Subagent tasks render the shared disk-transcript
// body (plus their result/progress details); every other task renders
// metadata + completion output.

import { useMemo } from 'react'
import { parseTaskResource, subagentResource } from '../../shared/resource-address'
import { isSubagentTask } from '../../shared/tasks'
import { useSessionField } from '../session-store/selectors'
import type { TaskRecordUi } from '../types'
import { isSafeUrl } from '../components/tool-views/shared'
import { ElapsedTimer } from '../components/ElapsedTimer'
import { SubagentTranscriptBody } from '../components/SubagentTranscriptBody'
import { TaskResultBlock, TaskStatusIcon, TaskTypeIcon } from '../components/task-parts'
import { Link } from '../components/ui/FormControls'
import { TaskResultView, type TaskResultState } from '../components/TaskResultView'
import { useTaskResult } from '../hooks/useTaskResult'
import { canonicalResultText, hasRicherCanonicalResult as hasRicherResult } from '../utils/task-result'
import { useOptionalOpenResource } from './context'
import { useT } from '../i18n/useT'
import type { TranscriptDetailMode } from '../../shared/transcript-detail'

export function ResourceTaskBody({
  address,
  cwd,
  transcriptDetail,
}: {
  address: string
  /** Session working directory — relative paths in a subagent transcript
   *  resolve against it. */
  cwd?: string
  /** Owning session's resolved transcript detail mode. */
  transcriptDetail?: TranscriptDetailMode
}) {
  const t = useT('tasks')
  const parsed = useMemo(() => parseTaskResource(address), [address])
  if (!parsed) return <div className="hint">{t('resource.invalidAddress')}</div>
  return <TaskBody sessionId={parsed.sessionId} taskId={parsed.taskId} cwd={cwd} transcriptDetail={transcriptDetail} />
}

function TaskBody({
  sessionId,
  taskId,
  cwd,
  transcriptDetail,
}: {
  sessionId: string
  taskId: string
  cwd?: string
  transcriptDetail?: TranscriptDetailMode
}) {
  const t = useT('tasks')
  const tasks = useSessionField(sessionId, 'tasks')
  const subagentIndex = useSessionField(sessionId, 'subagentIndex')
  const ready = useSessionField(sessionId, 'replayReady')
  const openResource = useOptionalOpenResource()
  const record = tasks.find((task) => task.taskId === taskId)
  const indexed = Array.from(subagentIndex.values()).find((candidate) =>
    candidate.taskId === taskId && candidate.toolUseId === record?.toolUseId,
  )
  const indexedText = useMemo(
    () => canonicalResultText(indexed?.result?.content),
    [indexed?.result],
  )
  const hasRicherCanonicalResult = hasRicherResult(record, indexed)
  const resultState = useTaskResult({
    sessionId,
    taskId,
    runId: record?.runId,
    updatedAt: record?.updatedAt ?? 0,
    resultVersion: record?.resultRef?.resultVersion,
    totalChars: record?.resultRef?.totalChars ?? 0,
    enabled: record?.resultRef?.projection === 'partial' && !hasRicherCanonicalResult,
  })

  if (!record) {
    return (
      <div className="hint">
        {ready ? t('resource.notFound') : t('resource.loading')}
      </div>
    )
  }

  const isSubagent = isSubagentTask(record)
  const displayResult = hasRicherCanonicalResult
    ? indexedText
    : resultState.page?.result ?? record.result

  return (
    <div className="resource-task-body">
      <header className="resource-task-header">
        <span className="resource-task-status">
          <TaskStatusIcon status={record.status} />
        </span>
        <div className="resource-task-heading">
          <span className="resource-task-title" title={record.taskId}>
            {record.description || record.taskId}
          </span>
          <span className="resource-task-meta">
            <span className="resource-task-kind">
              <TaskTypeIcon task={record} /> {record.taskType ?? t('resource.kindFallback')}
            </span>
            {record.isBackgrounded && <span className="resource-task-badge">{t('row.background')}</span>}
            {record.startedAt != null && (
              <span className="resource-task-elapsed">
                <ElapsedTimer
                  startedAt={record.startedAt}
                  endedAt={record.endedAt}
                  live={record.endedAt == null}
                />
              </span>
            )}
          </span>
        </div>
        {isSubagent && record.toolUseId && openResource && (
          <button
            type="button"
            className="btn resource-task-open"
            onClick={() => openResource(sessionId, subagentResource(sessionId, record.toolUseId!))}
          >
            {t('resource.openAgent')}
          </button>
        )}
      </header>
      {isSubagent ? (
        <>
          {hasDetails(record, displayResult) && <TaskDetails sessionId={sessionId} record={record} resultState={resultState} resultOverride={hasRicherCanonicalResult ? indexedText : undefined} compact />}
          <SubagentTranscriptBody
            sessionId={sessionId}
            agentId={record.taskId}
            resultState={resultState}
            resultPreview={displayResult}
            suppressResult={Boolean(displayResult || record.resultRef?.totalChars || record.result)}
            variant="fill"
            cwd={cwd}
            transcriptDetail={transcriptDetail}
          />
        </>
      ) : (
        <TaskDetails sessionId={sessionId} record={record} resultState={resultState} resultOverride={hasRicherCanonicalResult ? indexedText : undefined} showEmpty />
      )}
    </div>
  )
}

function hasDetails(record: TaskRecordUi, displayResult?: string): boolean {
  return Boolean(
    displayResult ||
    record.lastToolName ||
    record.reason ||
    (record.resourceLinks && record.resourceLinks.length > 0) ||
    (record.resultRef?.totalChars ?? record.result?.length ?? 0) > 0,
  )
}

function TaskDetails({
  sessionId,
  record,
  resultState,
  resultOverride,
  compact = false,
  showEmpty = false,
}: {
  sessionId: string
  record: TaskRecordUi
  resultState: TaskResultState
  resultOverride?: string
  compact?: boolean
  showEmpty?: boolean
}) {
  const t = useT('tasks')
  return (
    <div
      className={`resource-task-details${compact ? ' resource-task-details-compact' : ''}`}
    >
      {record.lastToolName && (
        <div className="hint">{t('resource.lastTool', { name: record.lastToolName })}</div>
      )}
      {record.reason && <div className="hint">{t('resource.reason', { reason: record.reason })}</div>}
      {record.resourceLinks && record.resourceLinks.length > 0 && (
        <ul className="resource-task-links">
          {record.resourceLinks.map((link) => (
            <li key={link.uri}>
              {/* Untrusted tool/MCP data: never turn an unsafe scheme into a
                  live navigation target. */}
              {isSafeUrl(link.uri) ? (
                <Link href={link.uri} target="_blank" rel="noreferrer noopener">
                  {link.title ?? link.name}
                </Link>
              ) : (
                <span>{link.title ?? link.name}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {resultOverride ? (
        <TaskResultBlock result={resultOverride} />
      ) : (record.resultRef?.totalChars ?? record.result?.length ?? 0) > 0 ? (
        <TaskResultView sessionId={sessionId} task={record} enabled state={resultState} />
      ) : showEmpty ? (
        <div className="hint">{t('resource.noOutput')}</div>
      ) : null}
    </div>
  )
}