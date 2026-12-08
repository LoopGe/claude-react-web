// Side-panel overview: cards that summarize the shown session. Each card is a
// second view of data the Chat already has; nothing here is a new source.

import { useMemo } from 'react'
import type { SessionInfo } from '../types'
import type { GitFileEntry } from '../../shared/git-types'
import { useGitStatus, type UseGitStatusReturn } from '../hooks/useGitStatus'
import { useTaskList } from '../hooks/useTaskList'
import { useTurnChanges } from '../hooks/useTurnChanges'
import { useOptionalOpenResource, useResourcePaneStore } from '../resources/context'
import { useSessionField } from '../session-store/selectors'
import { extractTodos } from '../components/TodoChecklist'
import { diffResource, fileResource, pageResource, subagentResource, taskResource } from '../../shared/resource-address'
import { resolveAbsolutePath } from '../utils/paths'
import { formatElapsed, formatRelativeFromMsLocalized } from '../utils/format'
import { contextUsageStats } from '../utils/context-usage'
import { useLocale, useT } from '../i18n/useT'
import { lastResultUuid, mentionedPaths, runningItems, sessionStats, workingTreeSections, type RunningItem } from './overview-data'
import { IconCheck, IconCircleDot, IconCircle } from '../components/icons/ToolIcons'
import type { Todo } from '../components/TodoChecklist'

function Card({
  title,
  aside,
  count,
  children,
}: {
  title: string
  aside?: string
  /** Render the aside as the same count chip the docked TaskList header uses. */
  count?: boolean
  children: React.ReactNode
}) {
  return (
    <section className="side-card">
      <header className="side-card-head">
        <h3>{title}</h3>
        {aside && <span className={count ? 'side-card-count' : 'side-card-aside'}>{aside}</span>}
      </header>
      <div className="side-card-body">{children}</div>
    </section>
  )
}

function Stat({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="side-stat">
      <dt className="side-stat-label">{label}</dt>
      <dd className="side-stat-value" title={title}>{value}</dd>
    </div>
  )
}

/** Session headline numbers. Turns / active time / tools / cost come from the
 *  server-computed recap stats; messages and timestamps are live. Without a
 *  recap the card still answers "how big and how recent is this session". */
function SessionCard({ session }: { session: SessionInfo }) {
  const t = useT('chat')
  const locale = useLocale()
  const stats = sessionStats(session)
  const ago = (ms: number) => formatRelativeFromMsLocalized(ms, locale)
  return (
    <Card title={t('sidePanel.session')} aside={ago(stats.lastActiveAt)}>
      <dl className="side-stats">
        {stats.turns != null && <Stat label={t('sidePanel.turns')} value={String(stats.turns)} />}
        <Stat label={t('sidePanel.messages')} value={String(stats.messages)} />
        {stats.activeMs != null && (
          <Stat label={t('sidePanel.active')} value={formatElapsed(stats.activeMs)} />
        )}
        {stats.tools.length > 0 && (
          <Stat
            label={t('sidePanel.tools')}
            value={String(stats.tools.length)}
            title={stats.tools.join(', ')}
          />
        )}
        {stats.costUsd > 0 && (
          <Stat label={t('sidePanel.cost')} value={`$${stats.costUsd.toFixed(4)}`} />
        )}
        <Stat label={t('sidePanel.started')} value={ago(stats.startedAt)} />
      </dl>
    </Card>
  )
}

function EnvironmentCard({ session, git }: { session: SessionInfo; git: UseGitStatusReturn }) {
  const t = useT('chat')
  const status = git.data
  const changed = status?.isRepo
    ? new Set([...status.staged, ...status.unstaged, ...status.untracked].map((f) => f.path)).size
    : 0
  const branch = status?.isRepo
    ? (status.branch ?? (status.detached ? t('sidePanel.detachedHead') : '—'))
    : null
  return (
    <Card title={t('sidePanel.environment')} aside={branch ?? undefined}>
      <dl className="side-kv">
        <dt>{t('sidePanel.directory')}</dt>
        <dd title={session.cwd}>{session.cwd || '—'}</dd>
        <dt>{t('sidePanel.model')}</dt>
        <dd>{session.model || '—'}</dd>
        <dt>{t('sidePanel.mode')}</dt>
        <dd>{session.permissionMode || '—'}</dd>
        {status?.isRepo && (
          <>
            <dt>{t('sidePanel.branch')}</dt>
            <dd>
              {branch}
              {(status.ahead > 0 || status.behind > 0) && ` · ↑${status.ahead} ↓${status.behind}`}
            </dd>
            <dt>{t('sidePanel.changes')}</dt>
            <dd>
              {changed === 0
                ? t('sidePanel.clean')
                : t.plural('sidePanel.changedFiles', changed, { count: changed })}
            </dd>
          </>
        )}
        {status && !status.isRepo && (
          <>
            <dt>Git</dt>
            <dd>{t('sidePanel.notRepository')}</dd>
          </>
        )}
      </dl>
    </Card>
  )
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)
}

/** Files shown before the working-tree card folds the rest behind "view all". */
const WORKING_TREE_ROWS = 6

function fileCounts(file: GitFileEntry): string {
  const parts: string[] = []
  if (file.insertions != null && file.insertions > 0) parts.push(`+${file.insertions}`)
  if (file.deletions != null && file.deletions > 0) parts.push(`−${file.deletions}`)
  return parts.join(' ')
}

/** Uncommitted work, grouped like the Git page. A row opens its diff resource
 *  (staged vs worktree basis); an untracked row opens the file itself, since
 *  `git diff` has no comparison for it. */
function WorkingTreeCard({ session, git }: { session: SessionInfo; git: UseGitStatusReturn }) {
  const t = useT('chat')
  const store = useResourcePaneStore()
  const openResource = useOptionalOpenResource()
  const status = git.data
  if (!status || status.isRepo !== true) return null
  const total = status.staged.length + status.unstaged.length + status.untracked.length
  if (total === 0) return null
  const sections = workingTreeSections(status, WORKING_TREE_ROWS)
  const visible = sections.reduce((sum, section) => sum + section.files.length, 0)
  const labels = {
    unstaged: t('sidePanel.unstaged'),
    staged: t('sidePanel.staged'),
    untracked: t('sidePanel.untracked'),
  }
  const openEntry = (kind: 'unstaged' | 'staged' | 'untracked', file: GitFileEntry) => {
    if (!openResource) return
    if (kind === 'untracked') {
      openResource(session.id, fileResource(session.id, resolveAbsolutePath(status.repoRoot, file.path)))
      return
    }
    openResource(session.id, diffResource({
      sessionId: session.id,
      cwd: status.repoRoot,
      path: file.path,
      basis: { type: kind === 'staged' ? 'staged' : 'worktree' },
    }))
  }
  return (
    <Card title={t('sidePanel.workingTree')} aside={String(total)} count>
      {sections.map((section) => (
        <div key={section.kind} className="side-group">
          <div className="side-group-label">{labels[section.kind]}</div>
          <ul className="side-list">
            {section.files.map((file) => {
              const counts = fileCounts(file)
              return (
                <li key={file.path}>
                  <button
                    type="button"
                    className="side-list-row"
                    disabled={!openResource}
                    title={file.path}
                    onClick={() => openEntry(section.kind, file)}
                  >
                    <span className={`side-change side-change-${file.status}`} aria-hidden>{file.status}</span>
                    <span className="side-list-text">{file.path}</span>
                    {counts !== '' && <span className="side-list-num">{counts}</span>}
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      ))}
      {total > visible && (
        <button
          type="button"
          className="side-more"
          onClick={() => store.open(session.id, pageResource('git'))}
        >
          {t('sidePanel.viewAllInGit', { count: total })}
        </button>
      )}
    </Card>
  )
}


function ContextCard({ sessionId }: { sessionId: string }) {
  const t = useT('chat')
  const usage = useSessionField(sessionId, 'contextUsage')
  // Same math as the composer's ContextBar: rawMaxTokens preferred, the
  // auto-compact threshold and the used percentage come from one shared util
  // so the card can never disagree with the bar it summarizes.
  const { max, hasData, usedTokens, bounded, threshold, thresholdPct } = contextUsageStats(usage)
  if (!hasData || usage == null || usedTokens == null || max == null) return null
  const pct = bounded ?? 0
  const aside = `${formatTokens(usedTokens)} / ${formatTokens(max)}`
  const autoCompactOff = usage.autoCompactEnabled === false
  const headroom = threshold != null ? Math.max(0, threshold - usedTokens) : null
  const markerPct = thresholdPct != null ? Math.min(100, Math.max(0, thresholdPct)) : null
  const markerTitle =
    threshold == null
      ? undefined
      : autoCompactOff
        ? t('sidePanel.off')
        : t('sidePanel.autoCompactAt', { tokens: formatTokens(threshold) })
  return (
    <Card title={t('sidePanel.context')} aside={`${Math.round(pct)}% · ${aside}`}>
      <div
        className="side-meter"
        role="meter"
        aria-label={t('sidePanel.contextUsed')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
      >
        <span className="side-meter-fill" style={{ width: `${pct}%` }} />
        {markerPct != null && (
          <span
            className={`side-meter-threshold${autoCompactOff ? ' off' : ''}`}
            style={{ left: `${markerPct}%` }}
            title={markerTitle}
          />
        )}
      </div>
      {threshold != null && (
        <dl className="side-stats side-context-stats">
          {autoCompactOff ? (
            <Stat label={t('sidePanel.compactsAt')} value={t('sidePanel.off')} />
          ) : (
            <>
              {headroom != null && (
                <Stat label={t('sidePanel.untilCompact')} value={formatTokens(headroom)} />
              )}
              <Stat label={t('sidePanel.compactsAt')} value={formatTokens(threshold)} />
            </>
          )}
        </dl>
      )}
    </Card>
  )
}

function TodoCard({ session }: { session: SessionInfo }) {
  const t = useT('chat')
  const messages = useSessionField(session.id, 'messages')
  const serverTasks = useTaskList(session.id)
  const working = session.working === true
  const extracted = useMemo(() => extractTodos(messages, working, serverTasks), [messages, working, serverTasks])
  if (!extracted || extracted.todos.length === 0) return null
  const done = extracted.todos.filter((todo) => todo.status === 'completed').length
  return (
    <Card
      title={extracted.source === 'todowrite' ? t('sidePanel.todoList') : t('sidePanel.taskList')}
      aside={`${done}/${extracted.todos.length}`}
      count
    >
      <ul className="side-todo">
        {extracted.todos.map((todo) => (
          <li key={todo.key} className={`todo-item todo-${todo.status}`}>
            <TodoMark status={todo.status} />
            <span className="todo-text truncate">
              <span className="todo-text-shimmer">
                {todo.status === 'in_progress' && todo.activeForm ? todo.activeForm : todo.content}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </Card>
  )
}

/** Same 12px status glyphs as the docked TaskList card, so one task list reads
 *  identically whether it is seen over the transcript or in the side panel. */
function TodoMark({ status }: { status: Todo['status'] }) {
  return (
    <span className="todo-icon" aria-hidden>
      {status === 'completed' ? (
        <IconCheck size={12} />
      ) : status === 'in_progress' ? (
        <IconCircleDot size={12} />
      ) : (
        <IconCircle size={12} />
      )}
    </span>
  )
}

function RunningCard({ sessionId }: { sessionId: string }) {
  const t = useT('chat')
  const tasks = useSessionField(sessionId, 'tasks')
  const subagents = useSessionField(sessionId, 'activeSubagents')
  const openResource = useOptionalOpenResource()
  const items = useMemo(() => runningItems(tasks, subagents), [tasks, subagents])
  if (items.length === 0) return null
  const open = (item: RunningItem) => {
    if (!openResource) return
    openResource(
      sessionId,
      item.open.kind === 'subagent'
        ? subagentResource(sessionId, item.open.toolUseId)
        : taskResource(sessionId, item.open.taskId),
    )
  }
  return (
    <Card title={t('sidePanel.running')} aside={String(items.length)} count>
      <ul className="side-list">
        {items.map((item) => (
          <li key={item.key}>
            <button type="button" className="side-list-row" onClick={() => open(item)}>
              <span className="side-live-dot" aria-hidden />
              <span className="side-list-text">{item.label}</span>
            </button>
          </li>
        ))}
      </ul>
    </Card>
  )
}

function LastTurnCard({ session }: { session: SessionInfo }) {
  const t = useT('chat')
  const messages = useSessionField(session.id, 'messages')
  const resultUuid = useMemo(() => lastResultUuid(messages) ?? undefined, [messages])
  const { summary } = useTurnChanges(session.id, resultUuid)
  const openResource = useOptionalOpenResource()
  if (!summary || summary.total === 0) return null
  return (
    <Card title={t('sidePanel.lastTurn')} aside={`+${summary.added} −${summary.deleted}`}>
      <ul className="side-list">
        {summary.files.map((file) => (
          <li key={file.path}>
            <button
              type="button"
              className="side-list-row"
              disabled={!openResource || !session.cwd}
              onClick={() => {
                if (!openResource || !session.cwd) return
                openResource(session.id, fileResource(session.id, resolveAbsolutePath(session.cwd, file.path)))
              }}
            >
              <span className={`side-change side-change-${file.status}`} aria-hidden>{file.status.charAt(0).toUpperCase()}</span>
              <span className="side-list-text" title={file.path}>{file.display}</span>
              <span className="side-list-num">+{file.additions} −{file.deletions}</span>
            </button>
          </li>
        ))}
      </ul>
    </Card>
  )
}

function MentionsCard({ session }: { session: SessionInfo }) {
  const t = useT('chat')
  const messages = useSessionField(session.id, 'messages')
  const mentions = useMemo(() => mentionedPaths(messages), [messages])
  const openResource = useOptionalOpenResource()
  if (mentions.length === 0) return null
  return (
    <Card title={t('sidePanel.referencedFiles')} aside={String(mentions.length)} count>
      <ul className="side-list">
        {mentions.map((mention) => (
          <li key={mention.path}>
            <button
              type="button"
              className="side-list-row"
              disabled={mention.dir || !openResource || !session.cwd}
              onClick={() => {
                if (!openResource || !session.cwd) return
                openResource(session.id, fileResource(session.id, resolveAbsolutePath(session.cwd, mention.path)))
              }}
            >
              <span className="side-list-text" title={mention.path}>@{mention.path}{mention.dir ? '/' : ''}</span>
            </button>
          </li>
        ))}
      </ul>
    </Card>
  )
}

export function OverviewPage({ session }: { session: SessionInfo }) {
  // One status read feeds both the Environment rows and the working-tree card;
  // a second useGitStatus instance would duplicate the mount fetch/listener.
  const git = useGitStatus(session.cwd, session.id, { enabled: !!session.cwd })
  return (
    <div className="side-page side-page-overview">
      <SessionCard session={session} />
      <EnvironmentCard session={session} git={git} />
      <WorkingTreeCard session={session} git={git} />
      <ContextCard sessionId={session.id} />
      <TodoCard session={session} />
      <RunningCard sessionId={session.id} />
      <LastTurnCard session={session} />
      <MentionsCard session={session} />
    </div>
  )
}
