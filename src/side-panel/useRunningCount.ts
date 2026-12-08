import { useMemo } from 'react'
import { useSessionField } from '../session-store/selectors'
import { runningItems } from './overview-data'

/** In-flight task / subagent count for a session. */
export function useRunningCount(sessionId: string): number {
  const tasks = useSessionField(sessionId, 'tasks')
  const subagents = useSessionField(sessionId, 'activeSubagents')
  return useMemo(() => runningItems(tasks, subagents).length, [tasks, subagents])
}
