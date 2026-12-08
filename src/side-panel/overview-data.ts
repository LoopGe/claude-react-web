// Pure readers behind the overview cards. Each derives from data the chat
// already holds (the session mirror's messages / tasks / subagents); nothing
// here fetches.

import type { Block, SdkMessage, SessionInfo } from '../types'
import type { GitFileEntry, GitStatus } from '../../shared/git-types'
import type { TaskRecordUi } from '../../shared/tasks'
import type { ActiveSubagent } from '../session-store/types'
import { splitUserContentSegments } from '../utils/file-blocks'

/** The uuid of the most recent `result` frame (the turn the "last turn"
 *  card summarizes), or null before any turn has closed. */
export function lastResultUuid(messages: readonly SdkMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.type === 'result' && typeof msg.uuid === 'string' && msg.uuid) return msg.uuid
  }
  return null
}

export interface MentionedPath {
  path: string
  dir: boolean
}

/** File/folder mentions across the user's messages, most recent first,
 *  deduped by path. Uses the same segment split as the sent-message chips, so
 *  quoted or fenced `@tokens` stay out. Only path-shaped tokens are kept (a
 *  directory marker, a `/` or a dotted name): any `@word` is a mention by
 *  grammar, but `@bob` in prose is not worth a card row. */
export function mentionedPaths(messages: readonly SdkMessage[], limit = 12): MentionedPath[] {
  const seen = new Set<string>()
  const out: MentionedPath[] = []
  for (let i = messages.length - 1; i >= 0 && out.length < limit; i--) {
    const msg = messages[i]
    if (msg.type !== 'user') continue
    const content = msg.message?.content
    const blocks: Block[] =
      typeof content === 'string'
        ? [{ type: 'text', text: content } as Block]
        : Array.isArray(content)
          ? (content as Block[])
          : []
    if (blocks.some((block) => block.type === 'tool_result')) continue
    const segments = splitUserContentSegments(blocks)
    for (let j = segments.length - 1; j >= 0 && out.length < limit; j--) {
      const segment = segments[j]
      if (segment.type !== 'mention') continue
      const pathShaped = segment.dir || /[/.]/.test(segment.path)
      if (!pathShaped || seen.has(segment.path)) continue
      seen.add(segment.path)
      out.push({ path: segment.path, dir: segment.dir })
    }
  }
  return out
}

export interface RunningItem {
  /** React key. */
  key: string
  label: string
  /** What a click opens: a subagent transcript or a task record. */
  open: { kind: 'subagent'; toolUseId: string } | { kind: 'task'; taskId: string }
  startedAt?: number
}

const LIVE_TASK = new Set(['pending', 'running', 'paused'])

/** In-flight work: live task records plus running subagents that have no
 *  task record of their own (sync agents). An agent task (`subagentType`)
 *  opens its transcript; any other task opens its record. */
export function runningItems(
  tasks: readonly TaskRecordUi[],
  subagents: readonly ActiveSubagent[],
): RunningItem[] {
  const out: RunningItem[] = []
  const covered = new Set<string>()
  for (const task of tasks) {
    if (!LIVE_TASK.has(task.status) || task.ambient) continue
    if (task.toolUseId) covered.add(task.toolUseId)
    out.push({
      key: `task:${task.taskId}`,
      label: task.description || task.workflowName || task.taskId,
      open:
        task.subagentType && task.toolUseId
          ? { kind: 'subagent', toolUseId: task.toolUseId }
          : { kind: 'task', taskId: task.taskId },
    })
  }
  for (const agent of subagents) {
    if (covered.has(agent.toolUseId)) continue
    out.push({
      key: `agent:${agent.toolUseId}`,
      label: agent.label,
      open: { kind: 'subagent', toolUseId: agent.toolUseId },
      startedAt: agent.startedAt,
    })
  }
  return out
}

export interface SessionStats {
  /** Completed user turns from the latest recap; null while no recap exists. */
  turns: number | null
  /** Live message count from the session itself (never recap-stale). */
  messages: number
  /** Summed model-turn duration from the latest recap; null without one. */
  activeMs: number | null
  /** Tool names used across the session, from the latest recap. */
  tools: string[]
  /** Session cost from the latest recap; 0 when the provider reports none. */
  costUsd: number
  startedAt: number
  lastActiveAt: number
}

/** Headline numbers for the Session card. Turns / active time / tools / cost
 *  come from the server-computed recap stats (accurate for the whole
 *  transcript, including history the client window no longer holds); the
 *  message count is read live so it never lags the recap. */
export function sessionStats(session: SessionInfo): SessionStats {
  const stats = session.recap?.stats
  return {
    turns: stats ? stats.userTurns : null,
    messages: session.messageCount,
    activeMs: stats ? stats.durationMs : null,
    tools: stats?.toolsUsed ?? [],
    costUsd: stats?.totalCostUsd ?? 0,
    startedAt: session.createdAt,
    lastActiveAt: session.lastActivityAt,
  }
}

/** Unique changed files across the three buckets. A file with both staged and
 *  unstaged changes appears in two buckets but is ONE changed file; every
 *  "N files" count must agree on that (the Git page's change LISTS still show
 *  the two diffs separately). */
export function changedFileCount(status: GitStatus): number {
  return new Set([...status.staged, ...status.unstaged, ...status.untracked].map((file) => file.path)).size
}

export interface WorkingTreeSection {
  kind: 'unstaged' | 'staged' | 'untracked'
  /** Files to render (already capped). */
  files: GitFileEntry[]
  /** Files in this group left out by the cap. */
  hidden: number
}

/** Group the working tree the way the Git page does (unstaged, staged,
 *  untracked), capping the TOTAL number of visible files so a large working
 *  tree stays scannable. Groups with no visible files are omitted; the
 *  caller compares the summed visible count with the status total to offer
 *  "view all". */
export function workingTreeSections(status: GitStatus, limit: number): WorkingTreeSection[] {
  const out: WorkingTreeSection[] = []
  let remaining = Math.max(0, limit)
  for (const [kind, files] of [
    ['unstaged', status.unstaged],
    ['staged', status.staged],
    ['untracked', status.untracked],
  ] as const) {
    if (files.length === 0 || remaining === 0) continue
    const visible = files.slice(0, remaining)
    remaining -= visible.length
    out.push({ kind, files: visible, hidden: files.length - visible.length })
  }
  return out
}
