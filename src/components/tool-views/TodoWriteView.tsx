// TodoWrite (legacy full-snapshot todo list) tool_use view.
//
// Extracted from ToolUseBlock.tsx for modularity.

import { ToolCard, ToolTile } from '../ToolCard'
import { IconCheck, IconCircle, IconCircleDot, IconListTodo } from '../icons/ToolIcons'
import { formatJson } from '../../utils/format'
import type { ToolViewProps } from './shared'
import { useT } from '../../i18n/useT'

export function TodoWriteView({ input, toolUseId, searchQuery, activeMatchIdx }: ToolViewProps) {
  const t = useT('transcript')
  if (!input || !Array.isArray(input.todos)) {
    return <div className="tool-input">{formatJson(input)}</div>
  }
  const todos = input.todos as Array<Record<string, unknown>>
  const counts = {
    completed: 0,
    in_progress: 0,
    pending: 0,
  } as Record<string, number>
  for (const t of todos) {
    const s = t.status === 'completed' || t.status === 'in_progress' ? t.status : 'pending'
    counts[s]++
  }
  const subtitle = [
    counts.in_progress > 0 ? t('tool.activeCount', { count: counts.in_progress }) : null,
    counts.pending > 0 ? t('tool.pendingCount', { count: counts.pending }) : null,
    counts.completed > 0 ? t('tool.doneCount', { count: counts.completed }) : null,
  ].filter(Boolean).join(' · ')

  return (
    <ToolCard
      icon={<ToolTile tone="neutral"><IconListTodo /></ToolTile>}
      title={t('tool.todoTitle')}
      subtitle={subtitle || undefined}
      toolUseId={toolUseId}
      className="tool-card-todo"
      searchQuery={searchQuery}
      activeMatchIdx={activeMatchIdx}
    >
      <ul className="inline-todo-list">
        {todos.map((item, i) => {
          if (!item || typeof item !== 'object') return null
          const obj = item as Record<string, unknown>
          const content = typeof obj.content === 'string' ? obj.content : String(obj.content ?? '')
          const status = obj.status
          const cls =
            status === 'completed'
              ? 'inline-todo-completed'
              : status === 'in_progress'
                ? 'inline-todo-in_progress'
                : 'inline-todo-pending'
          const Icon =
            status === 'completed' ? IconCheck : status === 'in_progress' ? IconCircleDot : IconCircle
          return (
            <li key={i} className={`inline-todo-item ${cls}`}>
              <span className="inline-todo-icon" aria-hidden>
                <Icon size={12} />
              </span>
              <span className="inline-todo-text">
                <span className="inline-todo-text-shimmer">{content}</span>
              </span>
            </li>
          )
        })}
      </ul>
    </ToolCard>
  )
}
