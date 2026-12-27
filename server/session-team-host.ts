// SessionTeamHostAdapter — host-side Agent Team bridge for SessionManager.
//
// Owns TeamService construction and implements the narrow TeamHost port:
// session state/membership projection, entity lifecycle operations, teammate
// spawn/config/permission application, worktree delivery ops and team
// migration. SessionManager supplies explicit host callbacks; this module
// never imports SessionManager or the pump loop.

import { stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'
import type { UserTurnOrigin } from '../shared/automation.js'
import type { ReasoningEffortId } from '../shared/model-capability.js'
import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import type { Options, SDKMessage } from '../shared/sdk-shapes/index.js'
import type { WorktreeInfo } from '../shared/session-info.js'
import type { SessionSkillOverride } from '../shared/skills.js'
import { TEAM_LEAD_NAME } from '../shared/team.js'
import type { TeamAgent, TeamIsolationMode, TeamMemberComposition, TeamMemberConfigChange, TeamMemberConfigPatch, TeamMemberPermissionMode, TeamMemberSpawnInput, TeamMemberUpdateInput, TeamMessage, TeamPermissionDecisionInput, TeamPermissionRequest, TeamShutdownRequest, TeamSnapshot, TeamSpawnContext, TeamTask, TeamTaskCreateInput, TeamTaskStatus, TeamTaskUpdateInput, TeamWorktreeDiscardResult, TeamWorktreeMergeResult, TeamWorktreeStatus } from '../shared/team.js'
import type { SessionToolProfile } from '../shared/tool-profile.js'
import type { TranscriptDetailMode } from '../shared/transcript-detail.js'
import type { SkillMentionBatch } from './agent-message.js'
import { effectiveProfileFor } from './config.js'
import { HttpError } from './errors.js'
import { createLogger } from './log.js'
import { SessionStore } from './persistence.js'
import type { PromptUuidEntry } from './prompt-uuid-store.js'
import { TeamToolError } from './providers/team-port.js'
import type { TeamToolContext, TeamToolPort } from './providers/team-port.js'
import { teamInfoOf } from './session-info-projection.js'
import { coercePluginSettings } from './session-meta.js'
import type { SessionMeta, SessionMetaPatch } from './session-meta.js'
import { SessionSpawnOptions } from './session-spawn-options.js'
import type { GlobalSessionEvent, Session, SessionInfo, SessionPhase } from './session-types.js'
import { provisionWorktree, removeWorktreeForSession, resolveWorktreeBase } from './session-worktree.js'
import { resolveTeamMemberConfigPatch, resolveTeamMemberSpawnConfig } from './team-member-config.js'
import { TeamError, TeamService } from './team-service.js'
import type { TeamDeliveryRequest, TeamDeliveryResult, TeamHost, TeamHostSessionState, TeamMemberBinding } from './team-service.js'
import { TeamStore } from './team-store.js'
import { discardMemberWorktree, inspectTeamWorktrees, mergeMemberWorktree } from './team-worktree.js'
import type { TurnAnchorEntry } from './turn-anchor-store.js'
import { REBUILD_REQUIRED } from './ws-protocol.js'

export interface SessionTeamHostDeps {
  getStore: () => SessionStore | undefined
  getLiveSession: (id: string) => Session | undefined
  hasLiveSession: (id: string) => boolean
  liveSessions: () => Iterable<Session>
  getSessionInfo: (id: string) => SessionInfo
  phaseOf: (session: Session) => SessionPhase
  sessionHeldElsewhere: (id: string, providerName?: string) => boolean
  pendingPermissionCount: (session: Session) => number
  patchMeta: (session: Session, patch: SessionMetaPatch) => void
  persist: (session: Session) => void
  info: (session: Session) => SessionInfo
  infoFromMeta: (meta: SessionMeta) => SessionInfo
  broadcastGlobal: (ev: GlobalSessionEvent) => void
  broadcastGitStatusChanged: (id: string) => void
  runOpLock: <T>(key: string, fn: () => Promise<T> | T) => Promise<T>
  agentStore?: AgentStoreReadSurface
  spawnOptions: SessionSpawnOptions
  spawnSession: (input: TeamSpawnSessionInput) => SessionInfo
  assertTranscriptMutable: (id: string) => void
  assertRebuildAdmissionDurable: (id: string) => Promise<void>
  ensureAnchorsLoaded: (id: string) => Promise<TurnAnchorEntry[]>
  composeCutSeed: (id: string, anchor: string, opts: { live: boolean }) => Promise<SDKMessage[]>
  preseedForkTranscript: (
    id: string,
    rootId: string,
    opts: { seed: SDKMessage[] },
  ) => Promise<{ historySeed: SDKMessage[]; promptUuids: PromptUuidEntry[] }>
  markForkSpawnStarted: (id: string) => Promise<void>
  removeForkSeed: (id: string) => Promise<void>
  removePromptUuids: (id: string) => Promise<void>
  effectiveStartAsAgent: (
    meta: { agent?: string } | undefined,
    what: string,
    id: string,
  ) => string | undefined
  setFastMode: (id: string, enabled: boolean) => Promise<unknown>
  interrupt: (id: string, opts?: { skipTeamIdleFlush?: boolean }) => Promise<unknown>
  sleep: (id: string) => Promise<unknown>
  resume: (id: string, opts?: { allowAdopt?: boolean }) => Promise<unknown>
  setPermissionMode: (id: string, mode: SdkAgentPermissionMode) => Promise<unknown>
  setAdditionalDirectories: (id: string, value: unknown) => Promise<unknown>
  setAgent: (id: string, name: string | null) => Promise<unknown>
  setModel: (id: string, model?: string, effort?: ReasoningEffortId | null) => Promise<unknown>
  setEffortLevel: (id: string, level: ReasoningEffortId | null) => Promise<unknown>
  send: (
    id: string,
    text: string,
    clientOperationId?: string,
    skillMentions?: SkillMentionBatch,
    origin?: UserTurnOrigin,
  ) => Promise<{ uuid?: string }>
  steerQueuedMessage: (id: string, uuid: string) => Promise<boolean>
  unload: (
    id: string,
    opts?: { terminated?: boolean; reason?: string; removeFromStore?: boolean; awaitDestroy?: boolean },
  ) => Promise<void>
  removeSnapshotStore: (id: string) => void
  hasDeferredPublication: (id: string) => boolean
  discardUnpublishedSession: (id: string) => Promise<void>
  deleteReplacementLocked: (id: string) => Promise<void>
  deleteSession: (id: string) => Promise<void>
}

export interface TeamSpawnSessionInput {
  id: string
  opts: Options & { provider?: string }
  historySeed?: SDKMessage[]
  skillOverride?: SessionSkillOverride
  prefs: {
    showPinnedUserMessage?: boolean
    autoRecap?: boolean
    transcriptDetail?: TranscriptDetailMode
    appToolsGit?: boolean
    firstPartyTools?: Record<string, boolean | null>
    pinned?: boolean
  }
  promptUuids?: PromptUuidEntry[]
  toolProfile?: SessionToolProfile
}

export interface SessionTeamHostOptions {
  stateDir: string
  deps: SessionTeamHostDeps
}

const log = createLogger('session')

export class SessionTeamHostAdapter implements TeamHost {
  readonly service: TeamService
  readonly toolPort: TeamToolPort
  private readonly deps: SessionTeamHostDeps
  private readonly stateDir: string
  private readonly stopSuppressed = new Set<string>()

  constructor(opts: SessionTeamHostOptions) {
    this.deps = opts.deps
    this.stateDir = opts.stateDir
    const teamStore = new TeamStore({ stateDir: opts.stateDir })
    this.service = new TeamService({ store: teamStore, host: this })
    const teamToolCall = <T>(fn: () => Promise<T>): Promise<T> =>
      fn().catch((err) => {
        if (err instanceof TeamError) throw new TeamToolError(err.code, err.message)
        throw err
      })
    this.toolPort = {
      context: (sessionId) => this.teamToolContext(sessionId),
      spawnMember: (sessionId, input) => teamToolCall(() => this.service.spawnMember(sessionId, input)),
      updateMember: (sessionId, input) => teamToolCall(() => this.service.updateMember(sessionId, input)),
      removeMember: (sessionId, member) => teamToolCall(() => this.service.removeMember(sessionId, member)),
      listAgents: (sessionId) => teamToolCall(() => this.service.listAgents(sessionId)),
      sendMessage: (sessionId, input) => teamToolCall(() => this.service.sendMessage(sessionId, input)),
      createTask: (sessionId, input, opts) =>
        teamToolCall(() => this.service.createTask(sessionId, input, opts)),
      autoClaim: (sessionId) => teamToolCall(() => this.service.autoClaimBoard(sessionId)),
      listTasks: (sessionId, filter) => teamToolCall(() => this.service.listTasks(sessionId, filter)),
      getTask: (sessionId, taskId) => teamToolCall(() => this.service.getTask(sessionId, taskId)),
      updateTask: (sessionId, input) => teamToolCall(() => this.service.updateTask(sessionId, input)),
      reportTask: (sessionId, input) => teamToolCall(() => this.service.reportTask(sessionId, input)),
      discardTask: (sessionId, taskId) => teamToolCall(() => this.service.discardTask(sessionId, taskId)),
      worktreeStatus: (sessionId, input) =>
        teamToolCall(() => this.service.worktreeStatus(sessionId, input)),
      mergeWorktree: (sessionId, input) =>
        teamToolCall(() => this.service.mergeWorktree(sessionId, input)),
      discardWorktree: (sessionId, input) =>
        teamToolCall(() => this.service.discardWorktree(sessionId, input)),
      respondShutdown: (sessionId, input) =>
        teamToolCall(() => this.service.respondShutdown(sessionId, input)),
      disbandTeam: (sessionId, input) =>
        teamToolCall(() => this.deps.runOpLock(sessionId, () => this.service.disbandTeam(sessionId, input))),
      waitForTeam: (sessionId, input, signal) =>
        teamToolCall(() => this.service.waitForTeam(sessionId, input, signal)),
      requestPermission: (sessionId, input) =>
        teamToolCall(() => this.service.requestPermission(sessionId, input)),
      checkWriteScope: (sessionId, targetPath) =>
        teamToolCall(() => this.service.checkWriteScope(sessionId, targetPath)),
    }
  }

  // ── TeamHost port ────────────────────────────────────────────────

  sessionState(id: string): TeamHostSessionState | undefined {
    return this.teamSessionState(id)
  }

  listMembers(rootId: string): TeamMemberBinding[] {
    return this.listTeamMembers(rootId)
  }

  isTeamEnabled(rootId: string): boolean {
    return this.teamModeEnabled(rootId)
  }

  async createMember(
    input: {
      rootId: string
      name: string
      isolation?: TeamIsolationMode
      context?: TeamSpawnContext
    } & TeamMemberComposition,
  ): Promise<{ sessionId: string }> {
    const { rootId, name, isolation, context, ...composition } = input
    return this.spawnTeamMemberSession(rootId, name, isolation, composition, context)
  }

  async deleteMember(sessionId: string): Promise<void> {
    return this.deps.deleteSession(sessionId)
  }

  async renameMember(input: { sessionId: string; name: string }): Promise<void> {
    return this.renameTeamMemberSession(input.sessionId, input.name)
  }

  async interruptMember(sessionId: string): Promise<void> {
    return this.interruptTeamMemberSession(sessionId)
  }

  async sleepMember(sessionId: string): Promise<void> {
    return this.sleepTeamMemberSession(sessionId)
  }

  async resumeMember(sessionId: string): Promise<void> {
    return this.resumeTeamMemberSession(sessionId)
  }

  async deliverMessage(input: TeamDeliveryRequest): Promise<TeamDeliveryResult> {
    return this.deliverTeamMessage(input)
  }

  async worktreeStatus(
    rootId: string,
    member?: { id: string; name: string },
  ): Promise<TeamWorktreeStatus> {
    return this.teamWorktreeStatusForHost(rootId, member)
  }

  async mergeMemberWorktree(input: {
    rootId: string
    memberId: string
    memberName: string
    commitUncommitted?: boolean
    message?: string
  }): Promise<TeamWorktreeMergeResult> {
    return this.mergeTeamMemberWorktreeHost(input)
  }

  async discardMemberWorktree(input: {
    rootId: string
    memberId: string
    memberName: string
    confirm: boolean
  }): Promise<TeamWorktreeDiscardResult> {
    return this.discardTeamMemberWorktreeHost(input)
  }

  async setMemberPermissionMode(memberId: string, mode: TeamMemberPermissionMode): Promise<void> {
    return this.setTeamMemberPermissionModeHost(memberId, mode)
  }

  async addMemberAllowedPath(memberId: string, path: string): Promise<void> {
    return this.addTeamMemberAllowedPathHost(memberId, path)
  }

  async updateMemberConfig(
    memberId: string,
    patch: TeamMemberConfigPatch,
  ): Promise<TeamMemberConfigChange> {
    return this.updateTeamMemberConfigHost(memberId, patch)
  }

  // ── SessionManager wiring helpers ───────────────────────────────

  isTeamStopSuppressed(id: string): boolean {
    return this.stopSuppressed.has(id)
  }

  clearTeamStopSuppression(id: string): void {
    this.stopSuppressed.delete(id)
  }

  handleTurnSettled(id: string, summary: string | undefined, stopSuppressed: boolean): void {
    void this.service.onTurnSettled(
      id,
      { summary },
      stopSuppressed ? { skipDelivery: true } : undefined,
    ).catch((err) => {
      log.warn(`[session ${id}] team turn-settled notice failed: ${(err as Error).message ?? err}`)
    })
  }

  handleNonSettleIdle(id: string, stopSuppressed: boolean): void {
    if (stopSuppressed) {
      const after = this.teamSessionState(id)
      if (!after || after.terminated || after.turnInFlight !== true) {
        this.stopSuppressed.delete(id)
      }
      return
    }
    this.notifyTeamSessionIdle(id)
  }

  async discardPendingForSession(sessionId: string, reason: string): Promise<void> {
    return this.service.discardPendingForSession(sessionId, reason)
  }

  dispose(): void {
    this.service.dispose()
  }

  // ── moved team host implementation ──────────────────────────────

  /** `/clear` — non-destructive context reset.
   *
   *  The headless `claude` binary refuses the `/clear` slash command (it's a
   *  REPL-only feature in non-interactive mode), so we drive the reset
   *  ourselves. Rather than destroy the pre-clear conversation P1, we spawn a
   *  **brand-new fresh conversation Y under a new id** in this tab and detach
   *  X. By default, X's on-disk transcript is left intact so resume(X) can
   *  re-adopt the pre-clear conversation. With `deleteTranscript`, the same
   *  locked permanent-delete path as explicit session deletion removes X's
   *  transcript and app sidecars while retaining the worktree inherited by Y.
   *
   *  X is REMOVED from the store + broadcasts `removed` so it leaves the
   *  sidebar — /clear should not leave a dormant clone cluttering the list.
   *  Mental model: "spawn fresh Y + unload X (removed, transcript kept by
   *  default)". This mirrors how the `claude` CLI treats /clear and aligns
   *  with fork()/create().
   *
   *  No `session-cleared` frame is emitted for this — Y is a fresh session
   *  with no pre-clear content to hide, so the client simply swaps the panel
   *  from X to Y. Native in-place compact no longer emits it either (compact
   *  is an append that retains the transcript), so the channel has no live
   *  producer; the frame + client handler stay for legacy reset semantics.
   *  (Spec §8.3: app /clear X→Y writes no reset journal on X; the journal
   *  covers same-id in-band resets only.)
   *
   *  Idempotent: a second clear() while one is already in flight returns the
   *  current SessionInfo without re-driving the lifecycle. */
  /** `/clear` rules for team sessions: a teammate session cannot be cleared
   *  (the lead session is cleared instead, or the member removed); a lead root
   *  IS clearable — doClear migrates the team (store, members, binding) to the
   *  replacement session id. */
  assertTeamSessionClearable(id: string): void {
    const teamRoot = this.deps.getLiveSession(id)?.meta.teamRootId ?? this.deps.getStore()?.get(id)?.teamRootId
    if (!teamRoot) return
    if (teamRoot !== id) {
      throw new HttpError(400, 'team_session_not_clearable', {
        error: 'team member sessions cannot be cleared; clear the lead session or remove the member',
        code: 'team_session_not_clearable',
      })
    }
  }

  // ── Agent Team ────────────────────────────────────────────────────

  private teamModeEnabled(rootId: string): boolean {
    const live = this.deps.getLiveSession(rootId)
    if (live) return live.meta.teamMode === true
    return this.deps.getStore()?.get(rootId)?.teamMode === true
  }

  private teamToolContext(sessionId: string): TeamToolContext | null {
    const state = this.teamSessionState(sessionId)
    const team = state ? teamInfoOf(state, (rootId) => this.teamModeEnabled(rootId)) : undefined
    if (!team) return null
    const settings = this.service.settingsOf(team.rootId)
    return {
      rootId: team.rootId,
      selfId: sessionId,
      name: team.name,
      role: team.role,
      enabled: team.enabled,
      writeScopesMode: settings.writeScopesMode,
      autoClaim: settings.autoClaim,
      staleReminders: settings.staleReminders,
      ...(state?.worktreePath
        ? { worktree: { branch: state.worktreeBranch ?? null, path: state.worktreePath } }
        : {}),
    }
  }

  /** Permission-mode pin carried by a session's active agent preset (Phase
   *  C-2): a preset pin wins at runtime, so permission-mode changes are
   *  refused until the agent is changed/cleared. */
  private teamAgentPermissionPin(agent: string | undefined): SdkAgentPermissionMode | undefined {
    if (!agent) return undefined
    const def = this.deps.agentStore?.get(agent)
    // Mirror effectiveStartAsAgent: a missing/disabled agent does not start
    // as that agent, so its stale pin must not apply either.
    if (def?.enabled !== true) return undefined
    return typeof def.permissionMode === 'string' ? def.permissionMode : undefined
  }

  private teamSessionState(id: string): TeamHostSessionState | undefined {
    const live = this.deps.getLiveSession(id)
    if (live) {
      const wt = live.meta.worktree
      const active = live.meta.activeWorktree
      const worktreeBranch = wt?.branch ?? active?.branch ?? undefined
      const worktreePath = wt ? (wt.path ?? live.meta.cwd) : active?.path
      const addDirs = live.meta.additionalDirectories
      const agentPin = this.teamAgentPermissionPin(live.meta.agent)
      return {
        id,
        teamRootId: live.meta.teamRootId,
        teamName: live.meta.teamName,
        teamParentId: live.meta.teamParentId,
        teamMode: live.meta.teamMode,
        running: live.runtime.turn.running,
        slept: live.meta.slept,
        terminated: live.meta.terminated,
        phase: this.deps.phaseOf(live),
        // Narrow busy signal for team-delivery buffering: an assistant turn
        // or queued user input occupies the session. Unlike `phase`, pending
        // permissions, background subagents and terminals do not count.
        turnInFlight:
          live.runtime.turn.pendingTurns > 0 ||
          live.runtime.turn.turnActive === true ||
          live.services.handle.queueDepth > 0,
        pendingPermissionCount: this.deps.pendingPermissionCount(live),
        lastTurnSummary: live.runtime.turn.lastTurnSummary,
        ...(live.meta.model !== undefined ? { model: live.meta.model } : {}),
        ...(live.meta.effortLevel !== undefined ? { effortLevel: live.meta.effortLevel } : {}),
        ...(live.meta.permissionMode !== undefined ? { permissionMode: live.meta.permissionMode } : {}),
        ...(live.meta.agent !== undefined ? { agent: live.meta.agent } : {}),
        ...(live.meta.cwd !== undefined ? { baseCwd: live.meta.cwd } : {}),
        ...(addDirs && addDirs.length > 0 ? { additionalDirectories: addDirs } : {}),
        ...(agentPin !== undefined ? { agentPermissionPin: agentPin } : {}),
        ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
        ...(worktreePath !== undefined ? { worktreePath } : {}),
      }
    }
    const meta = this.deps.getStore()?.get(id)
    if (!meta) return undefined
    const wt = meta.worktree
    const active = meta.activeWorktree
    const worktreeBranch = wt?.branch ?? active?.branch ?? undefined
    const worktreePath = wt ? (wt.path ?? meta.cwd) : active?.path
    const addDirs = meta.additionalDirectories
    const agentPin = this.teamAgentPermissionPin(meta.agent)
    return {
      id,
      teamRootId: meta.teamRootId,
      teamName: meta.teamName,
      teamParentId: meta.teamParentId,
      teamMode: meta.teamMode,
      running: false,
      slept: meta.slept,
      terminated: meta.terminated,
      phase: meta.terminated ? 'terminated' : 'dormant',
      pendingPermissionCount: 0,
      hostedElsewhere: this.deps.sessionHeldElsewhere(id, meta.provider),
      ...(meta.model !== undefined ? { model: meta.model } : {}),
      ...(meta.effortLevel !== undefined ? { effortLevel: meta.effortLevel } : {}),
      ...(meta.permissionMode !== undefined ? { permissionMode: meta.permissionMode } : {}),
      ...(meta.agent !== undefined ? { agent: meta.agent } : {}),
      ...(meta.cwd !== undefined ? { baseCwd: meta.cwd } : {}),
      ...(addDirs && addDirs.length > 0 ? { additionalDirectories: addDirs } : {}),
      ...(agentPin !== undefined ? { agentPermissionPin: agentPin } : {}),
      ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
      ...(worktreePath !== undefined ? { worktreePath } : {}),
    }
  }

  /** Fire-and-forget TeamService idle-boundary hook: flushes queued team
   *  deliveries for a session that became idle without a settled turn (e.g.
   *  interrupt cleanup or an empty background bookend). */
  notifyTeamSessionIdle(id: string): void {
    void this.service.onSessionIdle(id).catch((err) => {
      log.warn(`[session ${id}] team idle delivery flush failed: ${(err as Error).message ?? err}`)
    })
  }

  /** Consume a pending lead-stop suppression token for `id`. Returns true when
   *  the boundary that is ending the member's turn belongs to a lead-initiated
   *  stop and must not flush the member's queued team inbox. */
  consumeTeamStopSuppression(id: string): boolean {
    if (!this.stopSuppressed.has(id)) return false
    this.stopSuppressed.delete(id)
    return true
  }

  /** Team members are derived from SessionMeta (plus live sessions that have
   *  not yet been persisted). Lead's own id is excluded. */
  private listTeamMembers(rootId: string): TeamMemberBinding[] {
    const byId = new Map<string, TeamMemberBinding>()
    for (const meta of this.deps.getStore()?.list() ?? []) {
      if (meta.id === rootId || meta.teamRootId !== rootId || !meta.teamName) continue
      byId.set(meta.id, { id: meta.id, name: meta.teamName, parentId: meta.teamParentId ?? rootId })
    }
    for (const live of this.deps.liveSessions()) {
      if (live.meta.id === rootId || live.meta.teamRootId !== rootId || !live.meta.teamName) continue
      if (!byId.has(live.meta.id)) {
        byId.set(live.meta.id, { id: live.meta.id, name: live.meta.teamName, parentId: live.meta.teamParentId ?? rootId })
      }
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Apply a teammate rename to the session binding/metadata (persisted and
   *  broadcast). The session title follows the new name while it was empty or
   *  still the old teammate name. */
  private async renameTeamMemberSession(sessionId: string, name: string): Promise<void> {
    return this.deps.runOpLock(sessionId, () => {
      const live = this.deps.getLiveSession(sessionId)
      if (live) {
        const oldName = live.meta.teamName
        this.deps.patchMeta(live, {
          teamName: name,
          ...(!live.meta.title || live.meta.title === oldName ? { title: name } : {}),
        })
        this.deps.persist(live)
        return
      }
      if (!this.deps.getStore()) throw new HttpError(404, `session ${sessionId} not found`)
      const meta = this.deps.getStore()!.get(sessionId)
      if (!meta) throw new HttpError(404, `session ${sessionId} not found`)
      const oldName = meta.teamName
      const nextMeta = this.deps.getStore()!.patch(sessionId, {
        teamName: name,
        ...(meta.title === undefined || meta.title === '' || meta.title === oldName ? { title: name } : {}),
      })
      if (!nextMeta) throw new HttpError(404, `session ${sessionId} not found`)
      this.deps.broadcastGlobal({ kind: 'update', session: this.deps.infoFromMeta(nextMeta) })
    })
  }

  /** Lead-initiated stop (`team_member_update` action "stop"): interrupt the
   *  member's current turn WITHOUT letting the idle-boundary team-delivery
   *  flush start a new turn. The suppression token is consumed by the pump's
   *  settle hook (result path) or by interrupt's dead-working heal branch; if
   *  neither ran and the member is already idle afterwards, it is dropped so
   *  it cannot swallow a later genuine settle. An idle or dormant member is a
   *  no-op. */
  private async interruptTeamMemberSession(sessionId: string): Promise<void> {
    const state = this.teamSessionState(sessionId)
    if (!state) throw new TeamError('TEAM_SESSION_NOT_FOUND', `session ${sessionId} not found`, 404)
    if (state.terminated) throw new TeamError('TEAM_TARGET_UNAVAILABLE', 'teammate session is terminated', 409)
    const live = state.running && state.slept !== true && this.deps.hasLiveSession(sessionId)
    if (!live) return
    // Stop only aborts an assistant turn or queued input; a member that is
    // "working" only because of a background subagent or embedded terminal has
    // no turn to abort (and must not arm a suppression
    // token that could later swallow a genuine settle).
    if (state.turnInFlight !== true) return
    this.stopSuppressed.add(sessionId)
    try {
      await this.deps.interrupt(sessionId, { skipTeamIdleFlush: true })
    } catch (err) {
      this.stopSuppressed.delete(sessionId)
      throw err
    }
    const after = this.teamSessionState(sessionId)
    if (!after || after.terminated || after.turnInFlight !== true) {
      // No boundary is left to suppress (the heal branch already consumed the
      // token, or no turn remained in flight).
      this.stopSuppressed.delete(sessionId)
    }
  }

  /** Lead-initiated sleep (`team_member_update` action "sleep"): unload an idle
   *  live member to dormant. A working member maps to TEAM_MEMBER_NOT_IDLE; an
   *  already-dormant member is a no-op. Unload discards the member's pending
   *  team deliveries with "target session is asleep" (existing wiring). */
  private async sleepTeamMemberSession(sessionId: string): Promise<void> {
    const state = this.teamSessionState(sessionId)
    if (!state) throw new TeamError('TEAM_SESSION_NOT_FOUND', `session ${sessionId} not found`, 404)
    if (state.terminated) throw new TeamError('TEAM_TARGET_UNAVAILABLE', 'teammate session is terminated', 409)
    if (!state.running || state.slept === true || !this.deps.hasLiveSession(sessionId)) return
    try {
      await this.deps.sleep(sessionId)
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status === 409) {
          throw new TeamError(
            'TEAM_MEMBER_NOT_IDLE',
            `teammate "${state.teamName ?? sessionId}" is not idle — wait for its work to finish, or stop an in-flight turn first`,
            409,
          )
        }
        if (err.status === 404) return // raced with an unload: already dormant
        throw new TeamError('TEAM_TARGET_UNAVAILABLE', `teammate sleep failed: ${err.message}`, 409)
      }
      throw err
    }
  }

  /** Lead-initiated wake (`team_member_update` action "wake"): resume a
   *  dormant/slept member without starting a turn. A live member is a no-op. */
  private async resumeTeamMemberSession(sessionId: string): Promise<void> {
    const state = this.teamSessionState(sessionId)
    if (!state) throw new TeamError('TEAM_SESSION_NOT_FOUND', `session ${sessionId} not found`, 404)
    if (state.terminated) throw new TeamError('TEAM_TARGET_UNAVAILABLE', 'teammate session is terminated', 409)
    if (state.hostedElsewhere) {
      throw new TeamError(
        'TEAM_TARGET_UNAVAILABLE',
        'teammate session is live in another host instance (web or desktop); cross-host team control is not supported',
        409,
      )
    }
    if (state.running && state.slept !== true && this.deps.hasLiveSession(sessionId)) return
    try {
      await this.deps.resume(sessionId)
    } catch (err) {
      if (err instanceof HttpError) {
        throw new TeamError('TEAM_TARGET_UNAVAILABLE', `teammate wake failed: ${err.message}`, 409)
      }
      throw err
    }
  }

  /** Apply a user-approved permission-mode change to a teammate (Phase C-2):
   *  live sessions go through setPermissionMode (provider switch + persist +
   *  broadcast); dormant sessions patch stored meta and broadcast the update. */
  private async setTeamMemberPermissionModeHost(memberId: string, mode: TeamMemberPermissionMode): Promise<void> {
    await this.deps.runOpLock(memberId, async () => {
      const live = this.deps.getLiveSession(memberId)
      if (live && !live.meta.terminated) {
        await this.deps.setPermissionMode(memberId, mode)
        return
      }
      if (!this.deps.getStore()) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
      const meta = this.deps.getStore()!.get(memberId)
      if (!meta) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
      const next = this.deps.getStore()!.patch(memberId, { permissionMode: mode, lastActivityAt: Date.now() })
      if (!next) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
      this.deps.broadcastGlobal({ kind: 'update', session: this.deps.infoFromMeta(next) })
    })
  }

  /** Apply a user-approved extra allowed directory to a teammate (Phase C-2):
   *  refuse a missing/non-directory path, then delegate to
   *  setAdditionalDirectories (live idle or dormant; mid-turn/busy 409). */
  private async addTeamMemberAllowedPathHost(memberId: string, path: string): Promise<void> {
    await this.deps.runOpLock(memberId, async () => {
      const live = this.deps.getLiveSession(memberId)
      const meta = live ? live.meta : this.deps.getStore()?.get(memberId)
      if (!meta) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
      const current = meta.additionalDirectories ?? []
      if (current.includes(path)) return
      let info: Awaited<ReturnType<typeof stat>>
      try {
        info = await stat(path)
      } catch {
        throw new TeamError('TEAM_PERMISSION_APPLY_FAILED', `allowed path "${path}" does not exist`, 409)
      }
      if (!info.isDirectory()) {
        throw new TeamError('TEAM_PERMISSION_APPLY_FAILED', `allowed path "${path}" is not a directory`, 409)
      }
      try {
        await this.deps.setAdditionalDirectories(memberId, [...current, path])
      } catch (err) {
        throw new TeamError(
          'TEAM_PERMISSION_APPLY_FAILED',
          `failed to add allowed path: ${err instanceof Error ? err.message : String(err)}`,
          409,
        )
      }
    })
  }

  /** Resolve + apply a user's post-spawn member configuration patch (Phase
   *  C-4): pure validation via resolveTeamMemberConfigPatch, then live apply
   *  through the existing setters (agent → model+effort → effort) with
   *  best-effort rollback on failure, or a dormant meta patch. */
  private async updateTeamMemberConfigHost(
    memberId: string,
    patch: TeamMemberConfigPatch,
  ): Promise<TeamMemberConfigChange> {
    return this.deps.runOpLock(memberId, async () => {
      const live = this.deps.getLiveSession(memberId)
      const meta = live ? live.meta : this.deps.getStore()?.get(memberId)
      if (!meta) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
      const rootId = meta.teamRootId
      const rootMeta = rootId !== undefined
        ? (this.deps.getLiveSession(rootId)?.meta ?? this.deps.getStore()?.get(rootId))
        : undefined
      const resolved = resolveTeamMemberConfigPatch(patch, {
        profile: effectiveProfileFor(meta.profileId ?? rootMeta?.profileId),
        agentStore: this.deps.agentStore,
        current: {
          ...(meta.model !== undefined ? { model: meta.model } : {}),
          ...(meta.effortLevel !== undefined ? { effortLevel: meta.effortLevel } : {}),
          ...(meta.agent !== undefined ? { agent: meta.agent } : {}),
        },
        lead: { ...(rootMeta?.model !== undefined ? { model: rootMeta.model } : {}) },
      })
      const changed = resolved.changed
      if (Object.keys(changed).length === 0) return {}
      const prev = { model: meta.model, effortLevel: meta.effortLevel, agent: meta.agent }

      if (live && !meta.terminated) {
        const has = (key: keyof TeamMemberConfigChange): boolean =>
          Object.prototype.hasOwnProperty.call(changed, key)
        // Attempted-step tracking: a setter can throw AFTER partially
        // applying (setModel switches the model, then the effort apply or
        // persist throws), so each attempted step must be rolled back even
        // when its await rejected.
        const applied: Array<'agent' | 'model' | 'effort'> = []
        try {
          if (has('agent')) {
            applied.push('agent')
            await this.deps.setAgent(memberId, resolved.agent ?? null)
          }
          if (has('model')) {
            applied.push('model')
            await this.deps.setModel(memberId, resolved.model, resolved.effortLevel ?? null)
          } else if (has('effort')) {
            applied.push('effort')
            await this.deps.setEffortLevel(memberId, resolved.effortLevel ?? null)
          }
        } catch (err) {
          for (const step of [...applied].reverse()) {
            try {
              if (step === 'agent') await this.deps.setAgent(memberId, prev.agent ?? null)
              else if (step === 'model') await this.deps.setModel(memberId, prev.model, prev.effortLevel ?? null)
              else await this.deps.setEffortLevel(memberId, prev.effortLevel ?? null)
            } catch (rollbackErr) {
              log.warn(`[session ${memberId}] member config rollback (${step}) failed:`, rollbackErr)
            }
          }
          throw new TeamError(
            'TEAM_MEMBER_CONFIG_APPLY_FAILED',
            `failed to update member configuration: ${err instanceof Error ? err.message : String(err)}`,
            409,
          )
        }
        return changed
      }

      if (!this.deps.getStore()) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
      const next = this.deps.getStore()!.patch(memberId, {
        model: resolved.model,
        effortLevel: resolved.effortLevel,
        agent: resolved.agent,
      })
      if (!next) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
      this.deps.broadcastGlobal({ kind: 'update', session: this.deps.infoFromMeta(next) })
      return changed
    })
  }

  // ── team worktree delivery loop (host side) ───────────────────────

  /** The lead's current workspace snapshot for worktree delivery: an active
   *  EnterWorktree path wins over the launch cwd. */
  private teamWorktreeLeadInput(rootId: string): { sessionId: string; cwd?: string; activeWorktreePath?: string } {
    const live = this.deps.getLiveSession(rootId)
    const meta = live ? live.meta : this.deps.getStore()?.get(rootId)
    if (!meta) throw new TeamError('TEAM_SESSION_NOT_FOUND', `session ${rootId} not found`, 404)
    return {
      sessionId: rootId,
      ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
      ...(meta.activeWorktree?.path !== undefined ? { activeWorktreePath: meta.activeWorktree.path } : {}),
    }
  }

  /** Build the team-worktree member input from the member's live/meta state.
   *  `busy` is the live working signal (phase working or a turn in flight);
   *  `isBusy` re-reads it inside the git write queue so a member that starts a
   *  turn while the call waits for the queue is still refused. */
  private teamWorktreeMemberInput(rootId: string, memberId: string, name: string): {
    id: string
    name: string
    cwd?: string
    worktree?: WorktreeInfo
    busy: boolean
    isBusy: () => boolean
  } {
    const state = this.teamSessionState(memberId)
    if (!state || state.id === rootId || state.teamRootId !== rootId || state.teamName !== name) {
      throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${name}" not found`, 404)
    }
    const live = this.deps.getLiveSession(memberId)
    const meta = live ? live.meta : this.deps.getStore()?.get(memberId)
    const wt = meta?.worktree
    return {
      id: memberId,
      name,
      ...(meta?.cwd !== undefined ? { cwd: meta.cwd } : {}),
      ...(wt ? { worktree: wt } : {}),
      busy: state.phase === 'working' || state.turnInFlight === true || state.hostedElsewhere === true,
      isBusy: () => {
        const current = this.teamSessionState(memberId)
        return current === undefined
          || current.phase === 'working'
          || current.turnInFlight === true
          || current.hostedElsewhere === true
      },
    }
  }

  private async teamWorktreeStatusForHost(
    rootId: string,
    member?: { id: string; name: string },
  ): Promise<TeamWorktreeStatus> {
    const lead = this.teamWorktreeLeadInput(rootId)
    const members = member
      ? [this.teamWorktreeMemberInput(rootId, member.id, member.name)]
      : this.listTeamMembers(rootId).map((m) => this.teamWorktreeMemberInput(rootId, m.id, m.name))
    return inspectTeamWorktrees({
      stateDir: this.stateDir,
      lead,
      members: members.filter((m) => m.worktree !== undefined),
    })
  }

  private async mergeTeamMemberWorktreeHost(input: {
    rootId: string
    memberId: string
    memberName: string
    commitUncommitted?: boolean
    message?: string
  }): Promise<TeamWorktreeMergeResult> {
    // Hold the member's op lock across the ENTIRE merge (auto-commit + git
    // merge): a concurrent resume / team delivery that would start a turn in
    // the member's worktree queues behind this and cannot write the worktree
    // mid-merge. SessionOpLock is re-entrant per async context; lead and
    // member state are re-read inside the lock.
    return this.deps.runOpLock(input.memberId, async () => {
      const lead = this.teamWorktreeLeadInput(input.rootId)
      const member = this.teamWorktreeMemberInput(input.rootId, input.memberId, input.memberName)
      const result = await mergeMemberWorktree({
        stateDir: this.stateDir,
        lead,
        member,
        ...(input.commitUncommitted !== undefined ? { commitUncommitted: input.commitUncommitted } : {}),
        ...(input.message !== undefined ? { message: input.message } : {}),
        resolveLead: () => this.teamWorktreeLeadInput(input.rootId),
      })
      if (result.merged) this.deps.broadcastGitStatusChanged(input.rootId)
      return result
    })
  }

  private async discardTeamMemberWorktreeHost(input: {
    rootId: string
    memberId: string
    memberName: string
    confirm: boolean
  }): Promise<TeamWorktreeDiscardResult> {
    // Hold the member's op lock across the ENTIRE discard flow: a concurrent
    // resume() (or team delivery that resumes the member) queues behind this
    // and then re-reads the patched meta (shared cwd, no worktree), so it can
    // never re-spawn onto the worktree directory we are about to remove.
    // SessionOpLock is re-entrant per async context, so the nested sleep()/
    // unload() inside the queue run directly instead of deadlocking. Lead and
    // member state are re-read inside the lock.
    return this.deps.runOpLock(input.memberId, async () => {
      const lead = this.teamWorktreeLeadInput(input.rootId)
      const member = this.teamWorktreeMemberInput(input.rootId, input.memberId, input.memberName)
      return discardMemberWorktree({
        stateDir: this.stateDir,
        lead,
        member,
        confirm: input.confirm,
        resolveLead: () => this.teamWorktreeLeadInput(input.rootId),
        sleepIfLiveIdle: async () => {
          const live = this.deps.getLiveSession(input.memberId)
          if (!live) return
          if (live.meta.terminated) {
            // A terminated zombie lingering in the live map: unload it so the
            // meta patch below owns the dormant record.
            await this.deps.unload(input.memberId)
            return
          }
          await this.sleepTeamMemberSession(input.memberId)
        },
        repointToShared: (cwd) => this.repointTeamMemberToSharedWorkspace(input.memberId, cwd),
      })
    })
  }

  /** Return a member session to the lead's shared workspace after its worktree
   *  was discarded: the same reset as a manual cwd re-point (git anchors and
   *  worktree isolation belong to the OLD tree, and the snapshot sidecar is
   *  dropped so the next capture re-resolves against the new cwd). The member
   *  was slept (or was already dormant) before this runs; a still-live session
   *  is refused so meta and the provider process cannot disagree. */
  private async repointTeamMemberToSharedWorkspace(memberId: string, cwd: string): Promise<string | null> {
    if (this.deps.hasLiveSession(memberId)) {
      throw new TeamError(
        'TEAM_WORKTREE_BUSY',
        `teammate session ${memberId} is still live — cannot reset its workspace`,
        409,
      )
    }
    if (!this.deps.getStore()) return null
    const meta = this.deps.getStore()!.get(memberId)
    if (!meta) return null
    const nextMeta = this.deps.getStore()!.patch(memberId, {
      cwd,
      lastActivityAt: Date.now(),
      repoRoot: undefined,
      gitStartSha: undefined,
      worktree: undefined,
    })
    if (!nextMeta) return null
    void this.deps.removeSnapshotStore(memberId)
    this.deps.broadcastGlobal({ kind: 'update', session: this.deps.infoFromMeta(nextMeta) })
    return cwd
  }

  // ── team lifecycle: disband / rename / lead clear migration ───────

  /** Disband host op: clear the lead root's own team binding (Team mode off
   *  and every team field removed). The lead session + transcript stay. */
  async clearTeamBinding(rootId: string): Promise<void> {
    await this.deps.runOpLock(rootId, () => {
      const live = this.deps.getLiveSession(rootId)
      if (live) {
        this.deps.patchMeta(live, {
          teamRootId: undefined,
          teamName: undefined,
          teamParentId: undefined,
          teamMode: undefined,
        })
        this.deps.persist(live)
        return
      }
      if (!this.deps.getStore()) return
      const next = this.deps.getStore()!.patch(rootId, {
        teamRootId: undefined,
        teamName: undefined,
        teamParentId: undefined,
        teamMode: undefined,
      })
      if (next) this.deps.broadcastGlobal({ kind: 'update', session: this.deps.infoFromMeta(next) })
    })
  }

  /** Point every member of `oldRoot` at `newRoot` (lead /clear migration):
   *  live and dormant metas are patched under each member's op lock, persisted
   *  and broadcast. Members whose binding already moved (or vanished) are
   *  skipped, so a rollback call only touches the members still on the source
   *  root. */
  async rehomeTeamMembers(oldRoot: string, newRoot: string): Promise<void> {
    const members = this.listTeamMembers(oldRoot)
    for (const member of members) {
      await this.deps.runOpLock(member.id, () => {
        const live = this.deps.getLiveSession(member.id)
        if (live) {
          if (live.meta.teamRootId !== oldRoot) return
          this.deps.patchMeta(live, { teamRootId: newRoot, teamParentId: newRoot })
          this.deps.persist(live)
          return
        }
        if (!this.deps.getStore()) return
        const meta = this.deps.getStore()!.get(member.id)
        if (!meta || meta.teamRootId !== oldRoot) return
        const next = this.deps.getStore()!.patch(member.id, { teamRootId: newRoot, teamParentId: newRoot })
        if (next) this.deps.broadcastGlobal({ kind: 'update', session: this.deps.infoFromMeta(next) })
      })
    }
  }

  /** Is this session the lead root of a team (team data to migrate on /clear)? */
  isTeamLeadRoot(meta: { id: string; teamRootId?: string } | undefined | null): boolean {
    return !!meta && meta.teamRootId === meta.id
  }

  /** Bind a (freshly spawned) session as the team lead root with the given
   *  Team mode flag (lead /clear migration). */
  private async bindTeamLeadRoot(id: string, teamMode: boolean): Promise<void> {
    await this.deps.runOpLock(id, () => {
      const live = this.deps.getLiveSession(id)
      if (live) {
        this.deps.patchMeta(live, {
          teamRootId: id,
          teamName: TEAM_LEAD_NAME,
          teamParentId: undefined,
          teamMode,
        })
        this.deps.persist(live)
        return
      }
      if (!this.deps.getStore()) throw new HttpError(404, `session ${id} not found`)
      const next = this.deps.getStore()!.patch(id, {
        teamRootId: id,
        teamName: TEAM_LEAD_NAME,
        teamParentId: undefined,
        teamMode,
      })
      if (!next) throw new HttpError(404, `session ${id} not found`)
      this.deps.broadcastGlobal({ kind: 'update', session: this.deps.infoFromMeta(next) })
    })
  }

  /** Best-effort un-bind of a replacement lead after a failed migration. */
  private async unbindTeamLeadRootQuietly(id: string): Promise<void> {
    try {
      await this.deps.runOpLock(id, () => {
        const live = this.deps.getLiveSession(id)
        if (live) {
          this.deps.patchMeta(live, {
            teamRootId: undefined,
            teamName: undefined,
            teamParentId: undefined,
            teamMode: undefined,
          })
          this.deps.persist(live)
          return
        }
        if (!this.deps.getStore()) return
        const next = this.deps.getStore()!.patch(id, {
          teamRootId: undefined,
          teamName: undefined,
          teamParentId: undefined,
          teamMode: undefined,
        })
        if (next) this.deps.broadcastGlobal({ kind: 'update', session: this.deps.infoFromMeta(next) })
      })
    } catch (err) {
      log.warn(`[session ${id}] clear: unbinding failed replacement from the team failed:`, err)
    }
  }

  /** Migrate an Agent Team from the cleared lead X to its replacement Y: move
   *  the store file X→Y, rehome every member binding, bind Y as the new lead
   *  root with X's Team mode flag, and only then re-key the in-memory state
   *  (subscriptions, queued deliveries). Runs inside the team's root-exclusive
   *  section; any failure before the in-memory commit rolls back in reverse
   *  (unbind Y, move members back, move the store back) so X keeps the live
   *  team — its subscriptions and queued deliveries are still untouched. */
  async migrateTeamToReplacement(oldId: string, newId: string, teamMode: boolean): Promise<void> {
    await this.service.runExclusive(oldId, async () => {
      await this.service.transferTeamStore(oldId, newId)
      try {
        await this.service.rehomeTeamMembers(oldId, newId)
        await this.bindTeamLeadRoot(newId, teamMode)
      } catch (err) {
        await this.unbindTeamLeadRootQuietly(newId)
        try {
          await this.service.rehomeTeamMembers(newId, oldId)
        } catch (rollbackErr) {
          log.warn(`[team] clear migration rollback: rehoming members ${newId} -> ${oldId} failed:`, rollbackErr)
        }
        try {
          await this.service.transferTeamStore(newId, oldId)
        } catch (rollbackErr) {
          log.warn(`[team] clear migration rollback: transferring store ${newId} -> ${oldId} failed:`, rollbackErr)
        }
        throw err
      }
      await this.service.commitTeamTransfer(oldId, newId)
    })
  }

  /** Remove a freshly spawned replacement whose team migration failed (X stays
   *  live): never touches the inherited worktree (X still owns it), removes
   *  Y's live handle, store entry, transcript and sidecars. Best-effort —
   *  failures are logged so the original migration error is what propagates. */
  async cleanupFailedTeamReplacement(id: string): Promise<void> {
    if (this.deps.hasDeferredPublication(id)) {
      try {
        await this.deps.discardUnpublishedSession(id)
        return
      } catch (err) {
        log.warn(`[session ${id}] clear: discarding unpublished replacement failed:`, err)
      }
    }
    try {
      await this.deps.deleteReplacementLocked(id)
    } catch (err) {
      log.warn(`[session ${id}] clear: cleaning up replacement after failed team migration failed:`, err)
      try {
        await this.deps.unload(id, { removeFromStore: true })
      } catch (unloadErr) {
        log.warn(`[session ${id}] clear: fallback unload of replacement failed:`, unloadErr)
      }
      const store = this.deps.getStore()
      if (store?.has(id)) {
        store.remove(id)
        this.deps.broadcastGlobal({ kind: 'removed', id })
      }
    }
  }

  private async spawnTeamMemberSession(
    rootId: string,
    name: string,
    isolation: TeamIsolationMode = 'shared',
    composition: TeamMemberComposition = {},
    context: TeamSpawnContext = 'fresh',
  ): Promise<{ sessionId: string }> {
    const liveRoot = this.deps.getLiveSession(rootId)
    const root = liveRoot ? liveRoot.meta : this.deps.getStore()?.get(rootId)
    if (!root) throw new TeamError('TEAM_SESSION_NOT_FOUND', `session ${rootId} not found`, 404)
    // Resolve + validate the per-member composition BEFORE provisioning a
    // worktree or creating the session, so an invalid model / effort / agent
    // preset / permission mode leaves zero side effects.
    const resolvedConfig = resolveTeamMemberSpawnConfig(composition, {
      profile: effectiveProfileFor(root.profileId),
      agentStore: this.deps.agentStore,
      lead: {
        model: root.model,
        effortLevel: root.effortLevel,
        permissionMode: root.permissionMode,
        agent: this.deps.effectiveStartAsAgent(root, 'team spawn', rootId),
      },
    })
    // Fork preconditions run BEFORE any worktree provisioning or session
    // creation: the lead needs at least one successfully-completed turn (a
    // turn anchor) and a mutable, durable-admitted transcript. Only the
    // prefix through that last completed anchor is copied — team_spawn runs
    // inside the lead's current turn, so cutting at the anchor keeps the
    // in-progress turn (and this tool call) out of the member's context. Any
    // failure is TEAM_FORK_UNAVAILABLE 409 with zero side effects.
    let forkAnchor: string | undefined
    if (context === 'fork') {
      if (!root.lastTurnAt) {
        throw new TeamError(
          'TEAM_FORK_UNAVAILABLE',
          'lead session has no completed turns to fork from — send at least one message and wait for the reply first',
          409,
        )
      }
      try {
        this.deps.assertTranscriptMutable(rootId)
        await this.deps.assertRebuildAdmissionDurable(rootId)
      } catch (err) {
        throw new TeamError(
          'TEAM_FORK_UNAVAILABLE',
          err instanceof Error ? err.message : String(err),
          409,
        )
      }
      let anchors: TurnAnchorEntry[]
      try {
        anchors = await this.deps.ensureAnchorsLoaded(rootId)
      } catch (err) {
        throw new TeamError(
          'TEAM_FORK_UNAVAILABLE',
          err instanceof Error ? err.message : String(err),
          409,
        )
      }
      const lastAnchor = anchors[anchors.length - 1]
      if (!lastAnchor) {
        throw new TeamError(
          'TEAM_FORK_UNAVAILABLE',
          'lead session has no completed turn to fork from — send at least one message and wait for the reply first',
          409,
        )
      }
      forkAnchor = lastAnchor.assistantUuid
    }
    const opts = this.deps.spawnOptions.base({
      provider: root.provider,
      cwd: root.cwd,
      model: resolvedConfig.model,
      permissionMode: resolvedConfig.permissionMode,
      title: name,
      effortLevel: resolvedConfig.effortLevel,
      thinking: root.thinking,
      taskBudget: root.taskBudget,
      autoCompactWindow: root.autoCompactWindow,
      betas: root.betas,
      hooks: root.hooks,
      additionalDirectories: root.additionalDirectories,
      enabledPlugins: root.enabledPlugins,
      preset: root.preset,
      presetRevision: root.presetRevision,
      cliDebug: root.cliDebug,
    }) as Options & {
      provider?: string
      enabledPlugins?: string[]
      pluginSettings?: unknown
      cliDebug?: boolean
      preset?: string
      presetRevision?: string
      profileId?: string
      agent?: string
      mcpServers?: Options['mcpServers']
      enabledMcpServers?: string[]
      teamRootId?: string
      teamName?: string
      teamParentId?: string
      teamMode?: boolean
      worktree?: WorktreeInfo
      resume?: string
      forkSession?: boolean
      forkFreshAgentSelection?: boolean
      resumeSessionAt?: string
    }
    opts.agent = resolvedConfig.agent
    opts.profileId = root.profileId
    opts.pluginSettings = coercePluginSettings(root.pluginSettings)
    opts.teamRootId = rootId
    opts.teamName = name
    opts.teamParentId = rootId
    delete opts.teamMode
    await this.deps.spawnOptions.applySessionMcpServers(opts, root.mcpServerNames, rootId)
    if (context === 'fork') {
      // Same native fork mechanics as doFork: resume the lead id with
      // forkSession so the provider copies its completed history/state into
      // the new member's own log (no joinGroupOf — the member is its own
      // sidebar session, not a grouped replacement).
      opts.resume = rootId
      opts.forkSession = true
      if (forkAnchor !== undefined) opts.resumeSessionAt = forkAnchor
      // The member keeps its own resolved composition; the copied lead history
      // must not restore the lead's agent selection/base snapshot.
      opts.forkFreshAgentSelection = true
    }

    const id = randomUUID()
    let provisioned: WorktreeInfo | undefined
    if (isolation === 'worktree') {
      if (!this.deps.getStore()) {
        throw new TeamError('TEAM_ISOLATION_FAILED', 'worktree isolation requires a state dir', 400)
      }
      // Cut the member's worktree from the lead's CURRENT workspace HEAD
      // (including an entered/scoped worktree), never a possibly-stale main
      // repo HEAD.
      const baseCwd = liveRoot?.meta.activeWorktree?.path ?? root.activeWorktree?.path ?? root.cwd
      if (!baseCwd) {
        throw new TeamError('TEAM_ISOLATION_FAILED', 'worktree isolation requires a session working directory', 400)
      }
      try {
        const base = await resolveWorktreeBase(baseCwd)
        const prov = await provisionWorktree(this.stateDir, id, base.mainRepoPath, {
          baseCwd,
          baseSha: base.baseSha,
        })
        provisioned = {
          mainRepoPath: base.mainRepoPath,
          branch: prov.branch,
          baseSha: prov.baseSha,
          path: prov.worktreePath,
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const status = err instanceof HttpError ? err.status : 400
        throw new TeamError('TEAM_ISOLATION_FAILED', message, status)
      }
      opts.cwd = provisioned.path
      opts.worktree = provisioned
    }

    const prefs = {
      showPinnedUserMessage: root.showPinnedUserMessage,
      autoRecap: root.autoRecap,
      transcriptDetail: root.transcriptDetail,
      appToolsGit: root.appToolsGit,
      firstPartyTools: root.firstPartyTools,
    }
    let forkSeed: { historySeed: SDKMessage[]; promptUuids: PromptUuidEntry[] } | undefined
    let info: SessionInfo
    try {
      if (context === 'fork' && forkAnchor !== undefined) {
        // Cut the renderable transcript at the same last-completed-turn anchor
        // the provider seed is cut at (same cut as doFork's anchored path),
        // then pre-seed + bridge prompt uuids BEFORE spawn starts its pump;
        // markSpawnStarted flips the durable fail-closed marker before the
        // provider copies the source log.
        let cutSeed: SDKMessage[]
        try {
          cutSeed = await this.deps.composeCutSeed(rootId, forkAnchor, { live: liveRoot !== undefined })
        } catch (err) {
          throw new TeamError(
            'TEAM_FORK_UNAVAILABLE',
            `cannot cut the lead transcript at its last completed turn: ${err instanceof Error ? err.message : String(err)}`,
            409,
          )
        }
        forkSeed = await this.deps.preseedForkTranscript(id, rootId, { seed: cutSeed })
        await this.deps.markForkSpawnStarted(id)
      }
      info = this.deps.spawnSession({
        id,
        opts,
        ...(forkSeed?.historySeed !== undefined ? { historySeed: forkSeed.historySeed } : {}),
        ...(liveRoot?.runtime.ramOverrides.skillOverride !== undefined
          ? { skillOverride: liveRoot.runtime.ramOverrides.skillOverride }
          : {}),
        prefs,
        ...(forkSeed?.promptUuids !== undefined ? { promptUuids: forkSeed.promptUuids } : {}),
        ...(liveRoot?.runtime.ramOverrides.toolProfile !== undefined
          ? { toolProfile: liveRoot.runtime.ramOverrides.toolProfile }
          : {}),
      })
    } catch (err) {
      // The worktree was provisioned BEFORE spawn and has no session meta yet,
      // so the normal delete-session cleanup cannot reach it. Explicitly
      // remove the directory/registration (the branch follows the existing
      // keep-branch rule) and rethrow the spawn failure.
      if (provisioned && this.deps.getStore()) {
        await removeWorktreeForSession(this.stateDir, id, provisioned, log, provisioned.path)
      }
      if (context === 'fork') {
        try {
          await this.deps.removeForkSeed(id)
        } catch (cleanupErr) {
          log.warn(`[session ${id}] team fork cleanup: removing fork seed failed:`, cleanupErr)
        }
        try {
          await this.deps.removePromptUuids(id)
        } catch (cleanupErr) {
          log.warn(`[session ${id}] team fork cleanup: removing prompt uuid sidecar failed:`, cleanupErr)
        }
        if (!(err instanceof TeamError) && this.isForkUnavailableError(err)) {
          throw new TeamError(
            'TEAM_FORK_UNAVAILABLE',
            err instanceof Error ? err.message : String(err),
            409,
          )
        }
      }
      throw err
    }
    const sourceFastMode = liveRoot?.meta.fastMode ?? root.fastMode
    if (sourceFastMode) {
      try {
        await this.deps.setFastMode(info.id, true)
      } catch (err) {
        log.warn(`[session ${info.id}] team spawn: re-applying fastMode failed:`, err)
      }
    }
    return { sessionId: info.id }
  }

  /** Fork spawn failures caused by a missing/corrupt source log or a
   *  transcript admission fence map to TEAM_FORK_UNAVAILABLE 409; unrelated
   *  errors (and TeamErrors) pass through unchanged. The native storage error
   *  is duck-typed by name/kind so SessionManager stays provider-agnostic. */
  private isForkUnavailableError(err: unknown): boolean {
    // Transcript admission fences surfaced while pre-seeding the fork (the
    // pre-spawn checks throw TEAM_FORK_UNAVAILABLE directly). Unrelated
    // HttpErrors pass through unchanged.
    if (err instanceof HttpError) {
      return err.status === 423 || (err.status === 409 && err.message === REBUILD_REQUIRED)
    }
    const named = err as { name?: unknown; kind?: unknown } | null
    if (!named || named.name !== 'NativeSessionStorageError') return false
    return named.kind === 'missing'
      || named.kind === 'corrupt'
      || named.kind === 'unsupported-version'
      || named.kind === 'fork-boundary'
  }

  private async deliverTeamMessage(input: TeamDeliveryRequest): Promise<TeamDeliveryResult> {
    const id = input.sessionId
    const state = this.teamSessionState(id)
    if (!state) return { ok: false, error: 'target session not found' }
    if (state.terminated) return { ok: false, error: 'target session is terminated' }
    let live = this.deps.getLiveSession(id)
    if (!live) {
      if (state.slept) return { ok: false, error: 'target session is asleep' }
      if (state.hostedElsewhere) {
        return {
          ok: false,
          error: `session ${id} is live in another host instance (web or desktop); cross-host team delivery is not supported`,
        }
      }
      try {
        await this.deps.resume(id)
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      live = this.deps.getLiveSession(id)
    }
    if (!live || live.meta.terminated) return { ok: false, error: 'target session is unavailable' }
    const busyBefore = this.deps.phaseOf(live) === 'working'
    try {
      const sent = await this.deps.send(id, input.text, undefined, undefined, input.origin)
      if (input.steer === true && busyBefore && sent.uuid) {
        try {
          await this.deps.steerQueuedMessage(id, sent.uuid)
        } catch {
          // Steer is best-effort; the prompt keeps its queued slot.
        }
      }
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async getTeamSnapshot(id: string): Promise<TeamSnapshot> {
    this.deps.getSessionInfo(id)
    return this.service.snapshotForSession(id)
  }

  async subscribeTeam(id: string): Promise<{
    iterable: AsyncIterable<TeamSnapshot>
    snapshot: TeamSnapshot
    unsubscribe: () => void
  }> {
    const info = this.deps.getSessionInfo(id)
    const canonicalRoot = info.team?.rootId ?? id
    return this.service.subscribe(canonicalRoot)
  }

  /** Enable/disable Team mode on a lead or ordinary session. Disabling keeps
   *  members, tasks and messages; it only flips the switch (and the lead's
   *  `team.enabled` projection) so tools/policy disappear on the next turn. */
  async setTeamMode(id: string, enabled: boolean): Promise<SessionInfo> {
    return this.deps.runOpLock(id, async () => {
      const live = this.deps.getLiveSession(id)
      const meta = this.deps.getStore()?.get(id)
      if (!live && !meta) throw new HttpError(404, `session ${id} not found`)
      const current = live ? live.meta : meta!
      const boundRoot = current.teamRootId
      if (boundRoot && boundRoot !== id) {
        throw new TeamError('TEAM_ROOT_REQUIRED', 'team mode can only be changed on the lead session', 400)
      }
      if (!enabled && boundRoot !== id) {
        return live ? this.deps.info(live) : this.deps.infoFromMeta(meta!)
      }
      const wasEnabled = current.teamMode === true
      if (enabled) {
        await this.service.ensureTeam(id)
        // Bump the snapshot revision for a real mode transition so `rev`
        // stays monotonic across toggles (not just task/message mutations).
        if (!wasEnabled) await this.service.touchTeam(id)
      } else if (wasEnabled) {
        try {
          await this.service.touchTeam(id)
        } catch (err) {
          // A corrupt store must not trap the user in Team mode: still flip
          // the session switch and let the snapshot surface `failure`.
          if (!(err instanceof TeamError && err.code === 'TEAM_STORE_CORRUPT')) throw err
          log.warn(`[team ${id}] mode toggle could not bump store rev (${err.message})`)
        }
      }
      if (live) {
        this.deps.patchMeta(live, {
          teamRootId: id,
          teamName: TEAM_LEAD_NAME,
          teamParentId: undefined,
          teamMode: enabled,
        })
        this.deps.persist(live)
      } else {
        const next = this.deps.getStore()!.patch(id, {
          teamRootId: id,
          teamName: TEAM_LEAD_NAME,
          teamParentId: undefined,
          teamMode: enabled,
        })
        if (!next) throw new HttpError(404, `session ${id} not found`)
        this.deps.broadcastGlobal({ kind: 'update', session: this.deps.infoFromMeta(next) })
      }
      for (const member of this.listTeamMembers(id)) {
        const liveMember = this.deps.getLiveSession(member.id)
        if (liveMember) {
          this.deps.broadcastGlobal({ kind: 'update', session: this.deps.info(liveMember) })
        } else {
          const memberMeta = this.deps.getStore()?.get(member.id)
          if (memberMeta) this.deps.broadcastGlobal({ kind: 'update', session: this.deps.infoFromMeta(memberMeta) })
        }
      }
      await this.service.broadcastSnapshot(id)
      return live ? this.deps.info(live) : this.deps.infoFromMeta(this.deps.getStore()!.get(id)!)
    })
  }

  async spawnTeamMember(callerId: string, input: TeamMemberSpawnInput): Promise<{ sessionId: string; name: string }> {
    return this.service.spawnMember(callerId, input)
  }

  async teamListAgents(callerId: string): Promise<TeamAgent[]> {
    return this.service.listAgents(callerId)
  }

  async teamSendMessage(callerId: string, input: { to: string; text: string; steer?: boolean }): Promise<TeamMessage> {
    return this.service.sendMessage(callerId, input)
  }

  async teamUpdateMember(callerId: string, input: TeamMemberUpdateInput): Promise<TeamAgent> {
    return this.service.updateMember(callerId, input)
  }

  async teamRemoveMember(callerId: string, member: string): Promise<{ sessionId: string; name: string }> {
    return this.service.removeMember(callerId, member)
  }

  async teamCreateTask(callerId: string, input: TeamTaskCreateInput): Promise<TeamTask> {
    return this.service.createTask(callerId, input)
  }

  async teamListTasks(callerId: string, filter?: { status?: TeamTaskStatus; owner?: string }): Promise<TeamTask[]> {
    return this.service.listTasks(callerId, filter)
  }

  async teamGetTask(callerId: string, taskId: string): Promise<TeamTask> {
    return this.service.getTask(callerId, taskId)
  }

  async teamUpdateTask(callerId: string, input: TeamTaskUpdateInput): Promise<TeamTask> {
    return this.service.updateTask(callerId, input)
  }

  /** REST user-write helpers: the user acts as the team lead, so the session
   *  id resolves to its team root (member → lead; plain → itself) and the
   *  write goes through TeamService under the lead's authority. */
  private teamRootOfSession(id: string): string {
    return this.deps.getSessionInfo(id).team?.rootId ?? id
  }

  async createTeamTaskAsUser(id: string, input: TeamTaskCreateInput): Promise<TeamTask> {
    return this.service.createTask(this.teamRootOfSession(id), input)
  }

  async updateTeamTaskAsUser(id: string, input: TeamTaskUpdateInput): Promise<TeamTask> {
    return this.service.updateTask(this.teamRootOfSession(id), input)
  }

  async sendTeamMessageAsUser(id: string, input: { to: string; text: string; steer?: boolean }): Promise<TeamMessage> {
    return this.service.sendMessage(this.teamRootOfSession(id), input)
  }

  /** Team settings user write (acts as the team lead): partial patch over
   *  writeScopesMode / autoClaim / staleReminders. Returns the fresh
   *  snapshot. */
  async setTeamSettingsAsUser(id: string, patch: unknown): Promise<TeamSnapshot> {
    return this.service.updateSettings(this.teamRootOfSession(id), patch)
  }

  /** Rename a teammate as the user (acting as the team lead). `:id` resolves
   *  to the team root; returns the renamed member session + fresh snapshot. */
  async renameTeamMemberAsUser(id: string, memberId: string, name: string): Promise<{ session: SessionInfo; team: TeamSnapshot }> {
    const rootId = this.teamRootOfSession(id)
    const renamed = await this.service.renameMember(rootId, memberId, name)
    return { session: this.deps.getSessionInfo(renamed.sessionId), team: await this.getTeamSnapshot(rootId) }
  }

  /** Request a graceful shutdown of a teammate as the user (acting as the team
   *  lead). `:id` resolves to the team root; `memberId` must be a current
   *  member. Returns the persisted shutdown request + fresh snapshot. */
  async requestTeamShutdownAsUser(
    id: string,
    memberId: string,
    input: { reason?: string },
  ): Promise<{ request: TeamShutdownRequest; team: TeamSnapshot }> {
    const rootId = this.teamRootOfSession(id)
    const name = this.teamMemberNameById(rootId, memberId)
    const agent = await this.service.updateMember(rootId, {
      member: name,
      action: 'shutdown_request',
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    })
    const requestId = agent.shutdown?.requestId
    // Read the request straight from the store (not the snapshot) so a
    // concurrent replacement between updateMember and snapshot cannot misreport
    // this request as missing.
    const request = requestId !== undefined
      ? await this.service.getShutdownRequest(rootId, requestId)
      : null
    const team = await this.getTeamSnapshot(rootId)
    if (!request) {
      throw new TeamError('TEAM_SHUTDOWN_NOT_FOUND', 'shutdown request was not persisted', 409)
    }
    return { request, team }
  }

  /** Disband the team as the user (acting as the team lead): removes every
   *  teammate session and the team store, clears the lead's team binding and
   *  keeps the lead session. `:id` resolves to the team root. */
  async disbandTeamAsUser(id: string): Promise<{ session: SessionInfo; team: TeamSnapshot }> {
    const rootId = this.teamRootOfSession(id)
    // Same lock order as lead /clear: opLock(root) -> runExclusive(root) ->
    // member opLocks. Taking runExclusive first here would deadlock with a
    // concurrent clear holding opLock(root). SessionOpLock is re-entrant so
    // clearTeamBinding inside the service can re-take opLock(root).
    await this.deps.runOpLock(rootId, () => this.service.disbandTeam(rootId, { confirm: true }))
    return { session: this.deps.getSessionInfo(rootId), team: await this.getTeamSnapshot(rootId) }
  }

  /** Change one teammate's permission mode as the user (Team page member
   *  menu): `:id` resolves to the team root. Returns the member session
   *  projection + fresh snapshot. */
  async setTeamMemberPermissionModeAsUser(
    id: string,
    memberId: string,
    mode: unknown,
  ): Promise<{ session: SessionInfo; team: TeamSnapshot }> {
    const rootId = this.teamRootOfSession(id)
    const team = await this.service.setMemberPermissionMode(rootId, memberId, mode)
    return { session: this.deps.getSessionInfo(memberId), team }
  }

  /** Edit one teammate's post-spawn configuration (model/effort/agent) as the
   *  user (Team page config panel): `:id` resolves to the team root. Returns
   *  the member session projection + fresh snapshot. */
  async setTeamMemberConfigAsUser(
    id: string,
    memberId: string,
    patch: TeamMemberConfigPatch,
  ): Promise<{ session: SessionInfo; team: TeamSnapshot }> {
    const rootId = this.teamRootOfSession(id)
    await this.service.setMemberConfig(rootId, memberId, patch)
    return { session: this.deps.getSessionInfo(memberId), team: await this.getTeamSnapshot(rootId) }
  }

  /** Approve a pending permission-collaboration request as the user (Team
   *  page Approvals card). User-only: no model tool can decide. */
  async approveTeamPermissionRequestAsUser(
    id: string,
    requestId: string,
  ): Promise<{ request: TeamPermissionRequest; team: TeamSnapshot }> {
    const rootId = this.teamRootOfSession(id)
    const { request } = await this.service.approvePermissionRequest(rootId, requestId)
    return { request, team: await this.getTeamSnapshot(rootId) }
  }

  /** Reject a pending permission-collaboration request as the user (optional
   *  bounded reason). */
  async rejectTeamPermissionRequestAsUser(
    id: string,
    requestId: string,
    input: TeamPermissionDecisionInput = {},
  ): Promise<{ request: TeamPermissionRequest; team: TeamSnapshot }> {
    const rootId = this.teamRootOfSession(id)
    const { request } = await this.service.rejectPermissionRequest(rootId, requestId, input)
    return { request, team: await this.getTeamSnapshot(rootId) }
  }

  /** Worktree delivery status for the Team page (any member id resolves to the
   *  team root). A plain session or a disabled team answers the empty shape so
   *  the card renders nothing. */
  async teamWorktreeStatusAsUser(id: string): Promise<TeamWorktreeStatus> {
    const info = this.deps.getSessionInfo(id)
    const team = info.team
    if (!team || !team.enabled) return { target: null, worktrees: [] }
    return this.service.worktreeStatus(team.rootId)
  }

  /** Resolve a member session id to its teammate name in this team (404 when it
   *  is not a current member of the team root). */
  private teamMemberNameById(rootId: string, memberId: string): string {
    const member = this.listTeamMembers(rootId).find((m) => m.id === memberId)
    if (!member) {
      throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found in this team`, 404)
    }
    return member.name
  }

  /** Merge a teammate's worktree branch into the lead workspace as the user
   *  (acting as the team lead). `:id` resolves to the team root; `memberId`
   *  must be a member of that team. */
  async mergeTeamWorktreeAsUser(
    id: string,
    memberId: string,
    input: { commitUncommitted?: boolean; message?: string },
  ): Promise<TeamWorktreeMergeResult> {
    const rootId = this.teamRootOfSession(id)
    const name = this.teamMemberNameById(rootId, memberId)
    return this.service.mergeWorktree(rootId, {
      member: name,
      ...(input.commitUncommitted !== undefined ? { commitUncommitted: input.commitUncommitted } : {}),
      ...(input.message !== undefined ? { message: input.message } : {}),
    })
  }

  /** Discard/cleanup a teammate's worktree + branch as the user (acting as the
   *  team lead). `:id` resolves to the team root; `memberId` must be a member
   *  of that team. Requires confirm: true (validated by TeamService). */
  async discardTeamWorktreeAsUser(
    id: string,
    memberId: string,
    input: { confirm: boolean },
  ): Promise<TeamWorktreeDiscardResult> {
    const rootId = this.teamRootOfSession(id)
    const name = this.teamMemberNameById(rootId, memberId)
    return this.service.discardWorktree(rootId, { member: name, confirm: input.confirm })
  }
}
