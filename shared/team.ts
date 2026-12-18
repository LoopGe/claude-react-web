// Agent Team shared vocabulary — the wire, persistence and tool contracts for
// a team made of one lead session plus independent teammate sessions.
//
// A teammate is a REAL session (own id, v3 log, provider handle, transcript),
// not a sidechain run. Team state that outlives a lead turn (task board,
// message log) lives in a host-level TeamStore keyed by the lead session id;
// membership is derived from SessionMeta bindings (`teamRootId`),
// `teamName` and `teamParentId`).

export const TEAM_LEAD_NAME = 'lead'

/** Member names are stable, URL/UI-safe slugs and unique within one team.
 *  `lead` is reserved for the root session. */
export const TEAM_MEMBER_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/

export function isValidTeamMemberName(name: string): boolean {
  return name !== TEAM_LEAD_NAME && TEAM_MEMBER_NAME_RE.test(name)
}

export const TEAM_MAX_MEMBERS = 8
export const TEAM_MAX_TASKS = 256
export const TEAM_MAX_MESSAGES = 500
export const TEAM_TASK_SUBJECT_MAX = 200
export const TEAM_TASK_DESCRIPTION_MAX = 16_384
export const TEAM_MESSAGE_TEXT_MAX = 16_384
export const TEAM_TASK_WRITE_SCOPES_MAX = 32
export const TEAM_TASK_WRITE_SCOPE_MAX_LEN = 500
export const TEAM_NOTICE_SUMMARY_MAX = 500

/** How `writeScopes` on the shared task board are treated. `advisory`
 *  (default, and the meaning of an absent field on older stores) renders the
 *  hints into policy only; `enforced` additionally checks teammate
 *  Write/Edit/NotebookEdit targets against the in-progress tasks they own. */
export const TEAM_WRITE_SCOPES_MODES = ['advisory', 'enforced'] as const
export type TeamWriteScopesMode = (typeof TEAM_WRITE_SCOPES_MODES)[number]

export function isTeamWriteScopesMode(value: unknown): value is TeamWriteScopesMode {
  return typeof value === 'string' && (TEAM_WRITE_SCOPES_MODES as readonly string[]).includes(value)
}

/** Narrow a stored/optional mode value to the canonical union (absent or
 *  unknown values default to advisory). */
export function normalizeTeamWriteScopesMode(value: unknown): TeamWriteScopesMode {
  return value === 'enforced' ? 'enforced' : 'advisory'
}

/** Validate + normalize one writeScopes glob. Patterns are relative to the
 *  member's base cwd, use `/` separators (`\` is normalized), must not be
 *  absolute or contain `..`, and support `*` (within one path segment), `**`
 *  (zero or more segments), and `?` (one non-separator character). */
export function normalizeTeamWriteScopePattern(
  raw: string,
): { ok: true; scope: string } | { ok: false; error: string } {
  const slashed = raw.trim().replace(/\\/g, '/')
  if (!slashed) return { ok: false, error: 'writeScope must not be empty' }
  if (slashed.includes('\0')) return { ok: false, error: 'writeScope must not contain NUL bytes' }
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) {
    return { ok: false, error: 'writeScope must be relative to the member base directory' }
  }
  const out: string[] = []
  for (const part of slashed.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') return { ok: false, error: 'writeScope must not contain ".."' }
    out.push(part)
  }
  if (out.length === 0) return { ok: false, error: 'writeScope must name a path under the base directory' }
  return { ok: true, scope: out.join('/') }
}

function scopeSegmentSource(segment: string): string {
  let source = ''
  for (const ch of segment) {
    if (ch === '*') source += '[^/]*'
    else if (ch === '?') source += '[^/]'
    else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return source
}

function compileWriteScope(scope: string, caseInsensitive: boolean): RegExp | null {
  const normalized = normalizeTeamWriteScopePattern(scope)
  if (!normalized.ok) return null
  const segments = normalized.scope.split('/')
  let source = '^'
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    if (segment === '**') {
      source += i === segments.length - 1 ? '.*' : '(?:[^/]+/)*'
      continue
    }
    source += scopeSegmentSource(segment)
    if (i < segments.length - 1) source += '/'
  }
  source += '$'
  return new RegExp(source, caseInsensitive ? 'i' : '')
}

/** Does a relative path (with `/` separators, already base-relative) match a
 *  writeScopes pattern? Windows callers pass caseInsensitive: true. */
export function teamWriteScopeMatches(
  scope: string,
  relativePath: string,
  options?: { caseInsensitive?: boolean },
): boolean {
  const regex = compileWriteScope(scope, options?.caseInsensitive === true)
  if (!regex) return false
  const rel = relativePath.replace(/\\/g, '/').replace(/^\.\/+/, '')
  return regex.test(rel)
}

export type TeamRole = 'lead' | 'member'

/** Projected on SessionInfo so the sidebar/Team page can join member state
 *  from the existing session list. */
export interface SessionTeamInfo {
  rootId: string
  name: string
  parentId?: string
  role: TeamRole
  enabled: boolean
}

export const TEAM_TASK_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'] as const
export type TeamTaskStatus = (typeof TEAM_TASK_STATUSES)[number]

export function isTeamTaskStatus(value: unknown): value is TeamTaskStatus {
  return typeof value === 'string' && (TEAM_TASK_STATUSES as readonly string[]).includes(value)
}

export interface TeamTask {
  /** `task-N`, monotonic within one team. */
  id: string
  subject: string
  description: string
  status: TeamTaskStatus
  /** Member name or `lead`; absent when unowned. */
  owner?: string
  createdBy: string
  /** Task ids that must be `completed` before this task can be claimed or
   *  completed. */
  blockedBy: string[]
  /** File/glob hints — advisory unless the team enables `writeScopesMode:
   *  'enforced'`, in which case teammate Write/Edit/NotebookEdit targets are
   *  checked against these patterns. */
  writeScopes: string[]
  createdAt: number
  updatedAt: number
  /** Per-task CAS revision, bumped on every mutation. */
  revision: number
  /** Tombstone: deleted tasks stay in the store but are absent from
   *  snapshots and cannot be referenced by new dependencies. */
  deletedAt?: number
}

export type TeamMessageKind = 'message' | 'notice'

export interface TeamMessage {
  seq: number
  kind: TeamMessageKind
  from: string
  to: string
  text: string
  createdAt: number
  delivered?: boolean
  error?: string
}

/** Complete Team view pushed over WS and served by GET /sessions/:id/team.
 *  Members are intentionally NOT included: clients join them from the global
 *  session list (`SessionInfo.team`). `rev` is monotonic per team store. */
export interface TeamSnapshot {
  rootId: string
  rev: number
  enabled: boolean
  /** Team-level writeScopes policy; absent on the store file means advisory. */
  writeScopesMode: TeamWriteScopesMode
  tasks: TeamTask[]
  messages: TeamMessage[]
  /** Present when the on-disk team file is corrupt. Reads stay visible; every
   *  task/message mutation refuses until an operator repairs or deletes it. */
  failure?: string
}

export const TEAM_TASK_UPDATE_ACTIONS = [
  'claim',
  'release',
  'edit',
  'set_dependencies',
  'complete',
  'cancel',
  'reopen',
  'reassign',
  'delete',
] as const
export type TeamTaskUpdateAction = (typeof TEAM_TASK_UPDATE_ACTIONS)[number]

export interface TeamTaskCreateInput {
  subject: string
  description?: string
  owner?: string
  blockedBy?: string[]
  writeScopes?: string[]
}

export interface TeamTaskUpdateInput {
  taskId: string
  action: TeamTaskUpdateAction
  expectedRevision?: number
  subject?: string
  description?: string
  writeScopes?: string[]
  blockedBy?: string[]
  owner?: string | null
}

export interface TeamMemberSpawnInput {
  name: string
  /** Initial task delivered to the new teammate as its first user message. */
  prompt?: string
  /** How the teammate's workspace relates to the lead's: `shared` (default)
   *  shares the lead's working directory/filesystem; `worktree` provisions
   *  the member its own git worktree + branch cut from the lead's current
   *  workspace HEAD. */
  isolation?: TeamIsolationMode
}

export const TEAM_ISOLATION_MODES = ['shared', 'worktree'] as const
export type TeamIsolationMode = (typeof TEAM_ISOLATION_MODES)[number]

export function isTeamIsolationMode(value: unknown): value is TeamIsolationMode {
  return typeof value === 'string' && (TEAM_ISOLATION_MODES as readonly string[]).includes(value)
}

export interface TeamAgent {
  name: string
  sessionId: string
  role: TeamRole
  phase: 'idle' | 'working' | 'terminated' | 'dormant'
  live: boolean
  pendingPermissionCount?: number
  lastTurnSummary?: string
  /** Present when this session works in its own git worktree (a teammate
   *  spawned with `isolation: 'worktree'`, or a lead itself isolated). */
  branch?: string
  worktree?: string
}

export type TeamErrorCode =
  | 'TEAM_DISABLED'
  | 'TEAM_ROOT_REQUIRED'
  | 'TEAM_LEAD_REQUIRED'
  | 'TEAM_NAME_INVALID'
  | 'TEAM_NAME_TAKEN'
  | 'TEAM_MEMBER_LIMIT'
  | 'TEAM_MEMBER_NOT_FOUND'
  | 'TEAM_SESSION_NOT_FOUND'
  | 'TEAM_TARGET_UNAVAILABLE'
  | 'TEAM_TASK_NOT_FOUND'
  | 'TEAM_TASK_STALE_REVISION'
  | 'TEAM_TASK_BLOCKED'
  | 'TEAM_TASK_UNAUTHORIZED'
  | 'TEAM_TASK_DEPENDENCY_CYCLE'
  | 'TEAM_TASK_HAS_DEPENDENTS'
  | 'TEAM_TASK_INVALID'
  | 'TEAM_TASK_LIMIT'
  | 'TEAM_MESSAGE_EMPTY'
  | 'TEAM_MESSAGE_INVALID'
  | 'TEAM_MESSAGE_TOO_LONG'
  | 'TEAM_STORE_CORRUPT'
  | 'TEAM_STORE_BUSY'
  | 'TEAM_ISOLATION_INVALID'
  | 'TEAM_ISOLATION_FAILED'
  | 'TEAM_SETTINGS_INVALID'

/** Model-facing text used when assigning a task to a teammate (the native
 *  team tools). The Team page composes an equivalent localized message from
 *  the same task id/subject fields. */
export function formatTaskAssignmentText(task: Pick<TeamTask, 'id' | 'subject'>): string {
  return `Task "${task.subject}" (${task.id}) has been assigned to you. Claim it and start working.`
}

/** Model-visible sender prefixes. Kept here so TeamService (record/delivery)
 *  and the native Team tool/policy layer render identical text. */
export function formatTeamMessageText(from: string, text: string): string {
  return `Team message from ${from}:\n${text}`
}

export function formatTeamNoticeText(memberName: string, summary?: string): string {
  const trimmed = summary?.trim()
  if (!trimmed) return `Team notice: teammate "${memberName}" finished a turn.`
  const clipped = trimmed.length > TEAM_NOTICE_SUMMARY_MAX
    ? `${trimmed.slice(0, TEAM_NOTICE_SUMMARY_MAX - 3).trimEnd()}...`
    : trimmed
  return `Team notice: teammate "${memberName}" finished a turn.\n${clipped}`
}

/** Model-facing notice injected into the lead when a teammate begins waiting
 *  for a human approval (tool permission / question / plan review / plugin
 *  approval). The lead cannot approve — only the user answers on the Team page. */
export function formatTeamApprovalNoticeText(memberName: string, requestLabel: string): string {
  const raw = requestLabel.trim() || 'a pending request'
  const label = raw.length > 120 ? `${raw.slice(0, 117)}...` : raw
  return `Team notice: teammate "${memberName}" is waiting for the user to approve: ${label}. The teammate stays blocked until the user responds from the Team page; you cannot approve it.`
}

/** Machine-readable origin of a team-delivered user turn, carried on the
 *  transcript frame (`origin`) and persisted as the native user/message
 *  source. The model-facing text keeps its sender prefix; this is provenance. */
export interface TeamMessageOrigin {
  kind: 'team-message' | 'team-notice'
  from: string
}

/** Split the model-facing `Team message from <from>:` prefix off for display.
 *  Returns the original text with an empty prefix when it does not match. */
export function splitTeamMessagePrefix(from: string, text: string): { prefix: string; body: string } {
  const prefix = `Team message from ${from}:\n`
  return text.startsWith(prefix) ? { prefix, body: text.slice(prefix.length) } : { prefix: '', body: text }
}

/** Split the leading `Team notice: ` label off for display (the transcript
 *  card header already names the notice). */
export function splitTeamNoticePrefix(text: string): { prefix: string; body: string } {
  const prefix = 'Team notice: '
  return text.startsWith(prefix) ? { prefix, body: text.slice(prefix.length) } : { prefix: '', body: text }
}