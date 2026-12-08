import type { TaskRecordUi } from '../../shared/tasks'
import { useTaskResult } from '../hooks/useTaskResult'
import { TaskResultBlock } from './task-parts'
import { useT } from '../i18n/useT'

export type TaskResultState = ReturnType<typeof useTaskResult>

/** Shared terminal-result renderer. Full small results never issue a request;
 *  partial snapshots load only the currently visible page. */
export function TaskResultView({
  sessionId,
  task,
  enabled,
  state,
}: {
  sessionId: string
  task: TaskRecordUi
  enabled: boolean
  state?: TaskResultState
}) {
  const partial = task.resultRef?.projection === 'partial'
  const internal = useTaskResult({
    sessionId,
    taskId: task.taskId,
    runId: task.runId,
    updatedAt: task.updatedAt,
    resultVersion: task.resultRef?.resultVersion,
    totalChars: task.resultRef?.totalChars ?? 0,
    enabled: enabled && partial && state === undefined,
  })
  if (!partial) return <TaskResultBlock result={task.result ?? ''} />
  return <TaskResultPages task={task} state={state ?? internal} />
}

function TaskResultPages({ task, state }: { task: TaskRecordUi; state: TaskResultState }) {
  const t = useT('tasks')
  const { page, loading, error, loadPrevious, loadNext, retry } = state
  return (
    <span className="tasks-row-result-paged">
      <TaskResultBlock result={page?.result ?? task.result ?? ''} />
      {loading && <span className="hint">{t('result.loading')}</span>}
      {error && (
        <span className="hint">
          {error} <button type="button" className="btn" onClick={retry}>{t('action.retry')}</button>
        </span>
      )}
      {page && (
        <span className="tasks-row-result-pagination">
          <button type="button" className="btn" disabled={page.offset === 0 || loading} onClick={loadPrevious}>
            {t('result.previous')}
          </button>
          <span className="hint">
            {t('result.characters', {
              start: page.offset,
              end: page.nextOffset,
              total: page.totalChars,
            })}
          </span>
          <button type="button" className="btn" disabled={!page.hasMore || loading} onClick={loadNext}>
            {t('result.next')}
          </button>
        </span>
      )}
    </span>
  )
}
