// TeamService — coordination facade over the host-level TeamStore.
//
// The service owns the team task board (CAS revisions, DAG dependencies,
// owner/lead authorization), the bounded message/notice log, teammate spawning
// (via the host port), and the snapshot subscription fan-out. The
// implementation is split into collaborators sharing one TeamRuntime; this
// facade preserves the existing public API. It never touches SessionManager
// internals directly: every session action goes through the narrow TeamHost
// port, so the service can be unit-tested with a fake host and SessionManager
// stays provider-agnostic.

import type {
  TeamAgent,
  TeamDisbandInput,
  TeamDisbandResult,
  TeamMemberConfigPatch,
  TeamMemberSpawnInput,
  TeamMemberUpdateInput,
  TeamMessage,
  TeamPermissionDecisionInput,
  TeamPermissionRequest,
  TeamPermissionRequestInput,
  TeamReportInput,
  TeamShutdownRequest,
  TeamShutdownResponseInput,
  TeamSnapshot,
  TeamTask,
  TeamTaskCreateInput,
  TeamTaskStatus,
  TeamTaskUpdateInput,
  TeamWaitInput,
  TeamWaitResult,
  TeamWorktreeDiscardInput,
  TeamWorktreeDiscardResult,
  TeamWorktreeMergeInput,
  TeamWorktreeMergeResult,
  TeamWorktreeStatus,
  TeamWriteScopesMode,
} from '../shared/team.js'
import { TeamBoardService } from './team-board-service.js'
import { TeamDeliveryService } from './team-delivery-service.js'
import { TeamMembershipService } from './team-membership-service.js'
import { TeamPermissionService } from './team-permission-service.js'
import { TeamRuntime } from './team-core.js'
import type {
  TeamHost,
  TeamSettingsCache,
} from './team-core.js'
import { TeamSnapshotService } from './team-snapshot-service.js'
import { TeamStore } from './team-store.js'
import { TeamWorktreeService } from './team-worktree-service.js'

export { TeamError } from './team-error.js'
export type {
  TeamDeliveryRequest,
  TeamDeliveryResult,
  TeamHost,
  TeamHostSessionState,
  TeamMemberBinding,
} from './team-core.js'

export interface TeamServiceOptions {
  store: TeamStore
  host: TeamHost
  /** Cross-host snapshot poll interval in milliseconds (default 2s). Only
   *  roots with an active `team-subscribe` (or a waiting `team_wait`) are
   *  polled. */
  pollMs?: number
  /** Stale reminder scan interval in milliseconds (default 60s). */
  staleScanMs?: number
  /** Stale threshold override for tests (default 15 minutes). */
  staleAfterMs?: number
}

export class TeamService {
  private readonly runtime: TeamRuntime
  private readonly snapshot: TeamSnapshotService
  private readonly delivery: TeamDeliveryService
  private readonly board: TeamBoardService
  private readonly membership: TeamMembershipService
  private readonly permission: TeamPermissionService
  private readonly worktree: TeamWorktreeService

  constructor(opts: TeamServiceOptions) {
    this.runtime = new TeamRuntime(opts.store, opts.host, (rootId, next) => {
      this.snapshot.applySettingsTracking(rootId, next)
    })
    this.snapshot = new TeamSnapshotService(this.runtime, {
      pollMs: opts.pollMs,
      staleScanMs: opts.staleScanMs,
      staleAfterMs: opts.staleAfterMs,
      deps: {
        deliverAndRecord: (rootId, input) => this.delivery.deliverAndRecord(rootId, input),
      },
    })
    this.delivery = new TeamDeliveryService(this.runtime, {
      broadcastSnapshot: (rootId) => this.snapshot.broadcastSnapshot(rootId),
      pushTeamEvents: (rootId, drafts) => this.snapshot.pushTeamEvents(rootId, drafts),
      findApprovedShutdown: (sessionId, state) => this.membership.findApprovedShutdown(sessionId, state),
      tryCompleteApprovedShutdown: (sessionId, approved) =>
        this.membership.tryCompleteApprovedShutdown(sessionId, approved),
      maybeAutoClaim: (rootId, preferredMemberId) => this.board.maybeAutoClaim(rootId, preferredMemberId),
      scanStale: (rootId) => this.snapshot.scanStale(rootId),
    })
    this.board = new TeamBoardService(this.runtime, {
      broadcastSnapshot: (rootId) => this.snapshot.broadcastSnapshot(rootId),
      deliverAndRecord: (rootId, input) => this.delivery.deliverAndRecord(rootId, input),
      hasPendingDeliveries: (targetId) => this.delivery.hasPendingDeliveries(targetId),
    })
    this.permission = new TeamPermissionService(this.runtime, {
      broadcastSnapshot: (rootId) => this.snapshot.broadcastSnapshot(rootId),
      buildSnapshot: (rootId) => this.snapshot.buildSnapshot(rootId),
      deliverAndRecord: (rootId, input) => this.delivery.deliverAndRecord(rootId, input),
      runExclusive: (rootId, fn) => this.runExclusive(rootId, fn),
    })
    this.membership = new TeamMembershipService(this.runtime, {
      broadcastSnapshot: (rootId) => this.snapshot.broadcastSnapshot(rootId),
      pushTeamEvents: (rootId, drafts) => this.snapshot.pushTeamEvents(rootId, drafts),
      deliverAndRecord: (rootId, input) => this.delivery.deliverAndRecord(rootId, input),
      maybeAutoClaim: (rootId) => this.board.maybeAutoClaim(rootId),
      runExclusive: (rootId, fn) => this.runExclusive(rootId, fn),
      runTeardown: (rootId, fn) => this.runTeardown(rootId, fn),
      dropPendingForRoot: (rootId, reason) => this.delivery.dropPendingForRoot(rootId, reason),
      snapshotDropRoot: (rootId) => this.snapshot.dropRoot(rootId),
      snapshotTransferRoot: (oldRootId, newRootId) => this.snapshot.transferRoot(oldRootId, newRootId),
      deliveryTransferRoot: (oldRootId, newRootId) => this.delivery.transferRoot(oldRootId, newRootId),
      prunePermissionRequests: (draft, matches) => this.permission.pruneRequests(draft, matches),
    })
    this.worktree = new TeamWorktreeService(this.runtime, {
      runExclusive: (rootId, fn) => this.runExclusive(rootId, fn),
    })
  }

  // ── shared settings / concurrency facade ─────────────────────────

  /** Cached team writeScopes mode for synchronous tool/policy rendering.
   *  Defaults to advisory before the store has been read. */
  writeScopesModeOf(rootId: string): TeamWriteScopesMode {
    return this.runtime.writeScopesModeOf(rootId)
  }

  /** Cached team settings for synchronous tool/policy rendering (defaults:
   *  advisory, auto-claim off, stale reminders off). */
  settingsOf(rootId: string): TeamSettingsCache {
    return this.runtime.settingsOf(rootId)
  }

  /** Load the persisted writeScopes mode into the synchronous cache. Called
   *  when a team session resumes so the first turn's policy is accurate even
   *  if the Team page was never opened on this host. Best-effort: a corrupt or
   *  busy store keeps the advisory default and logs. */
  async primeTeam(rootId: string): Promise<void> {
    return this.runtime.primeTeam(rootId)
  }

  /** Serialize member-roster and root-lifecycle operations (spawn,
   *  initial-task delivery, delete cascade) per root: uniqueness and the
   *  member cap are checked against the session store outside TeamStore. */
  runExclusive<T>(rootId: string, fn: () => Promise<T>): Promise<T> {
    return this.runtime.runExclusive(rootId, fn)
  }

  /** Run a root teardown section (disband member cascade / lead delete
   *  cascade) during which board progression is suspended: released tasks
   *  must not be auto-claimed for teammates that are themselves about to be
   *  deleted. Nesting is safe (the flag clears when the outermost section
   *  ends) and `removeTeam`/`dispose` also clear it. */
  async runTeardown<T>(rootId: string, fn: () => Promise<T>): Promise<T> {
    return this.runtime.runTeardown(rootId, fn)
  }

  // ── snapshots / subscriptions / wait / stale ──────────────────────

  /** Snapshot addressed by any session id in the team (lead or member). A
   *  plain session without a team binding yields an empty, disabled snapshot
   *  addressed by its own id. */
  async snapshotForSession(sessionId: string): Promise<TeamSnapshot> {
    return this.snapshot.snapshotForSession(sessionId)
  }

  async broadcastSnapshot(rootId: string): Promise<TeamSnapshot> {
    return this.snapshot.broadcastSnapshot(rootId)
  }

  /** Poll the subscribed / waiting roots once. Public for tests and host
   *  shutdown seams. */
  async pollOnce(): Promise<void> {
    return this.snapshot.pollOnce()
  }

  /** Lead-only: wait for the next team event (task change, message, shutdown
   *  response, member settle, approval, stale reminder, settings) or timeout. */
  async waitForTeam(callerId: string, input: TeamWaitInput, signal?: AbortSignal): Promise<TeamWaitResult> {
    return this.snapshot.waitForTeam(callerId, input, signal)
  }

  /** Scan one root (or every root with staleReminders on) for stale tasks. */
  async scanStale(rootId?: string): Promise<void> {
    return this.snapshot.scanStale(rootId)
  }

  /** Stop timers and end every live subscription/wait. Called from
   *  SessionManager.shutdown(). */
  dispose(): void {
    this.snapshot.dispose()
    this.delivery.dispose()
    this.runtime.teardownRoots.clear()
    this.runtime.settings.clear()
  }

  /** Subscribe a WS connection to one team's snapshot stream. */
  async subscribe(rootId: string): Promise<{
    iterable: AsyncIterable<TeamSnapshot>
    snapshot: TeamSnapshot
    unsubscribe: () => void
  }> {
    return this.snapshot.subscribe(rootId)
  }

  // ── membership / lifecycle ───────────────────────────────────────

  /** Ensure the team file exists (called when Team mode is enabled). */
  async ensureTeam(rootId: string): Promise<void> {
    return this.membership.ensureTeam(rootId)
  }

  /** Bump the store revision for a session-level Team mode change so snapshot
   *  `rev` stays monotonic across mode toggles as well as stored mutations. */
  async touchTeam(rootId: string): Promise<void> {
    return this.membership.touchTeam(rootId)
  }

  /** Drop the team store and end every live snapshot subscription. */
  async removeTeam(rootId: string): Promise<void> {
    return this.membership.removeTeam(rootId)
  }

  /** User/lead-only team settings write. */
  async updateSettings(callerId: string, patch: unknown): Promise<TeamSnapshot> {
    return this.membership.updateSettings(callerId, patch)
  }

  async listAgents(callerId: string): Promise<TeamAgent[]> {
    return this.membership.listAgents(callerId)
  }

  async spawnMember(callerId: string, input: TeamMemberSpawnInput): Promise<{ sessionId: string; name: string }> {
    return this.membership.spawnMember(callerId, input)
  }

  async renameMember(callerId: string, memberId: string, rawName: string): Promise<{ sessionId: string; name: string }> {
    return this.membership.renameMember(callerId, memberId, rawName)
  }

  async updateMember(callerId: string, input: TeamMemberUpdateInput): Promise<TeamAgent> {
    return this.membership.updateMember(callerId, input)
  }

  async removeMember(callerId: string, rawMember: string): Promise<{ sessionId: string; name: string }> {
    return this.membership.removeMember(callerId, rawMember)
  }

  async respondShutdown(callerId: string, input: TeamShutdownResponseInput): Promise<TeamShutdownRequest> {
    return this.membership.respondShutdown(callerId, input)
  }

  async disbandTeam(callerId: string, input: TeamDisbandInput): Promise<TeamDisbandResult> {
    return this.membership.disbandTeam(callerId, input)
  }

  async assertTeamReadable(rootId: string): Promise<void> {
    return this.membership.assertTeamReadable(rootId)
  }

  async transferTeamStore(oldRootId: string, newRootId: string): Promise<void> {
    return this.membership.transferTeamStore(oldRootId, newRootId)
  }

  async commitTeamTransfer(oldRootId: string, newRootId: string): Promise<void> {
    return this.membership.commitTeamTransfer(oldRootId, newRootId)
  }

  async transferTeamRoot(oldRootId: string, newRootId: string): Promise<void> {
    return this.membership.transferTeamRoot(oldRootId, newRootId)
  }

  async rehomeTeamMembers(oldRoot: string, newRoot: string): Promise<void> {
    return this.membership.rehomeTeamMembers(oldRoot, newRoot)
  }

  async getShutdownRequest(rootId: string, requestId: string): Promise<TeamShutdownRequest | null> {
    return this.membership.getShutdownRequest(rootId, requestId)
  }

  async handleMemberRemoved(rootId: string, name: string, memberId?: string): Promise<void> {
    return this.membership.handleMemberRemoved(rootId, name, memberId)
  }

  // ── worktrees ────────────────────────────────────────────────────

  async worktreeStatus(callerId: string, input?: { member?: string }): Promise<TeamWorktreeStatus> {
    return this.worktree.worktreeStatus(callerId, input)
  }

  async mergeWorktree(callerId: string, input: TeamWorktreeMergeInput): Promise<TeamWorktreeMergeResult> {
    return this.worktree.mergeWorktree(callerId, input)
  }

  async discardWorktree(callerId: string, input: TeamWorktreeDiscardInput): Promise<TeamWorktreeDiscardResult> {
    return this.worktree.discardWorktree(callerId, input)
  }

  // ── delivery / idle hooks ────────────────────────────────────────

  async sendMessage(callerId: string, input: { to: string; text: string; steer?: boolean }): Promise<TeamMessage> {
    return this.delivery.sendMessage(callerId, input)
  }

  async onTurnSettled(
    sessionId: string,
    settled?: { summary?: string },
    opts?: { skipDelivery?: boolean },
  ): Promise<void> {
    return this.delivery.onTurnSettled(sessionId, settled, opts)
  }

  async onSessionIdle(sessionId: string): Promise<void> {
    return this.delivery.onSessionIdle(sessionId)
  }

  async discardPendingForSession(sessionId: string, reason: string): Promise<void> {
    return this.delivery.discardPendingForSession(sessionId, reason)
  }

  async onMemberWaitingApproval(sessionId: string, requestLabel: string): Promise<void> {
    return this.delivery.onMemberWaitingApproval(sessionId, requestLabel)
  }

  // ── permission collaboration ─────────────────────────────────────

  /** Guard called by native Write/Edit/NotebookEdit after target validation. */
  async checkWriteScope(callerId: string, targetPath: string): Promise<string | null> {
    return this.permission.checkWriteScope(callerId, targetPath)
  }

  async requestPermission(callerId: string, input: TeamPermissionRequestInput): Promise<TeamPermissionRequest> {
    return this.permission.requestPermission(callerId, input)
  }

  async setMemberPermissionMode(callerId: string, memberId: string, mode: unknown): Promise<TeamSnapshot> {
    return this.permission.setMemberPermissionMode(callerId, memberId, mode)
  }

  async setMemberConfig(callerId: string, memberId: string, patch: TeamMemberConfigPatch): Promise<void> {
    return this.permission.setMemberConfig(callerId, memberId, patch)
  }

  async approvePermissionRequest(callerId: string, requestId: string): Promise<{ request: TeamPermissionRequest }> {
    return this.permission.approvePermissionRequest(callerId, requestId)
  }

  async rejectPermissionRequest(
    callerId: string,
    requestId: string,
    input: TeamPermissionDecisionInput = {},
  ): Promise<{ request: TeamPermissionRequest }> {
    return this.permission.rejectPermissionRequest(callerId, requestId, input)
  }

  // ── task board / auto-claim ──────────────────────────────────────

  async autoClaimBoard(callerId: string): Promise<TeamTask | null> {
    return this.board.autoClaimBoard(callerId)
  }

  async maybeAutoClaim(rootId: string, preferredMemberId?: string): Promise<TeamTask | null> {
    return this.board.maybeAutoClaim(rootId, preferredMemberId)
  }

  async createTask(
    callerId: string,
    input: TeamTaskCreateInput,
    opts?: { deferAutoClaim?: boolean },
  ): Promise<TeamTask> {
    return this.board.createTask(callerId, input, opts)
  }

  async listTasks(callerId: string, filter?: { status?: TeamTaskStatus; owner?: string }): Promise<TeamTask[]> {
    return this.board.listTasks(callerId, filter)
  }

  async getTask(callerId: string, taskId: string): Promise<TeamTask> {
    return this.board.getTask(callerId, taskId)
  }

  async reportTask(callerId: string, input: TeamReportInput): Promise<TeamTask> {
    return this.board.reportTask(callerId, input)
  }

  async discardTask(callerId: string, rawTaskId: string): Promise<void> {
    return this.board.discardTask(callerId, rawTaskId)
  }

  async updateTask(callerId: string, input: TeamTaskUpdateInput): Promise<TeamTask> {
    return this.board.updateTask(callerId, input)
  }
}
