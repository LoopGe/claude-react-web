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
  /** Advisory file/glob hints — never enforced by the host. */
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
}

export interface TeamAgent {
  name: string
  sessionId: string
  role: TeamRole
  phase: 'idle' | 'working' | 'terminated' | 'dormant'
  live: boolean
  pendingPermissionCount?: number
  lastTurnSummary?: string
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