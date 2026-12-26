// Agent Team shared vocabulary — the wire, persistence and tool contracts for
// a team made of one lead session plus independent teammate sessions.
//
// A teammate is a REAL session (own id, v3 log, provider handle, transcript),
// not a sidechain run. Team state that outlives a lead turn (task board,
// message log) lives in a host-level TeamStore keyed by the lead session id;
// membership is derived from SessionMeta bindings (`teamRootId`),
// `teamName` and `teamParentId`).

import type { ReasoningEffortId } from './model-capability.js'
import { presetForMode, type SdkAgentPermissionMode } from './permission-modes.js'
import type { GitRangeFile } from './git-types.js'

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
/** Model-facing prefix shared by every team notice text and its display split
 *  and batch-wrapped rendering. */
const TEAM_NOTICE_PREFIX = 'Team notice: '
/** Upper bounds for one coalesced team-delivery batch (queued while the
 *  target was busy, delivered as one user turn on the next idle boundary). */
export const TEAM_BATCH_MAX_ITEMS = 20
export const TEAM_BATCH_MAX_CHARS = 12_000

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

export const TEAM_TASK_STATUSES = ['pending', 'in_progress', 'pending_review', 'completed', 'cancelled'] as const
export type TeamTaskStatus = (typeof TEAM_TASK_STATUSES)[number]

export function isTeamTaskStatus(value: unknown): value is TeamTaskStatus {
  return typeof value === 'string' && (TEAM_TASK_STATUSES as readonly string[]).includes(value)
}

/** Structured teammate report (verification loop input): typed outcome plus
 *  summary/evidence instead of free-text prose. `done` moves the task to
 *  `pending_review`; `blocked` / `question` keep it in progress. */
export const TEAM_REPORT_OUTCOMES = ['done', 'blocked', 'question'] as const
export type TeamReportOutcome = (typeof TEAM_REPORT_OUTCOMES)[number]

export function isTeamReportOutcome(value: unknown): value is TeamReportOutcome {
  return typeof value === 'string' && (TEAM_REPORT_OUTCOMES as readonly string[]).includes(value)
}

export const TEAM_TASK_ACCEPTANCE_MAX = 16
export const TEAM_TASK_ACCEPTANCE_ITEM_MAX = 500
export const TEAM_REPORT_SUMMARY_MAX = 4000
export const TEAM_REPORT_FIELD_MAX = 4000
export const TEAM_REPORT_EVIDENCE_FILES_MAX = 50
export const TEAM_REPORT_EVIDENCE_TESTS_MAX = 20
export const TEAM_REPORT_EVIDENCE_ITEM_MAX = 500
export const TEAM_REPORT_FEEDBACK_MAX = 4000

export interface TeamReportTest {
  command: string
  ok: boolean
}

export interface TeamReportEvidence {
  files?: string[]
  tests?: TeamReportTest[]
  commit?: string
  branch?: string
}

export interface TeamTaskReport {
  outcome: TeamReportOutcome
  summary: string
  evidence?: TeamReportEvidence
  blocker?: string
  question?: string
  /** Reporter name (`lead` or teammate slug). */
  by: string
  at: number
}

export type TeamTaskVerificationDecision = 'accepted' | 'changes_requested'

export interface TeamTaskVerification {
  decision: TeamTaskVerificationDecision
  feedback?: string
  /** Verifier name (always `lead` today). */
  by: string
  at: number
}

export interface TeamReportInput {
  taskId: string
  outcome: TeamReportOutcome
  summary: string
  evidence?: TeamReportEvidence
  blocker?: string
  question?: string
  expectedRevision?: number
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
  /** Optional acceptance criteria the verification loop checks against. */
  acceptanceCriteria?: string[]
  /** Latest structured report from the owner (or lead). */
  report?: TeamTaskReport
  /** Latest verification decision (accept / request changes). */
  verification?: TeamTaskVerification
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
  /** Opt-in board advancement: idle teammates auto-claim ready unowned tasks
   *  and a newly-ready task is auto-claimed for an idle teammate (default off). */
  autoClaim: boolean
  /** Opt-in: send the lead one deduped board notice when tasks go stale
   *  (default off). The Team page stale badges are always derived. */
  staleReminders: boolean
  tasks: TeamTask[]
  messages: TeamMessage[]
  /** Bounded shutdown requests (pending/approved/rejected); omitted when empty. */
  shutdownRequests?: TeamShutdownRequest[]
  /** Bounded permission-collaboration requests from the lead model awaiting
   *  user approval / recently decided; omitted when empty (Phase C-2). */
  permissionRequests?: TeamPermissionRequest[]
  /** Present when the on-disk team file is corrupt. Reads stay visible; every
   *  task/message mutation refuses until an operator repairs or deletes it. */
  failure?: string
}

export const TEAM_TASK_UPDATE_ACTIONS = [
  'claim',
  'release',
  'edit',
  'complete',
  'accept',
  'request_changes',
  'cancel',
  'reopen',
  'delete',
] as const
export type TeamTaskUpdateAction = (typeof TEAM_TASK_UPDATE_ACTIONS)[number]

export interface TeamTaskCreateInput {
  subject: string
  description?: string
  owner?: string
  blockedBy?: string[]
  writeScopes?: string[]
  acceptanceCriteria?: string[]
}

export interface TeamTaskUpdateInput {
  taskId: string
  action: TeamTaskUpdateAction
  expectedRevision?: number
  /** `edit`: replacement subject. */
  subject?: string
  /** `edit`: replacement description. */
  description?: string
  /** `edit`: replacement write scopes (relative globs). */
  writeScopes?: string[]
  /** `edit`: replacement acceptance criteria. */
  acceptanceCriteria?: string[]
  /** `edit`: replacement dependency task ids (validated for unknowns/cycles). */
  blockedBy?: string[]
  /** `edit`: lead-only replacement owner name, or null to clear. */
  owner?: string | null
  /** `request_changes` (and optionally `accept`) verification feedback. */
  feedback?: string
}

/** Dependencies of `task` that are not yet satisfied (missing, deleted or not
 *  `completed`). Shared by the server (claim/complete guards, auto-claim) and
 *  the Team page (disabled claim + tooltip). */
export function teamTaskOpenBlockers(task: Pick<TeamTask, 'blockedBy'>, tasks: readonly TeamTask[]): string[] {
  if (task.blockedBy.length === 0) return []
  const byId = new Map(tasks.map((candidate) => [candidate.id, candidate] as const))
  return task.blockedBy.filter((depId) => {
    const dep = byId.get(depId)
    return !dep || dep.deletedAt !== undefined || dep.status !== 'completed'
  })
}

/** Team-level settings patch (user-only, lead identity; every field optional,
 *  at least one must be present). */
export interface TeamSettingsPatch {
  writeScopesMode?: TeamWriteScopesMode
  autoClaim?: boolean
  staleReminders?: boolean
}

/** ── Board proactive advancement (Phase C-1) ─────────────────────────
 *  1) `team_wait`: the lead waits for the next team event instead of polling.
 *     Events are derived from snapshot diffs plus member lifecycle callbacks;
 *     `seq` is per-team monotonic so the next wait can pass `sinceSeq` to
 *     catch events that arrived while it was busy. */
export const TEAM_WAIT_EVENT_KINDS = ['task', 'message', 'shutdown', 'member', 'approval', 'stale', 'settings'] as const
export type TeamWaitEventKind = (typeof TEAM_WAIT_EVENT_KINDS)[number]

export function isTeamWaitEventKind(value: unknown): value is TeamWaitEventKind {
  return typeof value === 'string' && (TEAM_WAIT_EVENT_KINDS as readonly string[]).includes(value)
}

/** Per-team retained event ring size and the max events returned by one wait. */
export const TEAM_WAIT_RING_MAX = 50
export const TEAM_WAIT_RETURN_MAX = 20
export const TEAM_WAIT_TIMEOUT_DEFAULT_MS = 30_000
export const TEAM_WAIT_TIMEOUT_MAX_MS = 60_000

export interface TeamWaitEvent {
  /** Per-team monotonic event sequence (starts at 1). */
  seq: number
  at: number
  kind: TeamWaitEventKind
  /** Task id for task / task-specific stale events. */
  taskId?: string
  /** Teammate name for member / approval / message events. */
  member?: string
  /** One-line model-facing summary. */
  summary: string
}

export interface TeamWaitInput {
  timeoutMs?: number
  sinceSeq?: number
  kinds?: TeamWaitEventKind[]
  taskId?: string
}

export interface TeamWaitResult {
  status: 'event' | 'timeout' | 'aborted'
  elapsedMs: number
  /** For `event`: the seq of the last returned event (pass as the next
   *  sinceSeq); for `timeout` / `aborted`: the latest team event seq. */
  seq: number
  events: TeamWaitEvent[]
  /** True when more matching events remain beyond the returned slice (next
   *  wait with sinceSeq = seq returns them immediately) or when sinceSeq
   *  predates the retained ring (old events were evicted). */
  truncated: boolean
}

/** 2) Stale derivation: one rule shared by the server stale scan and the
 *  Team page badges. A task is stale only once the owner is inactive (or the
 *  lead has not reviewed a pending_review task) for TEAM_STALE_AFTER_MS. */
export const TEAM_STALE_AFTER_MS = 15 * 60_000
export const TEAM_STALE_REASONS = ['unclaimed', 'not_started', 'no_progress', 'awaiting_review'] as const
export type TeamTaskStaleReason = (typeof TEAM_STALE_REASONS)[number]

export interface TeamTaskStale {
  reason: TeamTaskStaleReason
  /** Age in ms of the timestamp the reason is measured from. */
  ageMs: number
}

/** Minimal member activity shape shared by the server host state and the
 *  client SessionInfo. */
export interface TeamStaleMemberActivity {
  running?: boolean
  slept?: boolean
  terminated?: boolean
  working?: boolean
  phase?: string
  turnInFlight?: boolean
  pendingPermissionCount?: number
}

/** A member is active (so its in-progress task is NOT stale) when it is live
 *  and either working, has a turn in flight, or is waiting for a user
 *  approval. Dormant/slept/terminated members and idle ones are inactive. */
export function isTeamMemberActiveForStale(input: TeamStaleMemberActivity): boolean {
  if (input.terminated === true || input.slept === true || input.running === false) return false
  return input.working === true
    || input.phase === 'working'
    || input.turnInFlight === true
    || (input.pendingPermissionCount ?? 0) > 0
}

/** Derive a stale marker for one task. `ownerActive` is the owner's activity
 *  per `isTeamMemberActiveForStale`; the lead's own tasks never go stale. */
export function deriveTeamTaskStale(
  task: Pick<TeamTask, 'status' | 'owner' | 'createdAt' | 'updatedAt' | 'report' | 'deletedAt'>,
  ownerActive: boolean,
  now: number,
  thresholdMs: number = TEAM_STALE_AFTER_MS,
): TeamTaskStale | null {
  if (task.deletedAt !== undefined || thresholdMs <= 0) return null
  if (task.owner === TEAM_LEAD_NAME) return null
  switch (task.status) {
    case 'pending': {
      if (ownerActive) return null
      const ageMs = now - task.createdAt
      if (ageMs < thresholdMs) return null
      return { reason: task.owner === undefined ? 'unclaimed' : 'not_started', ageMs }
    }
    case 'in_progress': {
      if (ownerActive) return null
      const since = Math.max(task.updatedAt, task.report?.at ?? 0)
      const ageMs = now - since
      if (ageMs < thresholdMs) return null
      return { reason: 'no_progress', ageMs }
    }
    case 'pending_review': {
      const since = task.report?.at ?? task.updatedAt
      const ageMs = now - since
      if (ageMs < thresholdMs) return null
      return { reason: 'awaiting_review', ageMs }
    }
    default:
      return null
  }
}

/** 3) Model-facing texts for auto-claim and stale reminders. The board-level
 *  reminder is a `Team notice: task board: ...` notice (from TEAM_BOARD_NAME)
 *  so the transcript batch parser renders it as its own labelled block. */
export const TEAM_BOARD_NAME = 'task board'
export const TEAM_BOARD_NOTICE_PREFIX = `${TEAM_NOTICE_PREFIX}${TEAM_BOARD_NAME}: `

export function formatTaskAutoClaimText(task: Pick<TeamTask, 'id' | 'subject'>): string {
  return `Task "${task.subject}" (${task.id}) was auto-claimed for you (team auto-claim is on). Start working on it now and report progress with team_report.`
}

export interface TeamStaleNoticeItem {
  task: Pick<TeamTask, 'id' | 'subject' | 'status' | 'owner'>
  stale: TeamTaskStale
}

/** Character budget for one stale board notice (kept well below the message
 *  text ceiling so a large board cannot produce a giant prompt block). */
export const TEAM_STALE_NOTICE_MAX = 2000

function formatStaleAge(ageMs: number): string {
  const minutes = Math.max(1, Math.round(ageMs / 60_000))
  return `${minutes}m`
}

/** Model-facing board notice listing tasks that went stale (one per stale
 *  episode). Bounded by TEAM_STALE_NOTICE_MAX: the tail lists how many more
 *  stale tasks did not fit. */
export function formatTeamStaleTasksNoticeText(items: readonly TeamStaleNoticeItem[]): string {
  if (items.length === 0) return ''
  const footer = '\nReview the task board: reassign the work, request changes, or remind the owner.'
  const lines: string[] = []
  let used = TEAM_BOARD_NOTICE_PREFIX.length + footer.length
  // Reserve room for the "… and N more" tail (N <= task cap, 3 digits).
  const tailReserve = 48
  for (const { task, stale } of items) {
    const owner = task.owner !== undefined ? `, owner ${task.owner}` : ', unowned'
    const line = `Task "${task.subject}" (${task.id}) [${task.status}${owner}] is stale (${stale.reason}, ${formatStaleAge(stale.ageMs)}).`
    if (lines.length > 0 && used + line.length + 1 + tailReserve > TEAM_STALE_NOTICE_MAX) break
    lines.push(line)
    used += line.length + 1
  }
  const more = items.length - lines.length
  const moreLine = more > 0 ? `\n… and ${more} more stale task(s).` : ''
  return `${TEAM_BOARD_NOTICE_PREFIX}${lines.join('\n')}${moreLine}${footer}`
}

/** Canonical permission modes a `team_spawn` override may select (the three
 *  user-facing presets: Ask / Auto / Bypass). Legacy `acceptEdits`/`dontAsk`
 *  stay accepted on persisted sessions but are not offered for spawning. */
export const TEAM_MEMBER_PERMISSION_MODES = ['default', 'auto', 'bypassPermissions'] as const satisfies readonly SdkAgentPermissionMode[]
export type TeamMemberPermissionMode = (typeof TEAM_MEMBER_PERMISSION_MODES)[number]

export function isTeamMemberPermissionMode(value: unknown): value is TeamMemberPermissionMode {
  return typeof value === 'string' && (TEAM_MEMBER_PERMISSION_MODES as readonly string[]).includes(value)
}

/** Optional per-member configuration overrides carried by `team_spawn`.
 *  Unspecified fields inherit the lead session's configuration. A personal
 *  agent preset (`agent`) carries prompt / tools / skills / MCP / hooks /
 *  maxTurns and may pin model / effort / permissionMode; pinned fields win at
 *  runtime and conflict with an explicit override of the same field. */
export interface TeamMemberComposition {
  /** Base model override (exact id from the lead profile's modelList). */
  model?: string
  /** Explicit reasoning level; `null` clears the lead's inherited level. */
  effort?: ReasoningEffortId | null
  /** Personal agent preset name; `null` clears the lead's inherited persona. */
  agent?: string | null
  /** Base permission mode; must not be broader than the lead's. */
  permissionMode?: TeamMemberPermissionMode
}

/** How a teammate's initial conversation context is seeded at spawn:
 *  `fresh` (default) starts empty; `fork` inherits the lead's completed
 *  conversation history up to now (requires at least one completed lead
 *  turn; copies the whole completed history, not an earlier branch point). */
export const TEAM_SPAWN_CONTEXTS = ['fresh', 'fork'] as const
export type TeamSpawnContext = (typeof TEAM_SPAWN_CONTEXTS)[number]

export function isTeamSpawnContext(value: unknown): value is TeamSpawnContext {
  return typeof value === 'string' && (TEAM_SPAWN_CONTEXTS as readonly string[]).includes(value)
}

export interface TeamMemberSpawnInput extends TeamMemberComposition {
  name: string
  /** Initial task delivered to the new teammate as its first user message. */
  prompt?: string
  /** How the teammate's workspace relates to the lead's: `shared` (default)
   *  shares the lead's working directory/filesystem; `worktree` provisions
   *  the member its own git worktree + branch cut from the lead's current
   *  workspace HEAD. */
  isolation?: TeamIsolationMode
  /** Conversation context seed: `fresh` (default) starts empty; `fork`
   *  inherits the lead's completed conversation history up to now. */
  context?: TeamSpawnContext
}

/** Partial post-spawn member configuration edit (Team page). All fields are
 *  optional, but at least one must be present; `null` resets the base value
 *  (model → the lead's current model; effort → the model default; agent →
 *  no persona). Validation mirrors the `team_spawn` composition rules. */
export interface TeamMemberConfigPatch {
  model?: string | null
  effort?: ReasoningEffortId | null
  agent?: string | null
}

/** Base configuration fields that changed after a member config edit. */
export interface TeamMemberConfigChange {
  model?: string
  /** `null` means the explicit effort was cleared back to the model default. */
  effort?: ReasoningEffortId | null
  /** `null` means the agent persona was cleared. */
  agent?: string | null
}

/** Lead-side member lifecycle actions: stop the current turn, sleep an idle
 *  member to dormant, wake a dormant/slept member without starting a turn,
 *  rename the member, or request a graceful shutdown. */
export const TEAM_MEMBER_UPDATE_ACTIONS = ['stop', 'sleep', 'wake', 'rename', 'shutdown_request'] as const
export type TeamMemberUpdateAction = (typeof TEAM_MEMBER_UPDATE_ACTIONS)[number]

export function isTeamMemberUpdateAction(value: unknown): value is TeamMemberUpdateAction {
  return typeof value === 'string' && (TEAM_MEMBER_UPDATE_ACTIONS as readonly string[]).includes(value)
}

export interface TeamMemberUpdateInput {
  /** Teammate name as shown by team_list_agents (never `lead`). */
  member: string
  action: TeamMemberUpdateAction
  /** New teammate name for `rename` (same slug rules as team_spawn). */
  name?: string
  /** Optional reason for `shutdown_request`. */
  reason?: string
}

/** Graceful shutdown protocol (Phase B-4): the lead requests a shutdown, the
 *  member answers approve/reject through `team_shutdown_response`; approving
 *  lets the current turn finish and then auto-sleeps the member. Requests are
 *  persisted on the team record (bounded) so a restart does not lose them. */
export const TEAM_SHUTDOWN_REQUESTS_MAX = 16
export const TEAM_SHUTDOWN_REASON_MAX = 500
export const TEAM_SHUTDOWN_REQUEST_STATES = ['pending', 'approved', 'rejected'] as const
export type TeamShutdownRequestState = (typeof TEAM_SHUTDOWN_REQUEST_STATES)[number]

export function isTeamShutdownRequestState(value: unknown): value is TeamShutdownRequestState {
  return typeof value === 'string' && (TEAM_SHUTDOWN_REQUEST_STATES as readonly string[]).includes(value)
}

export const TEAM_SHUTDOWN_DECISIONS = ['approve', 'reject'] as const
export type TeamShutdownDecision = (typeof TEAM_SHUTDOWN_DECISIONS)[number]

export function isTeamShutdownDecision(value: unknown): value is TeamShutdownDecision {
  return typeof value === 'string' && (TEAM_SHUTDOWN_DECISIONS as readonly string[]).includes(value)
}

export interface TeamShutdownRequest {
  /** `shutdown-<8 hex>` — stable id the member echoes back. */
  id: string
  memberId: string
  /** Snapshot of the member name (kept in sync across renames). */
  memberName: string
  state: TeamShutdownRequestState
  /** Lead's reason, when supplied. */
  reason?: string
  /** Member's response note (required for reject). */
  responseReason?: string
  requestedAt: number
  respondedAt?: number
}

export interface TeamShutdownResponseInput {
  requestId: string
  decision: TeamShutdownDecision
  reason?: string
}

/** Lead-only destructive team teardown that keeps the lead session itself. */
export interface TeamDisbandInput {
  confirm: boolean
}

export interface TeamDisbandResult {
  removedMembers: number
  removedNames: string[]
}

/** Permission collaboration (Phase C-2): the lead MODEL may only PROPOSE a
 *  member permission-mode change or an extra allowed path; the USER alone
 *  approves or rejects it on the Team page (no model tool can decide), and the
 *  user can also change a member's mode directly. Requests are persisted on
 *  the team record (bounded) so a restart does not lose pending proposals. */
export const TEAM_PERMISSION_REQUEST_KINDS = ['permission_mode', 'allowed_path'] as const
export type TeamPermissionRequestKind = (typeof TEAM_PERMISSION_REQUEST_KINDS)[number]

export function isTeamPermissionRequestKind(value: unknown): value is TeamPermissionRequestKind {
  return typeof value === 'string' && (TEAM_PERMISSION_REQUEST_KINDS as readonly string[]).includes(value)
}

export const TEAM_PERMISSION_REQUEST_STATES = ['pending', 'approved', 'rejected'] as const
export type TeamPermissionRequestState = (typeof TEAM_PERMISSION_REQUEST_STATES)[number]

export function isTeamPermissionRequestState(value: unknown): value is TeamPermissionRequestState {
  return typeof value === 'string' && (TEAM_PERMISSION_REQUEST_STATES as readonly string[]).includes(value)
}

export const TEAM_PERMISSION_REQUESTS_MAX = 16
export const TEAM_PERMISSION_REASON_MAX = 500
export const TEAM_PERMISSION_PATH_MAX = 1024

export interface TeamPermissionRequest {
  /** `perm-<8 hex>` — stable id the user decision routes address. */
  id: string
  kind: TeamPermissionRequestKind
  memberId: string
  /** Snapshot of the member name (kept in sync across renames). */
  memberName: string
  /** Canonical mode for `permission_mode` requests; absent otherwise. */
  permissionMode?: TeamMemberPermissionMode
  /** Normalized absolute directory for `allowed_path` requests; absent otherwise. */
  allowedPath?: string
  /** Lead's reason, when supplied. */
  reason?: string
  state: TeamPermissionRequestState
  /** User's response note (optional for reject/approve). */
  responseReason?: string
  requestedAt: number
  respondedAt?: number
}

/** Lead-only proposal input (`team_permission_request`): exactly one of
 *  `permissionMode` / `allowedPath`. */
export interface TeamPermissionRequestInput {
  /** Teammate name as shown by team_list_agents (never `lead`). */
  member: string
  permissionMode?: TeamMemberPermissionMode
  allowedPath?: string
  reason?: string
}

/** User reject input (optional reason). */
export interface TeamPermissionDecisionInput {
  reason?: string
}

/** Rank of a permission mode's nearest user-facing preset (ask < auto <
 *  bypass). Used to cap lead-initiated permission-mode proposals at the
 *  lead's own effective mode; the user's direct choice is not capped. */
export function teamPermissionModeRank(mode: SdkAgentPermissionMode | string | undefined): number {
  switch (presetForMode(mode)) {
    case 'ask':
      return 0
    case 'auto':
      return 1
    case 'bypass':
      return 2
  }
}

export const TEAM_ISOLATION_MODES = ['shared', 'worktree'] as const
export type TeamIsolationMode = (typeof TEAM_ISOLATION_MODES)[number]

export function isTeamIsolationMode(value: unknown): value is TeamIsolationMode {
  return typeof value === 'string' && (TEAM_ISOLATION_MODES as readonly string[]).includes(value)
}

/** Caps for the worktree delivery surface (Phase B-3): file lists in a status
 *  response are bounded so a huge branch cannot bloat the Team page or a tool
 *  result, and the optional auto-commit message has a UTF-8 byte ceiling
 *  (validated by byte length, not code units). */
export const TEAM_WORKTREE_FILES_MAX = 200
export const TEAM_WORKTREE_DIRTY_FILES_MAX = 200
export const TEAM_WORKTREE_MESSAGE_MAX = 4000

/** Uncommitted changes in an isolated member's worktree (counts + the
 *  bounded path list). Only computable while the worktree directory exists;
 *  `null` on a delivery means the directory is gone or unreadable. `total` is
 *  the number of changed paths (the `files` list is capped at
 *  `TEAM_WORKTREE_DIRTY_FILES_MAX`), so never use `files.length` as the count. */
export interface TeamWorktreeDirty {
  staged: number
  unstaged: number
  untracked: number
  total: number
  files: string[]
}

export interface TeamWorktreeDiffSummary {
  files: number
  insertions: number
  deletions: number
}

/** Derived delivery state for one worktree-isolated teammate, relative to the
 *  lead's current workspace HEAD. Computed on demand — never persisted. */
export interface TeamWorktreeDelivery {
  memberId: string
  name: string
  branch: string
  path: string
  baseSha: string
  /** Branch tip; absent when the branch no longer exists. */
  headSha?: string
  /** Commits on the branch not yet in the lead target HEAD. */
  ahead: number
  /** Commits on the lead target HEAD not in the branch. */
  behind: number
  /** The branch did some work (headSha !== baseSha) and all of it is already
   *  in the lead target history (`ahead === 0`). */
  merged: boolean
  /** false when the branch was deleted out-of-band; only the worktree dir/meta remain. */
  available: boolean
  /** false when the branch state could not be determined (git failure or
   *  unreadable progress): `ahead`, `behind` and `merged` are then
   *  placeholders and the delivery must not be treated as safe to clean up.
   *  A branch confirmed missing is `available: false, known: true`. */
  known: boolean
  /** Whether the worktree directory currently exists. */
  worktreeExists: boolean
  dirty: TeamWorktreeDirty | null
  /** Committed changes since the fork base (`baseSha...branch`); null when unavailable. */
  diff: TeamWorktreeDiffSummary | null
  files: GitRangeFile[]
  filesTruncated: boolean
  /** Files that would conflict if merged into the lead target HEAD (read-only
   *  preview); `null` when unknown / unsupported by the local git. */
  conflicts: string[] | null
  /** The member is inside a turn (`phase === 'working'` / turnInFlight) or is
   *  live in another host instance (`hostedElsewhere`); merge and discard are
   *  refused until it settles. */
  busy: boolean
}

/** The workspace a merge lands in: the lead's current workspace (or the
 *  active EnterWorktree path). `branch` is null on a detached HEAD. */
export interface TeamWorktreeTarget {
  sessionId: string
  cwd: string
  branch: string | null
  headSha: string | null
  dirty: boolean
}

export interface TeamWorktreeStatus {
  target: TeamWorktreeTarget | null
  worktrees: TeamWorktreeDelivery[]
}

export interface TeamWorktreeMergeInput {
  /** Teammate name as shown by team_list_agents (never `lead`). */
  member: string
  /** Commit the member's uncommitted changes on its branch before merging. */
  commitUncommitted?: boolean
  /** Optional commit message for the auto-commit (default `team: <name> worktree`). */
  message?: string
}

export interface TeamWorktreeMergeResult {
  merged: boolean
  /** True when the branch's work was already in the lead target (no-op merge). */
  alreadyMerged: boolean
  memberId: string
  branch: string
  targetBranch: string
  /** Lead target HEAD after the merge. */
  headSha: string
  files: number
  insertions: number
  deletions: number
  /** Number of uncommitted files auto-committed before the merge (absent when none). */
  committedFiles?: number
}

export interface TeamWorktreeDiscardInput {
  member: string
  /** Destructive action: must be `true`, else TEAM_WORKTREE_CONFIRM_REQUIRED. */
  confirm: boolean
}

export interface TeamWorktreeDiscardResult {
  memberId: string
  branch: string
  branchDeleted: boolean
  worktreeRemoved: boolean
  /** True when the branch was already merged into the lead target (cleanup, no work lost). */
  merged: boolean
  discardedCommits: number
  discardedDirtyFiles: number
  /** The member session's new shared cwd; null when the session no longer exists. */
  cwd: string | null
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
  /** Effective current configuration (the spawn composition as applied). */
  model?: string
  effort?: ReasoningEffortId
  permissionMode?: SdkAgentPermissionMode
  agent?: string
  /** Latest active graceful-shutdown request for this member (pending/approved). */
  shutdown?: { requestId: string; state: TeamShutdownRequestState }
}

export type TeamErrorCode =
  | 'TEAM_DISABLED'
  | 'TEAM_ROOT_REQUIRED'
  | 'TEAM_LEAD_REQUIRED'
  | 'TEAM_NAME_INVALID'
  | 'TEAM_NAME_TAKEN'
  | 'TEAM_MEMBER_LIMIT'
  | 'TEAM_MEMBER_NOT_FOUND'
  | 'TEAM_MEMBER_NOT_IDLE'
  | 'TEAM_MEMBER_ACTION_INVALID'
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
  | 'TEAM_REPORT_INVALID'
  | 'TEAM_MESSAGE_EMPTY'
  | 'TEAM_MESSAGE_INVALID'
  | 'TEAM_MESSAGE_TOO_LONG'
  | 'TEAM_STORE_CORRUPT'
  | 'TEAM_STORE_BUSY'
  | 'TEAM_ISOLATION_INVALID'
  | 'TEAM_ISOLATION_FAILED'
  | 'TEAM_MEMBER_CONFIG_INVALID'
  | 'TEAM_MEMBER_CONFIG_APPLY_FAILED'
  | 'TEAM_FORK_UNAVAILABLE'
  | 'TEAM_SETTINGS_INVALID'
  | 'TEAM_WORKTREE_INVALID'
  | 'TEAM_WORKTREE_UNAVAILABLE'
  | 'TEAM_WORKTREE_BUSY'
  | 'TEAM_WORKTREE_DIRTY'
  | 'TEAM_WORKTREE_TARGET_DIRTY'
  | 'TEAM_WORKTREE_TARGET_DETACHED'
  | 'TEAM_WORKTREE_EMPTY'
  | 'TEAM_WORKTREE_CONFLICT'
  | 'TEAM_WORKTREE_CONFIRM_REQUIRED'
  | 'TEAM_SHUTDOWN_INVALID'
  | 'TEAM_SHUTDOWN_NOT_FOUND'
  | 'TEAM_SHUTDOWN_UNAUTHORIZED'
  | 'TEAM_DISBAND_CONFIRM_REQUIRED'
  | 'TEAM_DISBAND_FAILED'
  | 'TEAM_PERMISSION_INVALID'
  | 'TEAM_PERMISSION_PINNED'
  | 'TEAM_PERMISSION_NOT_FOUND'
  | 'TEAM_PERMISSION_APPLY_FAILED'
  | 'TEAM_WAIT_INVALID'

/** Model-facing text used when assigning a task to a teammate (the native
 *  team tools). The Team page composes an equivalent localized message from
 *  the same task id/subject fields. */
export function formatTaskAssignmentText(task: Pick<TeamTask, 'id' | 'subject'>): string {
  return `Task "${task.subject}" (${task.id}) has been assigned to you. Claim it and start working.`
}

/** Model-facing message sent to the owner when the lead requests changes. */
export function formatTaskChangesRequestedText(
  task: Pick<TeamTask, 'id' | 'subject'>,
  feedback: string,
): string {
  return `Task "${task.subject}" (${task.id}) needs changes:\n${feedback.trim()}`
}

/** Model-facing notice sent to the lead when a teammate files a structured
 *  report. Summary is clipped like the completion notice; the full report stays
 *  on the task (`team_task_get`). */
export function formatTeamReportNoticeText(
  reporter: string,
  task: Pick<TeamTask, 'id' | 'subject'>,
  report: Pick<TeamTaskReport, 'outcome' | 'summary' | 'blocker' | 'question'>,
): string {
  const suffix = report.outcome === 'done' ? ' — awaiting review' : ''
  const raw = `${TEAM_NOTICE_PREFIX}teammate "${reporter}" reported task "${task.subject}" (${task.id}) as ${report.outcome}${suffix}.\n${report.summary.trim()}`
  const extra = report.outcome === 'blocked' && report.blocker
    ? `\nBlocker: ${report.blocker}`
    : report.outcome === 'question' && report.question
      ? `\nQuestion: ${report.question}`
      : ''
  const full = raw + extra
  return full.length > 1200 ? `${full.slice(0, 1197).trimEnd()}...` : full
}

/** Model-visible sender prefixes. Kept here so TeamService (record/delivery)
 *  and the native Team tool/policy layer render identical text. */
export function formatTeamMessageText(from: string, text: string): string {
  return `Team message from ${from}:\n${text}`
}

export function formatTeamNoticeText(memberName: string, summary?: string): string {
  const trimmed = summary?.trim()
  if (!trimmed) return `${TEAM_NOTICE_PREFIX}teammate "${memberName}" finished a turn.`
  const clipped = trimmed.length > TEAM_NOTICE_SUMMARY_MAX
    ? `${trimmed.slice(0, TEAM_NOTICE_SUMMARY_MAX - 3).trimEnd()}...`
    : trimmed
  return `${TEAM_NOTICE_PREFIX}teammate "${memberName}" finished a turn.\n${clipped}`
}

/** Completion-notice boilerplate: `formatTeamNoticeText` opens every
 *  finished-turn notice with `teammate "<name>" finished a turn.` plus an
 *  optional summary paragraph. The transcript card label already names the
 *  sender and the notice kind, so display and search drop the boilerplate
 *  when a summary follows; a bare completion notice (no summary) keeps the
 *  line as its only content. Non-completion notices (approval, report, board,
 *  shutdown, config change) never match and pass through verbatim. */
const TEAM_NOTICE_TURN_END_RE = /^teammate "[^"]+" finished a turn\.(?:\r?\n([\s\S]*))?$/

export function teamNoticeDisplayBody(body: string): string {
  const match = TEAM_NOTICE_TURN_END_RE.exec(body)
  if (!match) return body
  const summary = match[1]?.trim()
  return summary ? summary : body
}

/** Model-facing notice injected into the lead when a teammate begins waiting
 *  for a human approval (tool permission / question / plan review / plugin
 *  approval). The lead cannot approve — only the user answers on the Team page. */
export function formatTeamApprovalNoticeText(memberName: string, requestLabel: string): string {
  const raw = requestLabel.trim() || 'a pending request'
  const label = raw.length > 120 ? `${raw.slice(0, 117)}...` : raw
  return `${TEAM_NOTICE_PREFIX}teammate "${memberName}" is waiting for the user to approve: ${label}. The teammate stays blocked until the user responds from the Team page; you cannot approve it.`
}

/** Model-facing notice delivered to a teammate for a graceful shutdown request. */
export function formatTeamShutdownRequestText(requestId: string, reason?: string): string {
  const trimmed = reason?.trim()
  const why = trimmed ? ` Reason: ${trimmed}` : ''
  return `${TEAM_NOTICE_PREFIX}the lead requests a graceful shutdown (request ${requestId}).${why}`
    + ` Finish your current work and submit any final reports, then call team_shutdown_response`
    + ` with { requestId: "${requestId}", decision: "approve" | "reject", reason? } (a reason is required to reject).`
    + ' Approving ends your current turn and puts you to sleep; rejecting keeps you working.'
}

/** Model-facing notice sent to the lead when a member answers a shutdown request. */
export function formatTeamShutdownResponseText(
  memberName: string,
  requestId: string,
  decision: TeamShutdownDecision,
  reason?: string,
): string {
  const trimmed = reason?.trim()
  const note = trimmed ? ` — ${trimmed}` : ''
  return decision === 'approve'
    ? `${TEAM_NOTICE_PREFIX}teammate "${memberName}" approved shutdown request ${requestId} and will sleep after its current turn${note}.`
    : `${TEAM_NOTICE_PREFIX}teammate "${memberName}" rejected shutdown request ${requestId}${note}. The teammate keeps working.`
}

/** Model-facing notice sent to the lead after an approved shutdown slept the member. */
export function formatTeamShutdownCompletedText(memberName: string, requestId: string): string {
  return `${TEAM_NOTICE_PREFIX}teammate "${memberName}" shut down and is now asleep (request ${requestId}).`
}

/** Model-facing notice sent to the lead when the user approves or rejects a
 *  permission-collaboration request (starts with `teammate "<name>"` so the
 *  coalesced-batch notice parser recognizes it). */
export function formatTeamPermissionDecisionText(
  memberName: string,
  request: Pick<TeamPermissionRequest, 'id' | 'kind' | 'permissionMode' | 'allowedPath'>,
  decision: 'approved' | 'rejected',
  reason?: string,
): string {
  const what = request.kind === 'permission_mode'
    ? `permission mode ${request.permissionMode}`
    : `allowed path ${request.allowedPath}`
  const trimmed = reason?.trim()
  const note = trimmed ? ` — ${trimmed}` : ''
  return decision === 'approved'
    ? `${TEAM_NOTICE_PREFIX}teammate "${memberName}" had permission request ${request.id} (${what}) approved by the user${note}.`
    : `${TEAM_NOTICE_PREFIX}teammate "${memberName}" had permission request ${request.id} (${what}) rejected by the user${note}.`
}

/** Model-facing notice sent to the lead when the user changes a member's
 *  permission mode directly from the Team page (and supersedes any pending
 *  mode proposal for that member). */
export function formatTeamPermissionModeChangeText(memberName: string, mode: TeamMemberPermissionMode): string {
  return `${TEAM_NOTICE_PREFIX}teammate "${memberName}" permission mode was changed to ${mode} by the user; any pending permission-mode request for this teammate was superseded.`
}

/** Lead notice for a user member-config edit (Team page): lists the base
 *  fields that changed; `null` effort/agent render as their reset target. */
export function formatTeamMemberConfigChangeText(memberName: string, change: TeamMemberConfigChange): string {
  const parts: string[] = []
  if (change.model !== undefined) parts.push(`model → ${change.model}`)
  if (change.effort !== undefined) parts.push(`effort → ${change.effort ?? 'model default'}`)
  if (change.agent !== undefined) parts.push(`agent → ${change.agent ?? 'none'}`)
  return `${TEAM_NOTICE_PREFIX}teammate "${memberName}" configuration was changed by the user (${parts.join(', ')}).`
}

/** A queued team delivery held in the TeamService inbox while its target is
 *  busy, then coalesced with its siblings into one user turn. `text` is the
 *  raw message body for kind `message`, and the full model-facing notice text
 *  for kind `notice`. */
export interface TeamDeliveryBatchItem {
  kind: TeamMessageKind
  from: string
  text: string
}

/** One parsed block of a coalesced batch delivery (transcript rendering). */
export interface TeamDeliveryBatchBlock {
  kind: TeamMessageKind
  from: string
  /** Message body with its `Team message from <from>:` prefix stripped, or
   *  the notice text with its leading `Team notice: ` label stripped. */
  body: string
}

const TEAM_BATCH_TOKEN_RE = /^[0-9a-f]{8}$/
const TEAM_BATCH_HEADER_RE = /^Team batch \(([1-9]\d*) queued messages\) \[id:([0-9a-f]{8})\]:\n/
const TEAM_BATCH_MESSAGE_BLOCK_RE = /^Team message from ([^\n:]+):\n([\s\S]*)$/
const TEAM_NOTICE_BLOCK_FROM_RE = /^teammate "([^"]+)"/

function singleTeamDeliveryText(item: TeamDeliveryBatchItem): string {
  return item.kind === 'message' ? formatTeamMessageText(item.from, item.text) : item.text
}

/** Model-facing text for one queued delivery (exact legacy format), or for a
 *  batch wrapped in a self-describing envelope. The caller-supplied `token`
 *  must be freshly random per multi-item batch (never reused or derived from
 *  visible state) so body text cannot predict the per-block delimiter; a
 *  single item keeps the legacy format so rendering/provenance is unchanged. */
export function formatTeamDeliveryBatch(items: readonly TeamDeliveryBatchItem[], token: string): string {
  if (items.length === 0) return ''
  if (!TEAM_BATCH_TOKEN_RE.test(token)) throw new RangeError('team batch token must be 8 lowercase hex chars')
  if (items.length > TEAM_BATCH_MAX_ITEMS) {
    throw new RangeError(`team delivery batch supports at most ${TEAM_BATCH_MAX_ITEMS} items`)
  }
  if (items.length === 1) return singleTeamDeliveryText(items[0]!)
  const blocks = items.map((item, index) =>
    `--- [${index + 1}/${items.length}] ${token} ---\n${singleTeamDeliveryText(item)}`,
  )
  return `Team batch (${items.length} queued messages) [id:${token}]:\n${blocks.join('\n\n')}`
}

function parseTeamDeliveryBatchBlock(content: string): TeamDeliveryBatchBlock | null {
  const message = TEAM_BATCH_MESSAGE_BLOCK_RE.exec(content)
  if (message) return { kind: 'message', from: message[1]!, body: message[2]! }
  if (content.startsWith(TEAM_BOARD_NOTICE_PREFIX)) {
    return { kind: 'notice', from: TEAM_BOARD_NAME, body: content.slice(TEAM_NOTICE_PREFIX.length) }
  }
  if (content.startsWith(TEAM_NOTICE_PREFIX)) {
    const rest = content.slice(TEAM_NOTICE_PREFIX.length)
    const from = TEAM_NOTICE_BLOCK_FROM_RE.exec(rest)
    if (!from) return null
    return { kind: 'notice', from: from[1]!, body: rest }
  }
  return null
}

/** Split a batch envelope back into blocks. Returns null for single-item
 *  deliveries or any malformed envelope (the renderer falls back to raw
 *  text); block boundaries are validated against the header's count and the
 *  per-batch token so bodies cannot spoof or truncate blocks. */
export function parseTeamDeliveryBatch(raw: string): TeamDeliveryBatchBlock[] | null {
  const header = TEAM_BATCH_HEADER_RE.exec(raw)
  if (!header) return null
  const count = Number(header[1])
  const token = header[2]!
  if (!Number.isSafeInteger(count) || count < 2 || count > TEAM_BATCH_MAX_ITEMS) return null
  const blocks: TeamDeliveryBatchBlock[] = []
  let pos = header[0].length
  for (let index = 1; index <= count; index += 1) {
    const delim = `--- [${index}/${count}] ${token} ---\n`
    if (!raw.startsWith(delim, pos)) return null
    const contentStart = pos + delim.length
    let contentEnd = raw.length
    if (index < count) {
      const nextDelim = `--- [${index + 1}/${count}] ${token} ---\n`
      const nextDelimPos = raw.indexOf(`\n\n${nextDelim}`, contentStart)
      if (nextDelimPos < 0) return null
      contentEnd = nextDelimPos
      pos = nextDelimPos + 2
    }
    const blockContent = raw.slice(contentStart, contentEnd)
    if (index === count) {
      // An extra same-token delimiter after the last declared block means the
      // envelope was malformed (the last body would otherwise swallow it).
      if (new RegExp(`--- \\[\\d+/\\d+\\] ${token} ---`).test(blockContent)) return null
    }
    const block = parseTeamDeliveryBatchBlock(blockContent)
    if (!block) return null
    blocks.push(block)
  }
  return blocks
}

/** Sender/notice prefix of one parsed batch block — the model-facing text the
 *  card shows as its label (not as markdown). */
export function teamDeliveryBlockPrefix(block: TeamDeliveryBatchBlock): string {
  return block.kind === 'message' ? formatTeamMessageText(block.from, '') : TEAM_NOTICE_PREFIX
}

/** Visible body of a Team delivery once its sender prefix is split off:
 *  completion notices drop their `teammate "<name>" finished a turn.`
 *  boilerplate when a summary follows (see teamNoticeDisplayBody); messages
 *  carry the body verbatim. The transcript renderer and search extraction both
 *  go through this so what is indexed is exactly what the card shows. */
export function teamDeliveryBody(kind: TeamMessageKind, body: string): string {
  return kind === 'notice' ? teamNoticeDisplayBody(body) : body
}

/** `teamDeliveryBody` for one parsed batch block. */
export function teamDeliveryBlockBody(block: TeamDeliveryBatchBlock): string {
  return teamDeliveryBody(block.kind, block.body)
}

/** Legacy single-delivery text for one parsed batch block (sender prefix
 *  restored, completion-notice boilerplate dropped). Shared by search
 *  extraction and the transcript renderer so the indexed text and the
 *  rendered block count the same matches. */
export function formatTeamDeliveryBlockText(block: TeamDeliveryBatchBlock): string {
  return block.kind === 'message'
    ? formatTeamMessageText(block.from, block.body)
    : `${TEAM_NOTICE_PREFIX}${teamDeliveryBlockBody(block)}`
}

/** Pick the longest batch prefix within the item/character caps. A single
 *  oversized first item is still returned alone (the transport has to carry
 *  it somewhere). */
export function selectTeamDeliveryBatch(
  items: readonly TeamDeliveryBatchItem[],
  token: string,
): { items: TeamDeliveryBatchItem[]; text: string } {
  if (items.length === 0) return { items: [], text: '' }
  if (!TEAM_BATCH_TOKEN_RE.test(token)) throw new RangeError('team batch token must be 8 lowercase hex chars')
  let take = Math.min(items.length, TEAM_BATCH_MAX_ITEMS)
  while (take >= 1) {
    const slice = items.slice(0, take)
    const text = formatTeamDeliveryBatch(slice, token)
    if (take === 1 || text.length <= TEAM_BATCH_MAX_CHARS) return { items: slice, text }
    take -= 1
  }
  return { items: [], text: '' }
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
  const prefix = TEAM_NOTICE_PREFIX
  return text.startsWith(prefix) ? { prefix, body: text.slice(prefix.length) } : { prefix: '', body: text }
}