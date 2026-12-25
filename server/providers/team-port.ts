// Neutral port between the native core's Team tools/policy and the host's
// TeamService. The core only sees shared/team.ts types + this interface; the
// host implementation maps TeamError into TeamToolError so stable TEAM_*
// codes cross the boundary without importing host service modules.

import type {
  TeamAgent,
  TeamErrorCode,
  TeamMemberSpawnInput,
  TeamMemberUpdateInput,
  TeamMessage,
  TeamPermissionRequest,
  TeamPermissionRequestInput,
  TeamReportInput,
  TeamRole,
  TeamShutdownRequest,
  TeamShutdownResponseInput,
  TeamTask,
  TeamTaskCreateInput,
  TeamTaskStatus,
  TeamTaskUpdateInput,
  TeamDisbandInput,
  TeamDisbandResult,
  TeamWorktreeDiscardInput,
  TeamWorktreeDiscardResult,
  TeamWorktreeMergeInput,
  TeamWorktreeMergeResult,
  TeamWorktreeStatus,
  TeamWaitInput,
  TeamWaitResult,
  TeamWriteScopesMode,
} from '../../shared/team.js'

export interface TeamToolContext {
  rootId: string
  selfId: string
  /** `lead` for the root session, the unique member slug otherwise. */
  name: string
  role: TeamRole
  /** Live Team mode flag (root's `teamMode`, mirrored for members). Tools and
   *  policy mount only while this is true. */
  enabled: boolean
  /** Present when this session works in a git worktree (isolated spawn or an
   *  entered active worktree); branch is null for a detached active worktree. */
  worktree?: { branch: string | null; path: string }
  /** Team-level writeScopes policy (advisory default; enforced checks
   *  teammate Write/Edit/NotebookEdit targets). */
  writeScopesMode: TeamWriteScopesMode
  /** Opt-in board advancement settings (Team page toggles): idle teammates
   *  auto-claim ready unowned tasks; the lead gets stale-task notices. */
  autoClaim: boolean
  staleReminders: boolean
}

/** Stable model-visible error carried across the port. */
export class TeamToolError extends Error {
  readonly code: TeamErrorCode
  constructor(code: TeamErrorCode, message: string) {
    super(message)
    this.name = 'TeamToolError'
    this.code = code
  }
}

export interface TeamToolPort {
  /** Live identity/role/mode for the calling session; null when the session
   *  is not part of a team. Read on every tool rebuild and every turn so a
   *  Team mode toggle lands on the next turn without a respawn. */
  context(sessionId: string): TeamToolContext | null
  spawnMember(sessionId: string, input: TeamMemberSpawnInput): Promise<{ sessionId: string; name: string }>
  /** Lead-only member lifecycle: stop the current turn, sleep an idle member,
   *  or wake a dormant/slept member. Returns the member's fresh team state. */
  updateMember(sessionId: string, input: TeamMemberUpdateInput): Promise<TeamAgent>
  /** Lead-only, destructive: remove a teammate and delete its session (its
   *  open tasks are released back to the unowned pending pool). */
  removeMember(sessionId: string, member: string): Promise<{ sessionId: string; name: string }>
  listAgents(sessionId: string): Promise<TeamAgent[]>
  sendMessage(
    sessionId: string,
    input: { to: string; text: string; steer?: boolean },
  ): Promise<TeamMessage>
  createTask(
    sessionId: string,
    input: TeamTaskCreateInput,
    opts?: { deferAutoClaim?: boolean },
  ): Promise<TeamTask>
  /** Lead-only: trigger the opt-in auto-claim for the team's next ready
   *  unowned pending task (used after a deferred TaskCreated hook allows an
   *  unowned create). Returns the claimed task, or null when nothing was
   *  claimable. */
  autoClaim(sessionId: string): Promise<TeamTask | null>
  listTasks(
    sessionId: string,
    filter?: { status?: TeamTaskStatus; owner?: string },
  ): Promise<TeamTask[]>
  getTask(sessionId: string, taskId: string): Promise<TeamTask>
  updateTask(sessionId: string, input: TeamTaskUpdateInput): Promise<TeamTask>
  /** Structured task report (verification loop input) from the task owner or lead. */
  reportTask(sessionId: string, input: TeamReportInput): Promise<TeamTask>
  /** Internal rollback for a task just created by the caller when the
   *  TaskCreated hook blocks (or throws): tombstones it regardless of a
   *  concurrent claim and drops its id from other tasks' blockedBy. */
  discardTask(sessionId: string, taskId: string): Promise<void>
  /** Team write-scope guard for a resolved final target path (after the tool's
   *  own path fence). Returns null when allowed, or a model-visible denial
   *  message when enforced writeScopes deny the write. */
  checkWriteScope(sessionId: string, targetPath: string): Promise<string | null>
  /** Lead-only: derived delivery status for worktree-isolated teammates
   *  (optionally filtered to one member name). Never mutates the repo. */
  worktreeStatus(sessionId: string, input?: { member?: string }): Promise<TeamWorktreeStatus>
  /** Lead-only: merge an isolated teammate's branch into the lead's current
   *  workspace (clean target required; conflicts abort without side effects). */
  mergeWorktree(sessionId: string, input: TeamWorktreeMergeInput): Promise<TeamWorktreeMergeResult>
  /** Lead-only, destructive: remove an isolated teammate's worktree and
   *  branch, returning the member to the shared workspace (confirm:true). */
  discardWorktree(sessionId: string, input: TeamWorktreeDiscardInput): Promise<TeamWorktreeDiscardResult>
  /** Teammate response to a graceful shutdown request (the target member only). */
  respondShutdown(sessionId: string, input: TeamShutdownResponseInput): Promise<TeamShutdownRequest>
  /** Lead-only, destructive: remove all teammates and team data while keeping
   *  the lead session itself (confirm:true). */
  disbandTeam(sessionId: string, input: TeamDisbandInput): Promise<TeamDisbandResult>
  /** Lead-only: wait for the next team board/team event (task changes,
   *  messages, shutdown responses, member settle, approvals, stale reminders,
   *  settings) or timeout. Never holds a session/store lock while waiting;
   *  `signal` aborts the wait (turn interrupted). */
  waitForTeam(sessionId: string, input: TeamWaitInput, signal?: AbortSignal): Promise<TeamWaitResult>
  /** Lead-only: propose a member permission-mode change or an extra allowed
   *  path to the USER, who approves or rejects it on the Team page. Never
   *  grants anything by itself (no model tool can approve or reject); the
   *  requested mode may not be broader than the lead's own. */
  requestPermission(sessionId: string, input: TeamPermissionRequestInput): Promise<TeamPermissionRequest>
}