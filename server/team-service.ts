// TeamService — coordination logic over the host-level TeamStore.
//
// It owns the team task board (CAS revisions, DAG dependencies, owner/lead
// authorization), the bounded message/notice log, teammate spawning (via the
// host port), and the snapshot subscription fan-out. It never touches
// SessionManager internals directly: every session action goes through the
// narrow TeamHost port, so the service can be unit-tested with a fake host
// and SessionManager stays provider-agnostic.

import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { createAsyncSubscription, type AsyncSubscription } from './async-subscription.js'
import { HttpError } from './errors.js'
import { TeamError } from './team-error.js'
import { createLogger } from './log.js'
import { runKeyed } from './keyed-queue.js'
import { TeamStore, TeamStoreCorruptError, TeamStoreLockedError, type TeamRecord } from './team-store.js'
import { normalizeAdditionalDirectories } from './additional-directories.js'
import type { SessionPhase } from '../shared/session-info.js'
import type { ReasoningEffortId } from '../shared/model-capability.js'
import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import {
  deriveTeamTaskStale,
  formatTaskAutoClaimText,
  formatTaskChangesRequestedText,
  formatTeamApprovalNoticeText,
  formatTeamMemberConfigChangeText,
  formatTeamMessageText,
  formatTeamNoticeText,
  formatTeamPermissionDecisionText,
  formatTeamPermissionModeChangeText,
  formatTeamReportNoticeText,
  formatTeamShutdownCompletedText,
  formatTeamShutdownRequestText,
  formatTeamShutdownResponseText,
  formatTeamStaleTasksNoticeText,
  isTeamIsolationMode,
  isTeamMemberActiveForStale,
  isTeamMemberPermissionMode,
  isTeamMemberUpdateAction,
  isTeamReportOutcome,
  isTeamShutdownDecision,
  isTeamSpawnContext,
  isTeamWaitEventKind,
  isTeamWriteScopesMode,
  normalizeTeamWriteScopesMode,
  isValidTeamMemberName,
  normalizeTeamWriteScopePattern,
  selectTeamDeliveryBatch,
  teamPermissionModeRank,
  teamTaskOpenBlockers,
  teamWriteScopeMatches,
  TEAM_BOARD_NAME,
  TEAM_LEAD_NAME,
  TEAM_MAX_MEMBERS,
  TEAM_MAX_MESSAGES,
  TEAM_MAX_TASKS,
  TEAM_MEMBER_UPDATE_ACTIONS,
  TEAM_MESSAGE_TEXT_MAX,
  TEAM_PERMISSION_PATH_MAX,
  TEAM_PERMISSION_REASON_MAX,
  TEAM_PERMISSION_REQUESTS_MAX,
  TEAM_REPORT_EVIDENCE_FILES_MAX,
  TEAM_REPORT_EVIDENCE_ITEM_MAX,
  TEAM_REPORT_EVIDENCE_TESTS_MAX,
  TEAM_REPORT_FEEDBACK_MAX,
  TEAM_REPORT_FIELD_MAX,
  TEAM_REPORT_SUMMARY_MAX,
  TEAM_SHUTDOWN_REASON_MAX,
  TEAM_SHUTDOWN_REQUESTS_MAX,
  TEAM_STALE_AFTER_MS,
  TEAM_TASK_ACCEPTANCE_ITEM_MAX,
  TEAM_TASK_ACCEPTANCE_MAX,
  TEAM_TASK_DESCRIPTION_MAX,
  TEAM_TASK_SUBJECT_MAX,
  TEAM_TASK_STATUSES,
  TEAM_TASK_WRITE_SCOPES_MAX,
  TEAM_TASK_WRITE_SCOPE_MAX_LEN,
  TEAM_WAIT_RETURN_MAX,
  TEAM_WAIT_RING_MAX,
  TEAM_WAIT_TIMEOUT_DEFAULT_MS,
  TEAM_WAIT_TIMEOUT_MAX_MS,
  TEAM_WORKTREE_MESSAGE_MAX,
  type TeamAgent,
  type TeamDeliveryBatchItem,
  type TeamDisbandInput,
  type TeamDisbandResult,
  type TeamIsolationMode,
  type TeamMemberComposition,
  type TeamMemberConfigChange,
  type TeamMemberConfigPatch,
  type TeamMemberPermissionMode,
  type TeamMemberSpawnInput,
  type TeamMemberUpdateAction,
  type TeamMemberUpdateInput,
  type TeamMessage,
  type TeamMessageKind,
  type TeamMessageOrigin,
  type TeamPermissionDecisionInput,
  type TeamPermissionRequest,
  type TeamPermissionRequestInput,
  type TeamReportEvidence,
  type TeamReportInput,
  type TeamReportTest,
  type TeamRole,
  type TeamSettingsPatch,
  type TeamShutdownRequest,
  type TeamShutdownRequestState,
  type TeamShutdownResponseInput,
  type TeamSnapshot,
  type TeamSpawnContext,
  type TeamStaleNoticeItem,
  type TeamTask,
  type TeamTaskCreateInput,
  type TeamTaskReport,
  type TeamTaskStatus,
  type TeamTaskUpdateInput,
  type TeamWaitEvent,
  type TeamWaitEventKind,
  type TeamWaitInput,
  type TeamWaitResult,
  type TeamWorktreeDiscardInput,
  type TeamWorktreeDiscardResult,
  type TeamWorktreeMergeInput,
  type TeamWorktreeMergeResult,
  type TeamWorktreeStatus,
  type TeamWriteScopesMode,
} from '../shared/team.js'
import { clipSummary, diffTeamSnapshots, pickAutoClaimTask, type TeamBoardEventDraft } from './team-board.js'

const log = createLogger('team')

export { TeamError } from './team-error.js'

export interface TeamHostSessionState {
  id: string
  teamRootId?: string
  teamName?: string
  teamParentId?: string
  teamMode?: boolean
  running: boolean
  slept?: boolean
  terminated: boolean
  phase: SessionPhase
  /** True while an assistant turn or queued user input occupies this session
   *  (the narrow busy signal for team-delivery buffering; unlike `phase`, it
   *  ignores pending permissions, background subagents and terminals). */
  turnInFlight?: boolean
  pendingPermissionCount?: number
  lastTurnSummary?: string
  /** True when another host/process currently holds this session's live
   *  provider handle (the session is not live locally and cannot be resumed
   *  here without stealing it). Cross-host team delivery refuses explicitly. */
  hostedElsewhere?: boolean
  /** Session launch cwd (the worktree root for an isolated session). Write
   *  scopes resolve relative to this base, never the live cwd. */
  baseCwd?: string
  /** Present when the session was created in its own git worktree. */
  worktreeBranch?: string
  worktreePath?: string
  /** Effective current configuration (for list_agents / Team page display). */
  model?: string
  effortLevel?: ReasoningEffortId
  permissionMode?: SdkAgentPermissionMode
  agent?: string
  /** Extra allowed working directories for the session (Phase C-2). */
  additionalDirectories?: string[]
  /** The member's active agent preset pins its permission mode (Phase C-2):
   *  runtime mode changes are refused (`TEAM_PERMISSION_PINNED`). */
  agentPermissionPin?: SdkAgentPermissionMode
}

export interface TeamMemberBinding {
  id: string
  name: string
  parentId: string
}

export interface TeamDeliveryRequest {
  sessionId: string
  text: string
  steer?: boolean
  /** Transcript provenance for the delivered user turn. */
  origin: TeamMessageOrigin
}

export interface TeamDeliveryResult {
  ok: boolean
  error?: string
}

/** Everything TeamService needs from the session host. Implemented by
 *  SessionManager (and by a simple fake in unit tests). */
export interface TeamHost {
  sessionState(id: string): TeamHostSessionState | undefined
  listMembers(rootId: string): TeamMemberBinding[]
  isTeamEnabled(rootId: string): boolean
  createMember(
    input: {
      rootId: string
      name: string
      isolation?: TeamIsolationMode
      context?: TeamSpawnContext
    } & TeamMemberComposition,
  ): Promise<{ sessionId: string }>
  deleteMember(sessionId: string): Promise<void>
  /** Persist a teammate rename on the host session (teamName binding and the
   *  session title while it still equals the old name), broadcasting the
   *  session update. */
  renameMember(input: { sessionId: string; name: string }): Promise<void>
  /** Lead-initiated stop: abort the member's current turn WITHOUT letting the
   *  idle-boundary team-delivery flush start a new turn (queued inbox items
   *  stay pending; no completion notice is sent for the aborted turn). */
  interruptMember(sessionId: string): Promise<void>
  /** Lead-initiated sleep: unload an idle live member to dormant. */
  sleepMember(sessionId: string): Promise<void>
  /** Lead-initiated wake: resume a dormant/slept member without starting a
   *  turn. A live member is a host no-op. */
  resumeMember(sessionId: string): Promise<void>
  deliverMessage(input: TeamDeliveryRequest): Promise<TeamDeliveryResult>
  /** Derive worktree delivery status for the team root's isolated members
   *  (optionally narrowed to one member). Never mutates the repository. */
  worktreeStatus(rootId: string, member?: { id: string; name: string }): Promise<TeamWorktreeStatus>
  /** Merge one isolated member's branch into the lead's current workspace. */
  mergeMemberWorktree(input: {
    rootId: string
    memberId: string
    memberName: string
    commitUncommitted?: boolean
    message?: string
  }): Promise<TeamWorktreeMergeResult>
  /** Remove one isolated member's worktree + branch and return it to the
   *  lead's shared workspace. */
  discardMemberWorktree(input: {
    rootId: string
    memberId: string
    memberName: string
    confirm: boolean
  }): Promise<TeamWorktreeDiscardResult>
  /** Clear the lead root's team binding (disband): Team mode off and every
   *  team field removed; the lead session itself stays. */
  clearTeamBinding(rootId: string): Promise<void>
  /** Point every member of `oldRoot` at `newRoot` (lead /clear migration):
   *  update live and dormant metas, persist and broadcast each update. */
  rehomeTeamMembers(oldRoot: string, newRoot: string): Promise<void>
  /** Apply a user-approved permission mode to a teammate session (live
   *  provider switch when running, dormant meta patch otherwise). */
  setMemberPermissionMode(memberId: string, mode: TeamMemberPermissionMode): Promise<void>
  /** Apply a user-approved extra allowed directory to a teammate session. */
  addMemberAllowedPath(memberId: string, path: string): Promise<void>
  /** Resolve + apply a user's post-spawn config patch (model/effort/agent) to
   *  a teammate session, returning the base fields that actually changed
   *  ({} = no-op). Validation errors throw TEAM_MEMBER_CONFIG_INVALID 400;
   *  apply failures throw TEAM_MEMBER_CONFIG_APPLY_FAILED 409 after rollback. */
  updateMemberConfig(memberId: string, patch: TeamMemberConfigPatch): Promise<TeamMemberConfigChange>
}

interface TeamActor {
  sessionId: string
  rootId: string
  name: string
  role: TeamRole
  enabled: boolean
}

type StoredMessageInput = Omit<TeamMessage, 'seq'>

/** One queued team delivery held while its target has a turn or queued input
 *  in flight. `text` is the raw message body (kind message) or the full
 *  model-facing notice text (kind notice); `recordSeq` points at the TeamStore
 *  record written when the message was accepted. */
interface PendingTeamDelivery extends TeamDeliveryBatchItem {
  rootId: string
  targetId: string
  targetName: string
  recordSeq: number
  createdAt: number
}

type TeamFlushResult =
  | { status: 'empty' | 'busy' | 'delivered' }
  | { status: 'failed'; error: string }

/** Cached per-root team settings for synchronous tool/policy rendering. */
interface TeamSettingsCache {
  writeScopesMode: TeamWriteScopesMode
  autoClaim: boolean
  staleReminders: boolean
}

interface TeamWaitWaiter {
  kinds?: Set<TeamWaitEventKind>
  taskId?: string
  matched: TeamWaitEvent[]
  startedAt: number
  resolve: (result: TeamWaitResult) => void
  timer?: ReturnType<typeof setTimeout>
  signal?: AbortSignal
  onAbort?: () => void
  settled: boolean
  /** sinceSeq predated the retained ring (old events were evicted). */
  evicted: boolean
}

/** Per-root wait-event ring + active waiters (lazily created by the first
 *  waitForTeam call). Never held under a store lock. */
interface TeamWaitState {
  seq: number
  events: TeamWaitEvent[]
  waiters: Set<TeamWaitWaiter>
  /** Slim baseline of the previous snapshot: message bodies are dropped (the
   *  highest message seq lives in `lastMessageSeq`) so an idle root's wait
   *  state does not retain up to 500 message bodies for the process lifetime. */
  lastSnapshot?: TeamSnapshot
  lastMessageSeq: number
}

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

const DEFAULT_POLL_MS = 2_000
const DEFAULT_STALE_SCAN_MS = 60_000

/** Canonical-path equality: Windows paths are case-insensitive, so a
 *  hand-edited store entry differing only in case still matches its realpath. */
function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function taskIsBlocked(task: TeamTask, tasks: readonly TeamTask[]): boolean {
  return teamTaskOpenBlockers(task, tasks).length > 0
}

function dependenciesCauseCycle(tasks: readonly TeamTask[], taskId: string, blockedBy: readonly string[]): boolean {
  const graph = new Map<string, readonly string[]>()
  for (const task of tasks) {
    if (task.deletedAt === undefined) graph.set(task.id, task.blockedBy)
  }
  graph.set(taskId, blockedBy)
  const visiting = new Set<string>()
  const done = new Set<string>()
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true
    if (done.has(id)) return false
    visiting.add(id)
    for (const dep of graph.get(id) ?? []) {
      if (visit(dep)) return true
    }
    visiting.delete(id)
    done.add(id)
    return false
  }
  return visit(taskId)
}

export class TeamService {
  private readonly store: TeamStore
  private readonly host: TeamHost
  private readonly pollMs: number
  private readonly staleScanMs: number
  private readonly staleAfterMs: number
  private readonly subs = new Map<string, Set<AsyncSubscription<TeamSnapshot>>>()
  private readonly memberOps = new Map<string, Promise<unknown>>()
  /** Per-target serialization for team delivery decisions and flushes. Lock
   *  order: deliveryOps -> SessionManager opLock (never the reverse). Cleanup
   *  paths (discardPendingForSession) mutate the inbox synchronously without
   *  taking deliveryOps so they cannot deadlock with opLock holders. */
  private readonly deliveryOps = new Map<string, Promise<unknown>>()
  private readonly pendingDeliveries = new Map<string, PendingTeamDelivery[]>()
  /** Bumped whenever a target's inbox is discarded; in-flight delivery work
   *  checks it before pushing/marking so a stale op cannot resurrect items. */
  private readonly deliveryEpochs = new Map<string, number>()
  /** Bumped when a whole root is removed (removeTeam); buffered appends check
   *  it so an in-flight delivery for a removed team cannot resurrect. */
  private readonly rootEpochs = new Map<string, number>()
  /** Member sessions that already sent a team message to the lead during the
   *  current turn, mapped to their rootId (for root-scoped cleanup). */
  private readonly memberReportedToLead = new Map<string, string>()
  /** Last observed team settings per root, so the synchronous tool/policy
   *  context can render an accurate mode without blocking on disk. Refreshed
   *  by every store read/mutation and `primeTeam`. */
  private readonly settings = new Map<string, TeamSettingsCache>()
  /** Per-root wait-event rings and active waiters (Phase C-1). */
  private readonly waitStates = new Map<string, TeamWaitState>()
  /** Roots whose persisted `staleReminders` is on (drives the stale timer). */
  private readonly staleRoots = new Set<string>()
  /** Per-root dedupe keys `${taskId}:${revision}:${reason}` already reminded. */
  private readonly staleReminded = new Map<string, Set<string>>()
  private staleTimer: ReturnType<typeof setInterval> | null = null
  /** Roots currently migrating (/clear) or just torn down (disband / root
   *  delete). In-flight writers for a retired root must not resurrect its
   *  TeamStore file (TeamStore.mutate would create a fresh record); the id
   *  becomes writable again when it is the target of a transfer or Team mode
   *  is re-enabled (`ensureTeam`). */
  private readonly retiredRoots = new Set<string>()
  /** Roots whose members are being cascade-deleted (disband / lead delete):
   *  board progression (auto-claim) is suspended for the duration. */
  private readonly teardownRoots = new Set<string>()
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private pollRunning = false
  /** Set by dispose(); an in-flight buffered append checks it so it cannot
   *  resurrect an inbox after the service was torn down. */
  private disposed = false

  constructor(opts: TeamServiceOptions) {
    this.store = opts.store
    this.host = opts.host
    this.pollMs = opts.pollMs ?? DEFAULT_POLL_MS
    this.staleScanMs = opts.staleScanMs ?? DEFAULT_STALE_SCAN_MS
    this.staleAfterMs = opts.staleAfterMs ?? TEAM_STALE_AFTER_MS
  }

  // ── store helpers / error mapping ────────────────────────────────

  private mapStoreError(err: unknown): Error {
    if (err instanceof TeamError) return err
    if (err instanceof TeamStoreCorruptError) {
      return new TeamError('TEAM_STORE_CORRUPT', err.message, 409)
    }
    if (err instanceof TeamStoreLockedError) {
      return new TeamError('TEAM_STORE_BUSY', err.message, 409)
    }
    return err instanceof Error ? err : new Error(String(err))
  }

  private noteSettings(rootId: string, record: TeamRecord | null): void {
    const next: TeamSettingsCache = {
      writeScopesMode: normalizeTeamWriteScopesMode(record?.writeScopesMode),
      autoClaim: record?.autoClaim === true,
      staleReminders: record?.staleReminders === true,
    }
    this.settings.set(rootId, next)
    if (next.staleReminders) {
      this.staleRoots.add(rootId)
      this.ensureStaleTimer()
    } else {
      this.staleRoots.delete(rootId)
      // Turning reminders off resets the in-process dedupe so a later re-enable
      // reminds again about still-stale tasks.
      this.staleReminded.delete(rootId)
      this.stopStaleTimerIfIdle()
    }
  }

  /** Cached team writeScopes mode for synchronous tool/policy rendering.
   *  Defaults to advisory before the store has been read. */
  writeScopesModeOf(rootId: string): TeamWriteScopesMode {
    return this.settingsOf(rootId).writeScopesMode
  }

  /** Cached team settings for synchronous tool/policy rendering (defaults:
   *  advisory, auto-claim off, stale reminders off). */
  settingsOf(rootId: string): TeamSettingsCache {
    return this.settings.get(rootId) ?? { writeScopesMode: 'advisory', autoClaim: false, staleReminders: false }
  }

  private ensureStaleTimer(): void {
    if (this.disposed || this.staleTimer || this.staleRoots.size === 0) return
    this.staleTimer = setInterval(() => {
      void this.scanStale().catch((err) => {
        log.warn(`[team] stale scan failed: ${errorMessage(err)}`)
      })
    }, this.staleScanMs)
    this.staleTimer.unref?.()
  }

  private stopStaleTimerIfIdle(): void {
    if (this.staleTimer && this.staleRoots.size === 0) {
      clearInterval(this.staleTimer)
      this.staleTimer = null
    }
  }

  /** Stop stale scanning for a root (disabled team / unreadable store) until a
   *  later successful read re-notes the settings; the dedupe set is kept so a
   *  transient error cannot produce a duplicate reminder. */
  private untrackStaleRoot(rootId: string): void {
    this.staleRoots.delete(rootId)
    this.stopStaleTimerIfIdle()
  }

  /** Load the persisted writeScopes mode into the synchronous cache. Called
   *  when a team session resumes so the first turn's policy is accurate even
   *  if the Team page was never opened on this host. Best-effort: a corrupt or
   *  busy store keeps the advisory default and logs. */
  async primeTeam(rootId: string): Promise<void> {
    try {
      this.noteSettings(rootId, await this.store.read(rootId))
    } catch (err) {
      log.warn(`[team ${rootId}] priming team mode failed: ${errorMessage(err)}`)
    }
  }

  private async readRecord(rootId: string): Promise<TeamRecord | null> {
    try {
      const record = await this.store.read(rootId)
      this.noteSettings(rootId, record)
      return record
    } catch (err) {
      throw this.mapStoreError(err)
    }
  }

  private assertRootWritable(rootId: string): void {
    if (this.retiredRoots.has(rootId)) {
      throw new TeamError('TEAM_DISABLED', `team ${rootId} is transitioning or was disbanded`, 409)
    }
  }

  private async mutateRecord<T>(rootId: string, mutator: (draft: TeamRecord) => T): Promise<T> {
    this.assertRootWritable(rootId)
    try {
      const { result, record } = await this.store.mutate(rootId, mutator)
      this.noteSettings(rootId, record)
      return result
    } catch (err) {
      throw this.mapStoreError(err)
    }
  }

  /** Serialize member-roster and root-lifecycle operations (spawn,
   *  initial-task delivery, delete cascade) per root: uniqueness and the
   *  member cap are checked against the session store outside TeamStore. */
  runExclusive<T>(rootId: string, fn: () => Promise<T>): Promise<T> {
    return runKeyed(this.memberOps, rootId, fn)
  }

  /** Run a root teardown section (disband member cascade / lead delete
   *  cascade) during which board progression is suspended: released tasks
   *  must not be auto-claimed for teammates that are themselves about to be
   *  deleted. Nesting is safe (the flag clears when the outermost section
   *  ends) and `removeTeam`/`dispose` also clear it. */
  async runTeardown<T>(rootId: string, fn: () => Promise<T>): Promise<T> {
    const wasTearingDown = this.teardownRoots.has(rootId)
    this.teardownRoots.add(rootId)
    try {
      return await fn()
    } finally {
      if (!wasTearingDown) this.teardownRoots.delete(rootId)
    }
  }

  // ── snapshots / subscriptions ────────────────────────────────────

  private emptySnapshot(rootId: string, enabled: boolean, failure?: string): TeamSnapshot {
    return {
      rootId,
      rev: 0,
      enabled,
      writeScopesMode: 'advisory',
      autoClaim: false,
      staleReminders: false,
      tasks: [],
      messages: [],
      ...(failure !== undefined ? { failure } : {}),
    }
  }

  private async buildSnapshot(rootId: string): Promise<TeamSnapshot> {
    const enabled = this.host.isTeamEnabled(rootId)
    try {
      const record = await this.store.read(rootId)
      this.noteSettings(rootId, record)
      if (!record) return this.emptySnapshot(rootId, enabled)
      return {
        rootId,
        rev: record.rev,
        enabled,
        writeScopesMode: normalizeTeamWriteScopesMode(record.writeScopesMode),
        autoClaim: record.autoClaim === true,
        staleReminders: record.staleReminders === true,
        tasks: record.tasks.filter((t) => t.deletedAt === undefined),
        messages: record.messages,
        ...(record.shutdownRequests && record.shutdownRequests.length > 0
          ? { shutdownRequests: record.shutdownRequests }
          : {}),
        ...(record.permissionRequests && record.permissionRequests.length > 0
          ? { permissionRequests: record.permissionRequests }
          : {}),
      }
    } catch (err) {
      const message = this.mapStoreError(err).message
      return this.emptySnapshot(rootId, enabled, message)
    }
  }

  /** Snapshot addressed by any session id in the team (lead or member). A
   *  plain session without a team binding yields an empty, disabled snapshot
   *  addressed by its own id. */
  async snapshotForSession(sessionId: string): Promise<TeamSnapshot> {
    const state = this.host.sessionState(sessionId)
    if (!state) throw new TeamError('TEAM_SESSION_NOT_FOUND', `session ${sessionId} not found`, 404)
    const rootId = state.teamRootId ?? state.id
    return this.buildSnapshot(rootId)
  }

  async broadcastSnapshot(rootId: string): Promise<TeamSnapshot> {
    const snapshot = await this.buildSnapshot(rootId)
    this.pushSnapshot(rootId, snapshot)
    return snapshot
  }

  private pushSnapshot(rootId: string, snapshot: TeamSnapshot): void {
    // Derive wait events for every snapshot change even when this host has no
    // WS subscriber for the root: team_wait may be waiting without a Team page.
    this.recordSnapshotEvents(rootId, snapshot)
    const subs = this.subs.get(rootId)
    if (!subs) return
    for (const sub of [...subs]) {
      if (sub.closed) {
        subs.delete(sub)
        continue
      }
      sub.push(snapshot)
    }
    if (subs.size === 0) {
      this.subs.delete(rootId)
      this.stopPollerIfIdle()
    }
  }

  /** Roots that need the cross-host poller: any live WS subscription or any
   *  pending team_wait. */
  private hasPollingRoots(): boolean {
    if (this.subs.size > 0) return true
    for (const state of this.waitStates.values()) {
      if (state.waiters.size > 0) return true
    }
    return false
  }

  /** Start the cross-host poller once there is at least one subscription or
   *  active team_wait waiter. */
  private ensurePoller(): void {
    if (this.pollTimer || this.disposed || !this.hasPollingRoots()) return
    this.pollTimer = setInterval(() => {
      void this.pollOnce().catch((err) => {
        log.warn(`[team] cross-host snapshot poll failed: ${errorMessage(err)}`)
      })
    }, this.pollMs)
    this.pollTimer.unref?.()
  }

  private stopPollerIfIdle(): void {
    if (this.pollTimer && !this.hasPollingRoots()) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  /** Poll the subscribed / waiting roots once: when another host changed or
   *  deleted the on-disk team file, invalidate the store cache and push a
   *  fresh complete snapshot. Local mutations already update the cache
   *  revision, so their broadcasts are not duplicated here. Public for tests
   *  and host shutdown seams. */
  async pollOnce(): Promise<void> {
    if (this.pollRunning) return
    this.pollRunning = true
    try {
      const roots = new Set<string>(this.subs.keys())
      for (const [rootId, state] of this.waitStates) {
        if (state.waiters.size > 0) roots.add(rootId)
      }
      const stillWatched = (rootId: string): boolean =>
        this.subs.has(rootId) || (this.waitStates.get(rootId)?.waiters.size ?? 0) > 0
      for (const rootId of roots) {
        if (!stillWatched(rootId)) continue
        let probe: { changed: boolean; exists: boolean }
        try {
          probe = await this.store.refreshIfStale(rootId)
        } catch {
          // A stat/read probe failure still deserves a visible snapshot: let
          // buildSnapshot surface the failure/corrupt state below.
          probe = { changed: true, exists: true }
        }
        if (!probe.changed) continue
        if (!stillWatched(rootId)) continue
        if (!probe.exists) {
          // The team file was deleted by another host (root deletion).
          // Broadcast an empty snapshot and reset the cached mode to advisory;
          // a later recreated file re-seeds both.
          this.noteSettings(rootId, null)
          this.pushSnapshot(rootId, this.emptySnapshot(rootId, false))
          continue
        }
        // refreshIfStale already dropped the stale cache entry; buildSnapshot
        // now reloads from disk under the lock.
        const snapshot = await this.buildSnapshot(rootId)
        this.pushSnapshot(rootId, snapshot)
      }
    } finally {
      this.pollRunning = false
    }
  }

  // ── wait events / team_wait (Phase C-1) ──────────────────────────

  /** Record snapshot diffs into the root's wait ring. The first snapshot for a
   *  root only establishes the baseline (no events). */
  private recordSnapshotEvents(rootId: string, next: TeamSnapshot): void {
    const state = this.waitStates.get(rootId)
    if (!state) return
    if (state.lastSnapshot) {
      const drafts = diffTeamSnapshots(state.lastSnapshot, next, state.lastMessageSeq)
      if (drafts.length > 0) this.pushTeamEvents(rootId, drafts)
    }
    state.lastSnapshot = { ...next, messages: [] }
    state.lastMessageSeq = next.messages.reduce((max, message) => Math.max(max, message.seq), 0)
  }

  /** Append events to the root's bounded ring (seq starts at 1) and resolve
   *  every matching waiter with the newly appended slice. */
  private pushTeamEvents(rootId: string, drafts: readonly TeamBoardEventDraft[]): void {
    if (drafts.length === 0) return
    const state = this.waitStates.get(rootId)
    if (!state) return
    const at = Date.now()
    const appended: TeamWaitEvent[] = drafts.map((draft) => ({ ...draft, seq: ++state.seq, at }))
    state.events.push(...appended)
    if (state.events.length > TEAM_WAIT_RING_MAX) {
      state.events.splice(0, state.events.length - TEAM_WAIT_RING_MAX)
    }
    for (const waiter of [...state.waiters]) {
      if (waiter.settled) continue
      const matched = appended.filter((event) => this.waitFilterMatches(waiter, event))
      if (matched.length === 0) continue
      waiter.matched.push(...matched)
      this.finishWaiter(waiter, state, 'event')
    }
  }

  private waitFilterMatches(
    filter: { kinds?: Set<TeamWaitEventKind>; taskId?: string },
    event: TeamWaitEvent,
  ): boolean {
    if (filter.kinds && !filter.kinds.has(event.kind)) return false
    if (filter.taskId !== undefined && event.taskId !== filter.taskId) return false
    return true
  }

  private finishWaiter(waiter: TeamWaitWaiter, state: TeamWaitState, status: 'event' | 'timeout' | 'aborted'): void {
    if (waiter.settled) return
    waiter.settled = true
    if (waiter.timer) clearTimeout(waiter.timer)
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort)
    state.waiters.delete(waiter)
    const elapsedMs = Math.max(0, Date.now() - waiter.startedAt)
    if (status === 'event') {
      const slice = waiter.matched.slice(0, TEAM_WAIT_RETURN_MAX)
      const last = slice[slice.length - 1]!
      waiter.resolve({
        status: 'event',
        elapsedMs,
        seq: last.seq,
        events: slice,
        truncated: waiter.evicted || waiter.matched.length > slice.length,
      })
    } else {
      waiter.resolve({ status, elapsedMs, seq: state.seq, events: [], truncated: waiter.evicted })
    }
    if (state.waiters.size === 0) this.stopPollerIfIdle()
  }

  private normalizeWaitInput(input: TeamWaitInput): {
    timeoutMs: number
    sinceSeq?: number
    kinds?: Set<TeamWaitEventKind>
    taskId?: string
  } {
    const raw = (input ?? {}) as TeamWaitInput
    let timeoutMs = TEAM_WAIT_TIMEOUT_DEFAULT_MS
    if (raw.timeoutMs !== undefined) {
      if (
        typeof raw.timeoutMs !== 'number'
        || !Number.isInteger(raw.timeoutMs)
        || raw.timeoutMs < 0
        || raw.timeoutMs > TEAM_WAIT_TIMEOUT_MAX_MS
      ) {
        throw new TeamError(
          'TEAM_WAIT_INVALID',
          `timeoutMs must be an integer between 0 and ${TEAM_WAIT_TIMEOUT_MAX_MS}`,
          400,
        )
      }
      timeoutMs = raw.timeoutMs
    }
    let sinceSeq: number | undefined
    if (raw.sinceSeq !== undefined) {
      if (typeof raw.sinceSeq !== 'number' || !Number.isInteger(raw.sinceSeq) || raw.sinceSeq < 0) {
        throw new TeamError('TEAM_WAIT_INVALID', 'sinceSeq must be a non-negative integer', 400)
      }
      sinceSeq = raw.sinceSeq
    }
    let kinds: Set<TeamWaitEventKind> | undefined
    if (raw.kinds !== undefined) {
      if (!Array.isArray(raw.kinds) || raw.kinds.some((kind) => !isTeamWaitEventKind(kind))) {
        throw new TeamError('TEAM_WAIT_INVALID', 'kinds contains an unknown team wait event kind', 400)
      }
      kinds = new Set(raw.kinds)
    }
    let taskId: string | undefined
    if (raw.taskId !== undefined) {
      if (typeof raw.taskId !== 'string' || !raw.taskId.trim()) {
        throw new TeamError('TEAM_WAIT_INVALID', 'taskId must be a non-empty string', 400)
      }
      taskId = raw.taskId.trim()
    }
    return {
      timeoutMs,
      ...(sinceSeq !== undefined ? { sinceSeq } : {}),
      ...(kinds ? { kinds } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
    }
  }

  /** Lead-only: wait for the next team event (task change, message, shutdown
   *  response, member settle, approval, stale reminder, settings) or timeout.
   *  Reads the store once up front to surface corrupt/busy, then never holds
   *  a lock while waiting. */
  async waitForTeam(callerId: string, input: TeamWaitInput, signal?: AbortSignal): Promise<TeamWaitResult> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    const normalized = this.normalizeWaitInput(input)
    const startedAt = Date.now()
    const record = await this.readRecord(actor.rootId)
    let state = this.waitStates.get(actor.rootId)
    if (!state) {
      state = { seq: 0, events: [], waiters: new Set(), lastMessageSeq: 0 }
      this.waitStates.set(actor.rootId, state)
      const baseline = await this.buildSnapshot(actor.rootId)
      state.lastSnapshot = { ...baseline, messages: [] }
      state.lastMessageSeq = baseline.messages.reduce((max, message) => Math.max(max, message.seq), 0)
    }
    const oldestSeq = state.events.length > 0 ? state.events[0]!.seq : state.seq + 1
    const evicted = normalized.sinceSeq !== undefined && normalized.sinceSeq < oldestSeq - 1
    if (!record) {
      // No team file yet: nothing can be produced; return the empty timeout
      // shape immediately instead of hanging.
      return { status: 'timeout', elapsedMs: Date.now() - startedAt, seq: state.seq, events: [], truncated: evicted }
    }
    if (normalized.sinceSeq !== undefined) {
      const since = normalized.sinceSeq > state.seq ? state.seq : normalized.sinceSeq
      const matches = state.events.filter(
        (event) => event.seq > since && this.waitFilterMatches(normalized, event),
      )
      if (matches.length > 0) {
        const slice = matches.slice(0, TEAM_WAIT_RETURN_MAX)
        return {
          status: 'event',
          elapsedMs: Date.now() - startedAt,
          seq: slice[slice.length - 1]!.seq,
          events: slice,
          truncated: evicted || matches.length > slice.length,
        }
      }
    }
    if (signal?.aborted) {
      return { status: 'aborted', elapsedMs: Date.now() - startedAt, seq: state.seq, events: [], truncated: evicted }
    }
    if (normalized.timeoutMs === 0) {
      return { status: 'timeout', elapsedMs: Date.now() - startedAt, seq: state.seq, events: [], truncated: evicted }
    }
    const waitState = state
    return new Promise<TeamWaitResult>((resolve) => {
      const waiter: TeamWaitWaiter = {
        ...(normalized.kinds ? { kinds: normalized.kinds } : {}),
        ...(normalized.taskId !== undefined ? { taskId: normalized.taskId } : {}),
        matched: [],
        startedAt,
        resolve,
        settled: false,
        evicted,
      }
      waitState.waiters.add(waiter)
      this.ensurePoller()
      if (signal) {
        waiter.signal = signal
        waiter.onAbort = () => this.finishWaiter(waiter, waitState, 'aborted')
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      waiter.timer = setTimeout(() => this.finishWaiter(waiter, waitState, 'timeout'), normalized.timeoutMs)
      waiter.timer.unref?.()
    })
  }

  // ── stale scan / reminders (Phase C-1) ───────────────────────────

  /** Scan one root (or every root with staleReminders on): derive stale tasks,
   *  send ONE deduped board notice per newly-stale episode and push stale
   *  wait events. Never throws. */
  async scanStale(rootId?: string): Promise<void> {
    const roots = rootId !== undefined ? [rootId] : [...this.staleRoots]
    for (const root of roots) {
      try {
        if (!this.host.isTeamEnabled(root)) {
          // Disabled teams are paused/archived: stop tracking until a later
          // successful read re-notes the settings (no idle timer spin). The
          // dedupe set survives so re-enabling does not re-remind the same
          // revision.
          this.untrackStaleRoot(root)
          continue
        }
        let record: TeamRecord | null
        try {
          record = await this.readRecord(root)
        } catch (err) {
          log.warn(`[team ${root}] stale scan skipped (store error): ${errorMessage(err)}`)
          // Drop tracking until a later successful read re-notes the settings
          // (a corrupt/removed file must not keep the timer spinning), keeping
          // the dedupe set so a transient read error cannot re-notify.
          this.untrackStaleRoot(root)
          continue
        }
        if (!record || record.staleReminders !== true) continue
        const members = this.host.listMembers(root)
        const activeByMemberId = new Map<string, boolean>()
        for (const member of members) {
          const state = this.host.sessionState(member.id)
          activeByMemberId.set(member.id, state ? isTeamMemberActiveForStale(state) : false)
        }
        const membersByName = new Map(members.map((member) => [member.name, member] as const))
        const now = Date.now()
        const previous = this.staleReminded.get(root) ?? new Set<string>()
        const nextKeys = new Set<string>()
        const newlyStale: TeamStaleNoticeItem[] = []
        for (const task of record.tasks) {
          if (task.deletedAt !== undefined) continue
          let ownerActive = false
          if (task.owner !== undefined && task.owner !== TEAM_LEAD_NAME) {
            const member = membersByName.get(task.owner)
            ownerActive = member ? (activeByMemberId.get(member.id) ?? false) : false
          }
          const stale = deriveTeamTaskStale(task, ownerActive, now, this.staleAfterMs)
          if (!stale) continue
          const key = `${task.id}:${task.revision}:${stale.reason}`
          nextKeys.add(key)
          if (!previous.has(key)) newlyStale.push({ task, stale })
        }
        // Rebuild the dedupe set: keys for no-longer-stale tasks drop out and
        // a task revision change naturally yields a fresh key. Only tasks the
        // lead actually received a reminder for are recorded, so a transient
        // non-delivery retries on the next scan.
        const stillReminded = new Set<string>()
        for (const key of nextKeys) if (previous.has(key)) stillReminded.add(key)
        if (newlyStale.length === 0) {
          this.staleReminded.set(root, stillReminded)
          continue
        }
        const leadState = this.host.sessionState(root)
        const leadCanReceive = leadState !== undefined
          && leadState.terminated !== true
          && leadState.slept !== true
          && leadState.hostedElsewhere !== true
        if (!leadCanReceive) {
          // No reminder can reach the lead right now (asleep / ended / held by
          // another host): keep the tasks unnotified and retry on a later scan.
          this.staleReminded.set(root, stillReminded)
          continue
        }
        const text = formatTeamStaleTasksNoticeText(newlyStale)
        let delivered = false
        try {
          const result = await this.deliverAndRecord(root, {
            targetId: root,
            targetName: TEAM_LEAD_NAME,
            kind: 'notice',
            from: TEAM_BOARD_NAME,
            text,
            messageText: text,
          })
          delivered = result.ok
        } catch (err) {
          log.warn(`[team ${root}] stale reminder delivery failed: ${errorMessage(err)}`)
        }
        if (delivered) {
          for (const key of nextKeys) {
            if (!previous.has(key)) stillReminded.add(key)
          }
          this.pushTeamEvents(
            root,
            newlyStale.map(({ task, stale }) => ({
              kind: 'stale' as const,
              taskId: task.id,
              summary: `task "${task.subject}" (${task.id}) is stale (${stale.reason})`,
            })),
          )
        }
        this.staleReminded.set(root, stillReminded)
      } catch (err) {
        log.warn(`[team ${root}] stale scan failed: ${errorMessage(err)}`)
      }
    }
  }

  /** Stop the cross-host poller and end every live subscription. Called from
   *  SessionManager.shutdown(); subscriptions end so their async iterators
   *  resolve instead of hanging during teardown. */
  dispose(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.staleTimer) {
      clearInterval(this.staleTimer)
      this.staleTimer = null
    }
    for (const subs of this.subs.values()) {
      for (const sub of subs) sub.end()
    }
    this.subs.clear()
    for (const [rootId, state] of [...this.waitStates]) {
      for (const waiter of [...state.waiters]) this.finishWaiter(waiter, state, 'aborted')
      this.waitStates.delete(rootId)
    }
    this.staleRoots.clear()
    this.staleReminded.clear()
    this.teardownRoots.clear()
    this.settings.clear()
    if (this.pendingDeliveries.size > 0) {
      const count = [...this.pendingDeliveries.values()].reduce((sum, items) => sum + items.length, 0)
      log.warn(`[team] dispose dropped ${count} queued delivery item(s) from ${this.pendingDeliveries.size} inbox(es)`)
    }
    this.pendingDeliveries.clear()
    // Keep the epochs monotonic and mark the service disposed: an in-flight
    // buffered append must still fail its epoch/disposed check after dispose
    // rather than resurrecting an inbox.
    this.disposed = true
    this.memberReportedToLead.clear()
  }

  private dropSub(rootId: string, set: Set<AsyncSubscription<TeamSnapshot>>, sub: AsyncSubscription<TeamSnapshot>): void {
    set.delete(sub)
    if (set.size === 0 && this.subs.get(rootId) === set) this.subs.delete(rootId)
    this.stopPollerIfIdle()
  }

  /** Subscribe a WS connection to one team's snapshot stream. The returned
   *  iterable carries every subsequent complete snapshot; the initial
   *  snapshot is returned alongside so the caller seeds it before pumping. */
  async subscribe(rootId: string): Promise<{
    iterable: AsyncIterable<TeamSnapshot>
    snapshot: TeamSnapshot
    unsubscribe: () => void
  }> {
    let subs = this.subs.get(rootId)
    if (!subs) {
      subs = new Set()
      this.subs.set(rootId, subs)
    }
    const set = subs
    const sub: AsyncSubscription<TeamSnapshot> = createAsyncSubscription<TeamSnapshot>(() => {
      this.dropSub(rootId, set, sub)
    })
    set.add(sub)
    const snapshot = await this.buildSnapshot(rootId)
    if (set.size > 0) this.ensurePoller()
    return {
      iterable: sub.iterable,
      snapshot,
      unsubscribe: () => {
        sub.end()
        this.dropSub(rootId, set, sub)
      },
    }
  }

  /** Ensure the team file exists (called when Team mode is enabled). */
  async ensureTeam(rootId: string): Promise<void> {
    try {
      const record = await this.store.ensure(rootId)
      // Re-enabling Team mode on a disbanded/torn-down root starts a fresh
      // team; an in-flight write for the old incarnation must not stay blocked.
      this.retiredRoots.delete(rootId)
      this.noteSettings(rootId, record)
    } catch (err) {
      throw this.mapStoreError(err)
    }
  }

  /** Bump the store revision for a session-level Team mode change so snapshot
   *  `rev` stays monotonic across mode toggles as well as stored mutations. */
  async touchTeam(rootId: string): Promise<void> {
    this.assertRootWritable(rootId)
    try {
      const { record } = await this.store.mutate(rootId, () => {})
      this.noteSettings(rootId, record)
    } catch (err) {
      throw this.mapStoreError(err)
    }
  }

  /** Drop the team store and end every live snapshot subscription (root
   *  deletion cascade). */
  async removeTeam(rootId: string): Promise<void> {
    // Retire before tearing down so in-flight settle notices / tool writes
    // cannot recreate the file we are about to delete.
    this.retiredRoots.add(rootId)
    this.dropPendingForRoot(rootId, 'team removed')
    const subs = this.subs.get(rootId)
    if (subs) {
      this.subs.delete(rootId)
      for (const sub of subs) sub.end()
    }
    this.stopPollerIfIdle()
    const waitState = this.waitStates.get(rootId)
    if (waitState) {
      for (const waiter of [...waitState.waiters]) this.finishWaiter(waiter, waitState, 'aborted')
      this.waitStates.delete(rootId)
    }
    this.settings.delete(rootId)
    this.staleRoots.delete(rootId)
    this.staleReminded.delete(rootId)
    this.teardownRoots.delete(rootId)
    this.stopStaleTimerIfIdle()
    try {
      await this.store.delete(rootId)
    } catch (err) {
      throw this.mapStoreError(err)
    }
  }

  /** User/lead-only team settings write: partial patch over writeScopesMode /
   *  autoClaim / staleReminders. Every field is optional, at least one must be
   *  present, and values are validated (TEAM_SETTINGS_INVALID 400). Bumps the
   *  store revision and broadcasts the new snapshot. */
  async updateSettings(callerId: string, patch: unknown): Promise<TeamSnapshot> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new TeamError('TEAM_SETTINGS_INVALID', 'settings patch must be an object', 400)
    }
    const raw = patch as Record<string, unknown>
    const allowed = new Set(['writeScopesMode', 'autoClaim', 'staleReminders'])
    for (const key of Object.keys(raw)) {
      if (!allowed.has(key)) {
        throw new TeamError('TEAM_SETTINGS_INVALID', `unknown team setting: ${key}`, 400)
      }
    }
    const next: TeamSettingsPatch = {}
    if (raw.writeScopesMode !== undefined) {
      if (!isTeamWriteScopesMode(raw.writeScopesMode)) {
        throw new TeamError('TEAM_SETTINGS_INVALID', 'writeScopesMode must be "advisory" or "enforced"', 400)
      }
      next.writeScopesMode = raw.writeScopesMode
    }
    if (raw.autoClaim !== undefined) {
      if (typeof raw.autoClaim !== 'boolean') {
        throw new TeamError('TEAM_SETTINGS_INVALID', 'autoClaim must be a boolean', 400)
      }
      next.autoClaim = raw.autoClaim
    }
    if (raw.staleReminders !== undefined) {
      if (typeof raw.staleReminders !== 'boolean') {
        throw new TeamError('TEAM_SETTINGS_INVALID', 'staleReminders must be a boolean', 400)
      }
      next.staleReminders = raw.staleReminders
    }
    if (Object.keys(next).length === 0) {
      throw new TeamError('TEAM_SETTINGS_INVALID', 'settings patch must include at least one setting', 400)
    }
    await this.mutateRecord(actor.rootId, (draft) => {
      if (next.writeScopesMode !== undefined) draft.writeScopesMode = next.writeScopesMode
      if (next.autoClaim !== undefined) draft.autoClaim = next.autoClaim
      if (next.staleReminders !== undefined) draft.staleReminders = next.staleReminders
    })
    return this.broadcastSnapshot(actor.rootId)
  }

  // ── writeScopes enforcement (4B) ─────────────────────────────────

  /** Guard called by native Write/Edit/NotebookEdit AFTER the tool resolved
   *  and validated its final target path. Returns null when allowed, or a
   *  model-visible denial message. Only teammate sessions in an enabled team
   *  with `writeScopesMode: 'enforced'` are checked; the lead is unrestricted
   *  and Bash/PowerShell/MCP/other tools never reach this guard. Scopes
   *  resolve relative to the member's base cwd (worktree root when isolated),
   *  never the live cwd after EnterWorktree. Store failures fail open (advisory
   *  behavior) and log: this is a collaboration guardrail, not a security
   *  boundary. */
  async checkWriteScope(callerId: string, targetPath: string): Promise<string | null> {
    let actor: TeamActor
    try {
      actor = this.resolveActor(callerId)
    } catch (err) {
      if (err instanceof TeamError) return null
      throw err
    }
    if (!actor.enabled || actor.role !== 'member') return null
    let record: TeamRecord | null
    try {
      record = await this.store.read(actor.rootId)
      this.noteSettings(actor.rootId, record)
    } catch (err) {
      log.warn(`[team ${actor.rootId}] writeScopes check skipped (store error): ${errorMessage(err)}`)
      return null
    }
    if (!record || normalizeTeamWriteScopesMode(record.writeScopesMode) !== 'enforced') return null
    const state = this.host.sessionState(callerId)
    const baseCwd = state?.baseCwd
    if (!baseCwd) {
      return `Write blocked by team writeScopes enforcement: teammate "${actor.name}" has no base working directory.`
    }
    const stripNamespace = (value: string): string =>
      process.platform === 'win32' && value.startsWith('\\\\?\\') ? value.slice(4) : value
    const baseRoot = stripNamespace(await fs.realpath(baseCwd))
    const caseInsensitive = process.platform === 'win32'
    const target = stripNamespace(resolve(targetPath))
    const relRaw = relative(caseInsensitive ? baseRoot.toLowerCase() : baseRoot, caseInsensitive ? target.toLowerCase() : target)
      .replace(/\\/g, '/')
    if (relRaw === '' || relRaw === '..' || relRaw.startsWith('../') || isAbsolute(relRaw)) {
      return `Write blocked by team writeScopes enforcement: the target is outside teammate "${actor.name}"'s base directory.`
    }
    const rel = caseInsensitive ? relRaw.toLowerCase() : relRaw
    const active = record.tasks.filter(
      (task) => task.deletedAt === undefined && task.status === 'in_progress' && task.owner === actor.name,
    )
    const scoped = active.filter((task) => task.writeScopes.length > 0)
    if (scoped.length === 0) {
      return `Write blocked by team writeScopes enforcement: claim an in_progress team task with non-empty writeScopes covering "${relRaw}" before writing files.`
    }
    for (const task of scoped) {
      for (const scope of task.writeScopes) {
        if (teamWriteScopeMatches(scope, rel, { caseInsensitive })) return null
      }
    }
    const allowed = [...new Set(scoped.flatMap((task) => task.writeScopes))]
    const prefix = allowed.slice(0, 12).join(', ') + (allowed.length > 12 ? ', …' : '')
    return `Write blocked by team writeScopes enforcement: "${relRaw}" is not covered by any in_progress task you own (allowed scopes: ${prefix}).`
  }

  // ── actors / membership ──────────────────────────────────────────

  private resolveActor(sessionId: string): TeamActor {
    const state = this.host.sessionState(sessionId)
    if (!state) throw new TeamError('TEAM_SESSION_NOT_FOUND', `session ${sessionId} not found`, 404)
    if (state.teamRootId && state.teamRootId !== state.id) {
      return {
        sessionId,
        rootId: state.teamRootId,
        name: state.teamName ?? '',
        role: 'member',
        enabled: this.host.isTeamEnabled(state.teamRootId),
      }
    }
    if (state.teamRootId === state.id) {
      return {
        sessionId,
        rootId: state.id,
        name: TEAM_LEAD_NAME,
        role: 'lead',
        enabled: this.host.isTeamEnabled(state.id),
      }
    }
    throw new TeamError('TEAM_DISABLED', 'session is not part of a team', 409)
  }

  private requireEnabledActor(sessionId: string): TeamActor {
    const actor = this.resolveActor(sessionId)
    if (!actor.enabled) throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
    if (this.retiredRoots.has(actor.rootId)) {
      throw new TeamError('TEAM_DISABLED', 'team is transitioning; retry shortly', 409)
    }
    if (actor.role === 'member' && !actor.name) {
      throw new TeamError('TEAM_DISABLED', 'team membership is invalid', 409)
    }
    return actor
  }

  private requireLead(actor: TeamActor): void {
    if (actor.role !== 'lead') {
      throw new TeamError('TEAM_LEAD_REQUIRED', 'only the lead can perform this action', 403)
    }
  }

  private assertKnownMember(rootId: string, name: string): void {
    if (name === TEAM_LEAD_NAME) return
    const members = this.host.listMembers(rootId)
    if (!members.some((m) => m.name === name)) {
      throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${name}" not found`, 404)
    }
  }

  private resolveTarget(actor: TeamActor, rawTo: string): { name: string; sessionId: string } {
    const to = typeof rawTo === 'string' ? rawTo.trim() : ''
    if (!to) throw new TeamError('TEAM_MEMBER_NOT_FOUND', 'target teammate name is required', 400)
    if (to === TEAM_LEAD_NAME) return { name: TEAM_LEAD_NAME, sessionId: actor.rootId }
    const member = this.host.listMembers(actor.rootId).find((m) => m.name === to)
    if (!member) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${to}" not found`, 404)
    return { name: member.name, sessionId: member.id }
  }

  /** Validate a lifecycle target name: teammates only, never the lead (which
   *  includes the lead caller itself). */
  private normalizeMemberTargetName(raw: unknown): string {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (!name) throw new TeamError('TEAM_MEMBER_NOT_FOUND', 'member name is required', 400)
    if (name === TEAM_LEAD_NAME) {
      throw new TeamError('TEAM_NAME_INVALID', 'member must name a teammate in this team, not the lead', 400)
    }
    return name
  }

  /** Resolve a teammate binding by name in this root's roster AND verify its
   *  session state still carries the same binding (never the lead, never a
   *  session from another team). */
  private requireTeamMember(rootId: string, name: string): TeamMemberBinding {
    const member = this.host.listMembers(rootId).find((m) => m.name === name)
    if (!member) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${name}" not found`, 404)
    const state = this.host.sessionState(member.id)
    if (!state || state.id === rootId || state.teamRootId !== rootId || state.teamName !== name) {
      throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${name}" not found`, 404)
    }
    return member
  }

  /** Latest active (pending/approved) shutdown request per member id. New
   *  requests supersede a member's active one, so at most one entry per member;
   *  the later `requestedAt` wins defensively against a hand-edited record. */
  private activeShutdownsByMember(
    record: TeamRecord | null,
  ): Map<string, { requestId: string; state: TeamShutdownRequestState }> {
    const latest = new Map<string, { requestId: string; state: TeamShutdownRequestState; requestedAt: number }>()
    for (const request of record?.shutdownRequests ?? []) {
      if (request.state !== 'pending' && request.state !== 'approved') continue
      const existing = latest.get(request.memberId)
      if (existing && existing.requestedAt > request.requestedAt) continue
      latest.set(request.memberId, { requestId: request.id, state: request.state, requestedAt: request.requestedAt })
    }
    const out = new Map<string, { requestId: string; state: TeamShutdownRequestState }>()
    for (const [memberId, value] of latest) out.set(memberId, { requestId: value.requestId, state: value.state })
    return out
  }

  private memberAgent(
    name: string,
    sessionId: string,
    state: TeamHostSessionState,
    role: TeamRole,
    shutdown?: { requestId: string; state: TeamShutdownRequestState },
  ): TeamAgent {
    return {
      name,
      sessionId,
      role,
      phase: state.phase,
      live: state.running,
      ...(state.pendingPermissionCount !== undefined ? { pendingPermissionCount: state.pendingPermissionCount } : {}),
      ...(state.lastTurnSummary !== undefined ? { lastTurnSummary: state.lastTurnSummary } : {}),
      ...(state.worktreeBranch ? { branch: state.worktreeBranch } : {}),
      ...(state.worktreePath ? { worktree: state.worktreePath } : {}),
      ...(state.model !== undefined ? { model: state.model } : {}),
      ...(state.effortLevel !== undefined ? { effort: state.effortLevel } : {}),
      ...(state.permissionMode !== undefined ? { permissionMode: state.permissionMode } : {}),
      ...(state.agent !== undefined ? { agent: state.agent } : {}),
      ...(shutdown !== undefined ? { shutdown } : {}),
    }
  }

  /** Map a host lifecycle error into a model-visible TeamError: TeamError
   *  codes pass through, HttpError conflicts map to TEAM_MEMBER_NOT_IDLE
   *  (sleep on a busy member) or TEAM_TARGET_UNAVAILABLE with context. */
  private async runMemberHostOp(
    fn: () => Promise<void>,
    action: TeamMemberUpdateAction,
    name: string,
  ): Promise<void> {
    try {
      await fn()
    } catch (err) {
      if (err instanceof TeamError) throw err
      if (err instanceof HttpError) {
        if (action === 'sleep' && err.status === 409) {
          throw new TeamError(
            'TEAM_MEMBER_NOT_IDLE',
            `teammate "${name}" is not idle — wait for its work to finish, or stop an in-flight turn first`,
            409,
          )
        }
        throw new TeamError('TEAM_TARGET_UNAVAILABLE', `teammate "${name}" ${action} failed: ${err.message}`, 409)
      }
      throw err
    }
  }

  // ── agents / spawning ────────────────────────────────────────────

  async listAgents(callerId: string): Promise<TeamAgent[]> {
    const actor = this.requireEnabledActor(callerId)
    // Best-effort shutdown-request enrichment: an unreadable store just omits
    // the optional `shutdown` field (the roster still lists agents).
    let record: TeamRecord | null = null
    try {
      record = await this.store.read(actor.rootId)
      this.noteSettings(actor.rootId, record)
    } catch {
      record = null
    }
    const shutdowns = this.activeShutdownsByMember(record)
    const out: TeamAgent[] = []
    const root = this.host.sessionState(actor.rootId)
    if (root) out.push(this.memberAgent(TEAM_LEAD_NAME, actor.rootId, root, 'lead'))
    const members = [...this.host.listMembers(actor.rootId)].sort((a, b) => a.name.localeCompare(b.name))
    for (const member of members) {
      const state = this.host.sessionState(member.id)
      if (!state) continue
      out.push(this.memberAgent(member.name, member.id, state, 'member', shutdowns.get(member.id)))
    }
    return out
  }

  /** Lead-only: spawn an independent teammate session and optionally deliver
   *  the initial task as its first user message. The member is removed again
   *  if the initial delivery fails. */
  async spawnMember(callerId: string, input: TeamMemberSpawnInput): Promise<{ sessionId: string; name: string }> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!isValidTeamMemberName(name)) {
      throw new TeamError(
        'TEAM_NAME_INVALID',
        'teammate name must match ^[a-z][a-z0-9-]{0,31}$ and cannot be "lead"',
        400,
      )
    }
    const rawPrompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
    if (rawPrompt.length > TEAM_MESSAGE_TEXT_MAX) {
      throw new TeamError('TEAM_MESSAGE_TOO_LONG', `initial task exceeds ${TEAM_MESSAGE_TEXT_MAX} characters`, 400)
    }
    const isolation: TeamIsolationMode = input.isolation ?? 'shared'
    if (!isTeamIsolationMode(isolation)) {
      throw new TeamError('TEAM_ISOLATION_INVALID', 'isolation must be "shared" or "worktree"', 400)
    }
    const context = input.context
    if (context !== undefined && !isTeamSpawnContext(context)) {
      throw new TeamError('TEAM_MEMBER_CONFIG_INVALID', 'context must be "fresh" or "fork"', 400)
    }
    // Optional per-member composition overrides; the host resolves and
    // validates them (model list, reasoning level, agent preset, permission
    // mode) BEFORE creating the session or provisioning a worktree.
    const composition: TeamMemberComposition = {
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
    }
    return this.runExclusive(actor.rootId, async () => {
      if (!this.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      // Fail on a corrupt store BEFORE creating a session or delivering text.
      await this.readRecord(actor.rootId)
      const members = this.host.listMembers(actor.rootId)
      if (members.length >= TEAM_MAX_MEMBERS) {
        throw new TeamError('TEAM_MEMBER_LIMIT', `team already has ${TEAM_MAX_MEMBERS} teammates`, 409)
      }
      if (members.some((m) => m.name === name)) {
        throw new TeamError('TEAM_NAME_TAKEN', `teammate "${name}" already exists`, 409)
      }
      const { sessionId } = await this.host.createMember({
        rootId: actor.rootId,
        name,
        isolation,
        ...(context !== undefined ? { context } : {}),
        ...composition,
      })
      if (!rawPrompt) return { sessionId, name }
      try {
        const delivery = await this.deliverAndRecord(actor.rootId, {
          targetId: sessionId,
          targetName: name,
          text: formatTeamMessageText(actor.name, rawPrompt),
          messageText: rawPrompt,
          kind: 'message',
          from: actor.name,
        })
        if (!delivery.ok) {
          throw new TeamError(
            'TEAM_TARGET_UNAVAILABLE',
            `failed to deliver initial task to "${name}": ${delivery.error ?? 'unknown error'}`,
            409,
          )
        }
        return { sessionId, name }
      } catch (err) {
        try {
          await this.host.deleteMember(sessionId)
        } catch (rollbackErr) {
          log.warn(`[team ${actor.rootId}] rollback of teammate "${name}" failed: ${errorMessage(rollbackErr)}`)
        }
        throw err
      }
    })
  }

  // ── messages / notices ───────────────────────────────────────────

  /** Lead-only: rename a teammate. Validates the slug and uniqueness, rewrites
   *  every non-deleted task owner old→new (so authorization and owner filters
   *  stay consistent), asks the host to update the session binding/metadata,
   *  and broadcasts a fresh snapshot when task owners or shutdown request names
   *  changed. Historical messages keep their original sender/target strings. */
  async renameMember(callerId: string, memberId: string, rawName: string): Promise<{ sessionId: string; name: string }> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    const name = rawName.trim()
    if (!isValidTeamMemberName(name)) {
      throw new TeamError(
        'TEAM_NAME_INVALID',
        'teammate name must match ^[a-z][a-z0-9-]{0,31}$ and cannot be "lead"',
        400,
      )
    }
    const id = memberId.trim()
    const member = id ? this.host.sessionState(id) : undefined
    if (!member || member.id === actor.rootId || member.teamRootId !== actor.rootId || !member.teamName) {
      throw new TeamError('TEAM_MEMBER_NOT_FOUND', `teammate ${id || '(empty)'} not found in this team`, 404)
    }
    const oldName = member.teamName
    if (oldName === name) return { sessionId: id, name }
    await this.runExclusive(actor.rootId, () => this.renameMemberLocked(actor, id, oldName, name))
    return { sessionId: id, name }
  }

  /** Rename a teammate inside the root's exclusive section (shared by the REST
   *  rename route and `team_member_update` action "rename"). Re-validates the
   *  binding and uniqueness, renames the host session, then rewrites task
   *  owners and shutdown request member names in one record write; the host
   *  rename is compensated when the record write fails. */
  private async renameMemberLocked(actor: TeamActor, memberId: string, oldName: string, newName: string): Promise<void> {
    if (!this.host.isTeamEnabled(actor.rootId)) {
      throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
    }
    // Re-check the binding inside the exclusive section so a concurrent
    // delete/rename cannot leave task owners pointing at a name nobody has.
    const current = this.host.sessionState(memberId)
    if (!current || current.id === actor.rootId || current.teamRootId !== actor.rootId || current.teamName !== oldName) {
      throw new TeamError('TEAM_MEMBER_NOT_FOUND', `teammate ${memberId} not found in this team`, 404)
    }
    const members = this.host.listMembers(actor.rootId)
    if (members.some((m) => m.id !== memberId && m.name === newName)) {
      throw new TeamError('TEAM_NAME_TAKEN', `teammate "${newName}" already exists`, 409)
    }
    // Fail on a corrupt/busy store before touching the host session; the
    // host rename is compensated if the owner rewrite still fails.
    await this.readRecord(actor.rootId)
    await this.host.renameMember({ sessionId: memberId, name: newName })
    let changed = false
    try {
      await this.mutateRecord(actor.rootId, (draft) => {
        const now = Date.now()
        for (const task of draft.tasks) {
          if (task.deletedAt !== undefined || task.owner !== oldName) continue
          task.owner = newName
          task.revision += 1
          task.updatedAt = now
          changed = true
        }
        for (const request of draft.shutdownRequests ?? []) {
          if (request.memberId !== memberId || request.memberName === newName) continue
          request.memberName = newName
          changed = true
        }
        for (const request of draft.permissionRequests ?? []) {
          if (request.memberId !== memberId || request.memberName === newName) continue
          request.memberName = newName
          changed = true
        }
      })
    } catch (err) {
      try {
        await this.host.renameMember({ sessionId: memberId, name: oldName })
      } catch (rollbackErr) {
        log.warn(`[team ${actor.rootId}] rollback of teammate rename "${newName}" -> "${oldName}" failed: ${errorMessage(rollbackErr)}`)
      }
      throw err
    }
    if (changed) await this.broadcastSnapshot(actor.rootId)
  }

  /** Trimmed, bounded shutdown reason. Returns undefined when absent/blank for
   *  an optional field; non-string, blank-required or over-long input is
   *  TEAM_SHUTDOWN_INVALID. */
  private normalizeShutdownReason(raw: unknown, required: boolean): string | undefined {
    if (raw === undefined || raw === null) {
      if (required) throw new TeamError('TEAM_SHUTDOWN_INVALID', 'a reason is required', 400)
      return undefined
    }
    if (typeof raw !== 'string') throw new TeamError('TEAM_SHUTDOWN_INVALID', 'reason must be a string', 400)
    const value = raw.trim()
    if (value.length > TEAM_SHUTDOWN_REASON_MAX) {
      throw new TeamError('TEAM_SHUTDOWN_INVALID', `reason exceeds ${TEAM_SHUTDOWN_REASON_MAX} characters`, 400)
    }
    if (!value) {
      if (required) throw new TeamError('TEAM_SHUTDOWN_INVALID', 'a non-empty reason is required', 400)
      return undefined
    }
    return value
  }

  /** Cap the shutdown request array at TEAM_SHUTDOWN_REQUESTS_MAX, dropping the
   *  oldest rejected entries first and then the oldest entries overall. */
  private capShutdownRequests(list: TeamShutdownRequest[]): TeamShutdownRequest[] {
    const out = [...list]
    while (out.length > TEAM_SHUTDOWN_REQUESTS_MAX) {
      const rejectedIndex = out.findIndex((request) => request.state === 'rejected')
      if (rejectedIndex >= 0) {
        out.splice(rejectedIndex, 1)
        continue
      }
      let oldestIndex = 0
      for (let i = 1; i < out.length; i++) {
        if (out[i]!.requestedAt < out[oldestIndex]!.requestedAt) oldestIndex = i
      }
      out.splice(oldestIndex, 1)
    }
    return out
  }

  /** Best-effort record read: an unreadable store yields null instead of
   *  failing the caller (TeamAgent enrichment, post-sleep completion). */
  private async readRecordQuietly(rootId: string): Promise<TeamRecord | null> {
    try {
      const record = await this.store.read(rootId)
      this.noteSettings(rootId, record)
      return record
    } catch {
      return null
    }
  }

  /** Best-effort read of the active shutdown map for enriching a TeamAgent;
   *  an unreadable store simply omits the optional `shutdown` field. */
  private async shutdownMapQuietly(rootId: string): Promise<Map<string, { requestId: string; state: TeamShutdownRequestState }>> {
    return this.activeShutdownsByMember(await this.readRecordQuietly(rootId))
  }

  /** Replace a record's shutdown array, dropping the optional field when it
   *  becomes empty (schema-1 additive field). */
  private setShutdownRequests(draft: TeamRecord, list: TeamShutdownRequest[]): void {
    if (list.length > 0) draft.shutdownRequests = list
    else delete draft.shutdownRequests
  }

  /** Lead-only: stop, sleep or wake one teammate. Every action re-resolves the
   *  member inside the root's exclusive section so a concurrent delete or
   *  rename cannot land a control action on the wrong session.
   *
   *  - `stop` interrupts a member's current turn (an assistant turn or queued
   *    input) through the host. A member that is "working" only because of a
   *    background subagent or an embedded terminal has no
   *    turn to stop and is an idempotent no-op. The host suppresses the
   *    TeamService idle-boundary flush for that stop, so queued team
   *    deliveries stay pending instead of starting a new turn. An idle or
   *    dormant member is an idempotent no-op.
   *  - `sleep` unloads an idle live member to dormant. A member whose phase is
   *    working (including background/terminal work) is refused with
   *    TEAM_MEMBER_NOT_IDLE; an already-dormant member is a no-op.
   *  - `wake` resumes a dormant/slept member without starting a turn; an
   *    already-live member is an idempotent no-op.
   *
   *  A terminated member or one hosted in another host instance cannot be
   *  controlled (TEAM_TARGET_UNAVAILABLE). */
  async updateMember(callerId: string, input: TeamMemberUpdateInput): Promise<TeamAgent> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    const action = input.action
    if (!isTeamMemberUpdateAction(action)) {
      throw new TeamError(
        'TEAM_MEMBER_ACTION_INVALID',
        `action must be one of ${TEAM_MEMBER_UPDATE_ACTIONS.join(', ')}`,
        400,
      )
    }
    const name = this.normalizeMemberTargetName(input.member)
    // Validate action-specific payloads before touching the member (cheap and
    // side-effect free): rename needs a valid slug, shutdown_request an
    // optional bounded reason.
    const requestedNewName = action === 'rename'
      ? (typeof input.name === 'string' ? input.name.trim() : '')
      : undefined
    if (action === 'rename' && (!requestedNewName || !isValidTeamMemberName(requestedNewName))) {
      throw new TeamError(
        'TEAM_NAME_INVALID',
        'teammate name must match ^[a-z][a-z0-9-]{0,31}$ and cannot be "lead"',
        400,
      )
    }
    const shutdownReason = action === 'shutdown_request'
      ? this.normalizeShutdownReason(input.reason, false)
      : undefined
    // A manual sleep that satisfies an approved shutdown request removes the
    // request inside the root-exclusive section; its lead notice is delivered
    // AFTER the section returns (delivering to the lead takes opLock(root),
    // which must never be taken while holding runExclusive(root)).
    let completedShutdown: TeamShutdownRequest | undefined
    const agent = await this.runExclusive(actor.rootId, async () => {
      if (!this.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const member = this.requireTeamMember(actor.rootId, name)
      const state = this.host.sessionState(member.id)
      if (!state) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${name}" not found`, 404)
      if (state.terminated) {
        throw new TeamError('TEAM_TARGET_UNAVAILABLE', `teammate "${name}" is terminated`, 409)
      }
      if (state.hostedElsewhere) {
        throw new TeamError(
          'TEAM_TARGET_UNAVAILABLE',
          `teammate "${name}" is live in another host instance (web or desktop); cross-host team control is not supported`,
          409,
        )
      }
      const live = state.running && state.slept !== true
      const turnInFlight = state.turnInFlight === true
      // Sleep must not drop background work (subagent/terminal/pending
      // approval), so it uses the wider phase-based busy signal. Stop only
      // aborts an assistant turn or queued input: a member that is "working"
      // only because of a background subagent or embedded terminal has no turn
      // to stop and is an idempotent no-op.
      const busy = state.phase === 'working' || turnInFlight
      switch (action) {
        case 'stop': {
          if (live && turnInFlight) await this.runMemberHostOp(() => this.host.interruptMember(member.id), action, name)
          break
        }
        case 'sleep': {
          if (live) {
            if (busy) {
              throw new TeamError(
                'TEAM_MEMBER_NOT_IDLE',
                `teammate "${name}" is not idle — wait for its work to finish, or stop an in-flight turn first`,
                409,
              )
            }
            await this.runMemberHostOp(() => this.host.sleepMember(member.id), action, name)
          }
          // A manual sleep satisfies an approved shutdown request (the lead's
          // retry after an automatic attempt was deferred by background work):
          // remove it so the badge clears and a later wake is not auto-slept
          // again at the next settle/idle boundary; the lead notice goes out
          // after the exclusive section (see completedShutdown above).
          const record = await this.readRecordQuietly(actor.rootId)
          const approved = record?.shutdownRequests?.find(
            (request) => request.memberId === member.id && request.state === 'approved',
          )
          if (approved && await this.removeApprovedShutdown({ rootId: actor.rootId, request: approved })) {
            completedShutdown = approved
          }
          break
        }
        case 'wake': {
          if (!live) {
            await this.runMemberHostOp(() => this.host.resumeMember(member.id), action, name)
          }
          break
        }
        case 'rename': {
          const newName = requestedNewName!
          if (newName !== name) {
            await this.renameMemberLocked(actor, member.id, name, newName)
          }
          const renamed = this.host.sessionState(member.id)
          if (!renamed) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${newName}" not found`, 404)
          const shutdown = (await this.shutdownMapQuietly(actor.rootId)).get(member.id)
          return this.memberAgent(newName, member.id, renamed, 'member', shutdown)
        }
        case 'shutdown_request': {
          const requestId = `shutdown-${randomBytes(4).toString('hex')}`
          const now = Date.now()
          await this.mutateRecord(actor.rootId, (draft) => {
            // At most one active (pending/approved) request per member: a new
            // request supersedes the previous active one.
            const rest = (draft.shutdownRequests ?? []).filter(
              (request) => !(request.memberId === member.id
                && (request.state === 'pending' || request.state === 'approved')),
            )
            const next = this.capShutdownRequests([
              ...rest,
              {
                id: requestId,
                memberId: member.id,
                memberName: member.name,
                state: 'pending' as const,
                ...(shutdownReason !== undefined ? { reason: shutdownReason } : {}),
                requestedAt: now,
              },
            ])
            this.setShutdownRequests(draft, next)
          })
          await this.broadcastSnapshot(actor.rootId)
          const text = formatTeamShutdownRequestText(requestId, shutdownReason)
          let delivery: { ok: boolean; error?: string }
          try {
            const result = await this.deliverAndRecord(actor.rootId, {
              targetId: member.id,
              targetName: member.name,
              text,
              messageText: text,
              kind: 'notice',
              from: actor.name,
            })
            delivery = { ok: result.ok, ...(result.error !== undefined ? { error: result.error } : {}) }
          } catch (err) {
            delivery = { ok: false, error: errorMessage(err) }
          }
          if (!delivery.ok) {
            // Roll the request back: the member never received it.
            await this.removeShutdownRequestQuietly(actor.rootId, requestId)
            await this.broadcastSnapshot(actor.rootId)
            throw new TeamError(
              'TEAM_TARGET_UNAVAILABLE',
              `failed to deliver the shutdown request to "${name}": ${delivery.error ?? 'unknown error'}`,
              409,
            )
          }
          const after = this.host.sessionState(member.id)
          if (!after) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${name}" not found`, 404)
          return this.memberAgent(name, member.id, after, 'member', { requestId, state: 'pending' })
        }
      }
      const after = this.host.sessionState(member.id)
      if (!after) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${name}" not found`, 404)
      const shutdown = (await this.shutdownMapQuietly(actor.rootId)).get(member.id)
      return this.memberAgent(name, member.id, after, 'member', shutdown)
    })
    if (completedShutdown) {
      await this.notifyShutdownCompleted({ rootId: actor.rootId, request: completedShutdown })
    }
    return agent
  }

  /** Remove one shutdown request from the record (best-effort; store failures
   *  are logged so a rollback cannot mask the original error). */
  private async removeShutdownRequestQuietly(rootId: string, requestId: string): Promise<void> {
    try {
      await this.mutateRecord(rootId, (draft) => {
        if (!draft.shutdownRequests) return
        this.setShutdownRequests(draft, draft.shutdownRequests.filter((request) => request.id !== requestId))
      })
    } catch (err) {
      log.warn(`[team ${rootId}] rollback of shutdown request ${requestId} failed: ${errorMessage(err)}`)
    }
  }

  /** Lead-only, destructive: remove a teammate. The binding is re-validated
   *  inside the root's exclusive section, then the member session is deleted
   *  through the host. The host's delete cascade releases the member's open
   *  tasks back to the unowned pending pool (`handleMemberRemoved`) and
   *  discards pending team deliveries on unload; a member delete never
   *  re-enters `runExclusive`, so holding the section cannot deadlock. Message
   *  history stays. */
  async removeMember(callerId: string, rawMember: string): Promise<{ sessionId: string; name: string }> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    const name = this.normalizeMemberTargetName(rawMember)
    const removed = await this.runExclusive(actor.rootId, async () => {
      if (!this.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const member = this.requireTeamMember(actor.rootId, name)
      // The delete cascade releases the member's tasks; auto-claim is
      // suspended inside this root-exclusive section and triggered after it
      // releases (deliveries must not run under runExclusive(root)).
      await this.runTeardown(actor.rootId, async () => {
        try {
          await this.host.deleteMember(member.id)
        } catch (err) {
          if (err instanceof TeamError) throw err
          throw new TeamError(
            'TEAM_TARGET_UNAVAILABLE',
            `failed to remove teammate "${name}": ${errorMessage(err)}`,
            409,
          )
        }
      })
      return { sessionId: member.id, name }
    })
    await this.maybeAutoClaim(actor.rootId)
    return removed
  }

  // ── graceful shutdown / disband / migration ───────────────────────

  /** Teammate response to a graceful shutdown request: only the target member
   *  may answer, and only while the request is still `pending`. Approving lets
   *  the current turn finish and then auto-sleeps the member
   *  (`tryCompleteApprovedShutdown`); rejecting keeps it working. The lead gets
   *  a notice either way (a failed notice is recorded, not thrown). */
  async respondShutdown(callerId: string, input: TeamShutdownResponseInput): Promise<TeamShutdownRequest> {
    const actor = this.requireEnabledActor(callerId)
    if (actor.role !== 'member') {
      throw new TeamError('TEAM_SHUTDOWN_UNAUTHORIZED', 'only the requested teammate can answer a shutdown request', 403)
    }
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
    if (!requestId) throw new TeamError('TEAM_SHUTDOWN_INVALID', 'requestId is required', 400)
    if (!isTeamShutdownDecision(input.decision)) {
      throw new TeamError('TEAM_SHUTDOWN_INVALID', 'decision must be "approve" or "reject"', 400)
    }
    const reason = this.normalizeShutdownReason(input.reason, input.decision === 'reject')
    const updated = await this.runExclusive(actor.rootId, () =>
      this.mutateRecord(actor.rootId, (draft) => {
        const request = (draft.shutdownRequests ?? []).find((candidate) => candidate.id === requestId)
        if (!request || request.state !== 'pending') {
          throw new TeamError(
            'TEAM_SHUTDOWN_NOT_FOUND',
            `shutdown request ${requestId} not found or already answered`,
            409,
          )
        }
        if (request.memberId !== actor.sessionId) {
          throw new TeamError('TEAM_SHUTDOWN_UNAUTHORIZED', 'this shutdown request is for another teammate', 403)
        }
        request.state = input.decision === 'approve' ? 'approved' : 'rejected'
        if (reason !== undefined) request.responseReason = reason
        request.respondedAt = Date.now()
        return structuredClone(request)
      }),
    )
    await this.broadcastSnapshot(actor.rootId)
    try {
      const text = formatTeamShutdownResponseText(actor.name, requestId, input.decision, reason)
      await this.deliverAndRecord(actor.rootId, {
        targetId: actor.rootId,
        targetName: TEAM_LEAD_NAME,
        text,
        messageText: text,
        kind: 'notice',
        from: actor.name,
      })
    } catch (err) {
      log.warn(`[team ${actor.rootId}] shutdown response notice for "${actor.name}" failed: ${errorMessage(err)}`)
    }
    return updated
  }

  /** Lead-only, destructive: disband the team — delete every teammate session
   *  (existing member delete: unload, worktree directory cleanup, branch kept,
   *  tasks released), clear the lead's own team binding and remove the team
   *  store. The lead session and its transcript stay. Members are deleted
   *  one-by-one and the first failure stops the disband with TEAM_DISBAND_FAILED
   *  (fail-visible: earlier members stay deleted, the lead binding and store
   *  remain for a retry). Clearing the binding happens before removing the
   *  store; if the store removal then fails, the lead is already unbound but
   *  the error surfaces (re-enabling Team mode reuses the leftover file). */
  async disbandTeam(callerId: string, input: TeamDisbandInput): Promise<TeamDisbandResult> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    if (input.confirm !== true) {
      throw new TeamError('TEAM_DISBAND_CONFIRM_REQUIRED', 'disbanding the team requires confirm: true', 400)
    }
    return this.runExclusive(actor.rootId, async () => {
      if (!this.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const members = [...this.host.listMembers(actor.rootId)]
      const removedNames: string[] = []
      // Member deletes release their tasks; auto-claim is suspended for the
      // whole cascade so no survivor is handed work it will never do.
      await this.runTeardown(actor.rootId, async () => {
        for (const member of members) {
          try {
            await this.host.deleteMember(member.id)
          } catch (err) {
            throw new TeamError(
              'TEAM_DISBAND_FAILED',
              `failed to remove teammate "${member.name}" while disbanding: ${errorMessage(err)}`,
              409,
            )
          }
          removedNames.push(member.name)
        }
      })
      try {
        await this.host.clearTeamBinding(actor.rootId)
      } catch (err) {
        if (err instanceof TeamError) throw err
        throw new TeamError('TEAM_DISBAND_FAILED', `failed to clear the team binding: ${errorMessage(err)}`, 409)
      }
      try {
        await this.removeTeam(actor.rootId)
      } catch (err) {
        if (err instanceof TeamError) throw err
        throw new TeamError('TEAM_DISBAND_FAILED', `failed to remove the team store: ${errorMessage(err)}`, 409)
      }
      return { removedMembers: removedNames.length, removedNames }
    })
  }

  /** Preflight for a lead /clear migration: the team file must be readable
   *  (corrupt => TEAM_STORE_CORRUPT, lock contention => TEAM_STORE_BUSY) before
   *  anything is spawned or detached. */
  async assertTeamReadable(rootId: string): Promise<void> {
    await this.readRecord(rootId)
    for (const member of this.host.listMembers(rootId)) {
      const state = this.host.sessionState(member.id)
      if (state?.hostedElsewhere) {
        throw new TeamError(
          'TEAM_TARGET_UNAVAILABLE',
          `teammate "${member.name}" is live in another host instance; cannot migrate the team while it is hosted elsewhere`,
          409,
        )
      }
    }
  }

  /** First step of a root move: retire the source, move the store file and
   *  activate the destination. Retiring before touching the store refuses any
   *  concurrent write for the old root (createTask / report / settle notice)
   *  instead of letting TeamStore.mutate's freshRecord recreate `<old>.json`;
   *  a failed transfer restores the previous retire state. The old root's live
   *  in-memory state (subscriptions, queued deliveries) is deliberately left
   *  untouched so a failed migration can roll back to it. */
  async transferTeamStore(oldRootId: string, newRootId: string): Promise<void> {
    if (oldRootId === newRootId) return
    const wasRetired = this.retiredRoots.has(oldRootId)
    this.retiredRoots.add(oldRootId)
    try {
      await this.store.transferRoot(oldRootId, newRootId)
    } catch (err) {
      if (!wasRetired) this.retiredRoots.delete(oldRootId)
      throw this.mapStoreError(err)
    }
    // The destination becomes the active root (this also re-activates the
    // source on a rollback transfer new->old).
    this.retiredRoots.delete(newRootId)
  }

  /** Second step of a root move, once the store transfer, member rehome and
   *  new-lead binding all succeeded: re-key in-memory state. Old root
   *  subscriptions end (the Team page re-subscribes to the new lead), the
   *  cached writeScopes mode moves, queued member deliveries are re-tagged
   *  with the new root (queued deliveries to the old lead session itself are
   *  failed: that session is being detached), the old root epoch bumps so
   *  in-flight appends cannot resurrect, and the per-turn report flags follow
   *  the new root. Never throws. */
  async commitTeamTransfer(oldRootId: string, newRootId: string): Promise<void> {
    if (oldRootId === newRootId) return
    // End the old root's subscriptions; the new root has none yet and seeds on
    // subscribe.
    const subs = this.subs.get(oldRootId)
    if (subs) {
      this.subs.delete(oldRootId)
      for (const sub of subs) sub.end()
    }
    this.stopPollerIfIdle()
    const cachedSettings = this.settings.get(oldRootId)
    this.settings.delete(oldRootId)
    if (cachedSettings !== undefined) this.settings.set(newRootId, cachedSettings)
    if (this.staleRoots.delete(oldRootId)) this.staleRoots.add(newRootId)
    const reminded = this.staleReminded.get(oldRootId)
    this.staleReminded.delete(oldRootId)
    if (reminded !== undefined) this.staleReminded.set(newRootId, reminded)
    this.stopStaleTimerIfIdle()
    this.ensureStaleTimer()
    // Wait-event ring follows the team; waiters for the old lead session are
    // aborted (its binding is being detached) and the new root starts with the
    // migrated seq/events so `sinceSeq` continues seamlessly.
    const waitState = this.waitStates.get(oldRootId)
    if (waitState) {
      for (const waiter of [...waitState.waiters]) this.finishWaiter(waiter, waitState, 'aborted')
      this.waitStates.delete(oldRootId)
      waitState.lastSnapshot = undefined
      this.waitStates.set(newRootId, waitState)
    }
    // Bump the old root epoch so in-flight appends for the old root cannot
    // resurrect afterwards; then re-key pending inboxes.
    this.rootEpochs.set(oldRootId, (this.rootEpochs.get(oldRootId) ?? 0) + 1)
    for (const [targetId, items] of [...this.pendingDeliveries]) {
      if (!items.some((item) => item.rootId === oldRootId)) continue
      const rewritten = items.map((item) => (
        item.rootId === oldRootId ? { ...item, rootId: newRootId } : item
      ))
      if (targetId === oldRootId) {
        // Deliveries queued for the old lead session cannot be delivered after
        // it is detached; drop them from the inbox and mark their records
        // failed on the migrated store.
        const migrated = rewritten.filter((item) => item.rootId === newRootId)
        const others = rewritten.filter((item) => item.rootId !== newRootId)
        this.deliveryEpochs.set(targetId, (this.deliveryEpochs.get(targetId) ?? 0) + 1)
        if (others.length > 0) this.pendingDeliveries.set(targetId, others)
        else this.pendingDeliveries.delete(targetId)
        if (migrated.length > 0) {
          try {
            await this.markPendingFailed(migrated, 'team root migrated')
          } catch (err) {
            log.warn(`[team ${newRootId}] failing queued deliveries for the old lead failed: ${errorMessage(err)}`)
          }
        }
      } else {
        this.pendingDeliveries.set(targetId, rewritten)
      }
    }
    for (const [sessionId, root] of [...this.memberReportedToLead]) {
      if (root === oldRootId) this.memberReportedToLead.set(sessionId, newRootId)
    }
    try {
      const record = await this.store.read(newRootId)
      this.noteSettings(newRootId, record)
    } catch {
      // Keep the copied mode; the snapshot will surface any store problem.
    }
  }

  /** Move the team's coordination state from `oldRootId` to `newRootId` (store
   *  file + in-memory state) in one call. Lead `/clear` uses the two steps
   *  separately so a rehome/bind failure rolls the store back without having
   *  dropped the old lead's subscriptions and queued deliveries. */
  async transferTeamRoot(oldRootId: string, newRootId: string): Promise<void> {
    await this.transferTeamStore(oldRootId, newRootId)
    await this.commitTeamTransfer(oldRootId, newRootId)
  }

  /** Point every member's team-root binding at an existing member session
   *  binding change through the host (lead /clear migration): the host patches
   *  live + dormant member metas, persists and broadcasts each update. */
  async rehomeTeamMembers(oldRoot: string, newRoot: string): Promise<void> {
    if (oldRoot === newRoot) return
    await this.host.rehomeTeamMembers(oldRoot, newRoot)
  }

  /** Read one shutdown request by id (for REST responses after a concurrent
   *  replacement may have changed the snapshot). Null when absent. */
  async getShutdownRequest(rootId: string, requestId: string): Promise<TeamShutdownRequest | null> {
    const record = await this.readRecord(rootId)
    return record?.shutdownRequests?.find((request) => request.id === requestId) ?? null
  }

  /** Complete an approved shutdown once the member is at an idle boundary:
   *  sleep it through the host, then record the completion. A sleep failure
   *  (e.g. a background subagent or terminal still running) leaves the request
   *  approved for a later settle/idle boundary or a manual lead `sleep` and
   *  returns false. Never throws. */
  private async tryCompleteApprovedShutdown(
    sessionId: string,
    approved: { rootId: string; request: TeamShutdownRequest },
  ): Promise<boolean> {
    try {
      await this.host.sleepMember(sessionId)
    } catch (err) {
      log.debug(`[team ${approved.rootId}] approved shutdown of ${sessionId} deferred: ${errorMessage(err)}`)
      return false
    }
    await this.completeApprovedShutdown(approved)
    return true
  }

  /** Remove a completed approved shutdown request and broadcast the snapshot.
   *  Returns false when a concurrent completion (manual sleep vs auto
   *  settle/idle) already removed it, so only one caller notifies the lead.
   *  Store failures are logged and reported as completed so the lead is still
   *  notified. Safe inside runExclusive(root): no session lock is taken. */
  private async removeApprovedShutdown(
    approved: { rootId: string; request: TeamShutdownRequest },
  ): Promise<boolean> {
    try {
      const removed = await this.mutateRecord(approved.rootId, (draft) => {
        const current = draft.shutdownRequests
        if (!current?.some((request) => request.id === approved.request.id)) return false
        this.setShutdownRequests(draft, current.filter((request) => request.id !== approved.request.id))
        return true
      })
      if (removed) await this.broadcastSnapshot(approved.rootId)
      return removed
    } catch (err) {
      log.warn(`[team ${approved.rootId}] removing completed shutdown request failed: ${errorMessage(err)}`)
      return true
    }
  }

  /** Send the lead the shutdown-specific completion notice for an approved
   *  shutdown whose request was already removed. Best-effort (failures are
   *  logged). MUST be called outside runExclusive(root): delivering to the
   *  lead takes opLock(root). */
  private async notifyShutdownCompleted(
    approved: { rootId: string; request: TeamShutdownRequest },
  ): Promise<void> {
    const memberName = approved.request.memberName
    try {
      const text = formatTeamShutdownCompletedText(memberName, approved.request.id)
      await this.deliverAndRecord(approved.rootId, {
        targetId: approved.rootId,
        targetName: TEAM_LEAD_NAME,
        text,
        messageText: text,
        kind: 'notice',
        from: memberName,
      })
    } catch (err) {
      log.warn(`[team ${approved.rootId}] shutdown completion notice failed: ${errorMessage(err)}`)
    }
  }

  /** Complete an approved shutdown from an idle boundary (outside any
   *  runExclusive section): remove the request, broadcast, and notify the lead
   *  when this caller actually removed it. */
  private async completeApprovedShutdown(
    approved: { rootId: string; request: TeamShutdownRequest },
  ): Promise<void> {
    if (!(await this.removeApprovedShutdown(approved))) return
    await this.notifyShutdownCompleted(approved)
  }

  // ── worktree delivery loop ────────────────────────────────────────

  /** Map host worktree failures into stable TeamError codes: TeamError codes
   *  pass through; any HttpError (git/session failure) becomes
   *  TEAM_WORKTREE_UNAVAILABLE with its message carried along. */
  private async runWorktreeHostOp<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (err) {
      if (err instanceof TeamError) throw err
      if (err instanceof HttpError) {
        throw new TeamError('TEAM_WORKTREE_UNAVAILABLE', err.message, 409)
      }
      throw err
    }
  }

  /** Lead-only: derived delivery status for worktree-isolated teammates
   *  (optionally narrowed to one member by name). Read-only; never mutates the
   *  repository. A known member without a worktree yields an empty list. */
  async worktreeStatus(callerId: string, input?: { member?: string }): Promise<TeamWorktreeStatus> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    const memberName = input?.member !== undefined ? this.normalizeMemberTargetName(input.member) : undefined
    return this.runExclusive(actor.rootId, async () => {
      if (!this.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const member = memberName !== undefined ? this.requireTeamMember(actor.rootId, memberName) : undefined
      const status = await this.runWorktreeHostOp(() =>
        this.host.worktreeStatus(actor.rootId, member ? { id: member.id, name: member.name } : undefined))
      if (!member) return status
      return {
        target: status.target,
        worktrees: status.worktrees.filter((delivery) => delivery.memberId === member.id),
      }
    })
  }

  /** Lead-only: merge an isolated teammate's branch into the lead's current
   *  workspace (clean target required; conflicts abort without side effects). */
  async mergeWorktree(callerId: string, input: TeamWorktreeMergeInput): Promise<TeamWorktreeMergeResult> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    const name = this.normalizeMemberTargetName(input.member)
    if (input.commitUncommitted !== undefined && typeof input.commitUncommitted !== 'boolean') {
      throw new TeamError('TEAM_WORKTREE_INVALID', 'commitUncommitted must be a boolean', 400)
    }
    if (input.message !== undefined && typeof input.message !== 'string') {
      throw new TeamError('TEAM_WORKTREE_INVALID', 'message must be a string', 400)
    }
    if (typeof input.message === 'string' && Buffer.byteLength(input.message.trim(), 'utf8') > TEAM_WORKTREE_MESSAGE_MAX) {
      throw new TeamError(
        'TEAM_WORKTREE_INVALID',
        `message exceeds ${TEAM_WORKTREE_MESSAGE_MAX} UTF-8 bytes`,
        400,
      )
    }
    return this.runExclusive(actor.rootId, async () => {
      if (!this.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const member = this.requireTeamMember(actor.rootId, name)
      return this.runWorktreeHostOp(() => this.host.mergeMemberWorktree({
        rootId: actor.rootId,
        memberId: member.id,
        memberName: member.name,
        ...(input.commitUncommitted !== undefined ? { commitUncommitted: input.commitUncommitted } : {}),
        ...(input.message !== undefined ? { message: input.message } : {}),
      }))
    })
  }

  /** Lead-only, destructive: remove an isolated teammate's worktree and branch
   *  and return the member to the shared workspace. Requires confirm: true. */
  async discardWorktree(callerId: string, input: TeamWorktreeDiscardInput): Promise<TeamWorktreeDiscardResult> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    const name = this.normalizeMemberTargetName(input.member)
    if (input.confirm !== true) {
      throw new TeamError(
        'TEAM_WORKTREE_CONFIRM_REQUIRED',
        `discarding teammate "${name}"'s worktree requires confirm: true`,
        400,
      )
    }
    return this.runExclusive(actor.rootId, async () => {
      if (!this.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const member = this.requireTeamMember(actor.rootId, name)
      return this.runWorktreeHostOp(() => this.host.discardMemberWorktree({
        rootId: actor.rootId,
        memberId: member.id,
        memberName: member.name,
        confirm: true,
      }))
    })
  }

  private async appendStoredMessage(rootId: string, input: StoredMessageInput): Promise<TeamMessage> {
    const record = await this.mutateRecord(rootId, (draft) => {
      const lastSeq = draft.messages.length > 0 ? draft.messages[draft.messages.length - 1].seq : 0
      const seq = Math.max(draft.nextMessageSeq, lastSeq + 1)
      draft.nextMessageSeq = seq + 1
      const message: TeamMessage = {
        seq,
        kind: input.kind,
        from: input.from,
        to: input.to,
        text: input.text,
        createdAt: input.createdAt,
        ...(input.delivered !== undefined ? { delivered: input.delivered } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
      }
      draft.messages.push(message)
      if (draft.messages.length > TEAM_MAX_MESSAGES) {
        draft.messages.splice(0, draft.messages.length - TEAM_MAX_MESSAGES)
      }
      return message
    })
    return structuredClone(record)
  }

  private crossHostError(targetName: string): string {
    return `target session for "${targetName}" is live in another host instance (web or desktop); cross-host team delivery is not supported`
  }

  private async deliverDirect(input: TeamDeliveryRequest): Promise<TeamDeliveryResult> {
    try {
      return await this.host.deliverMessage(input)
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  private async recordDeliveryOutcome(
    rootId: string,
    input: {
      targetName: string
      messageText: string
      kind: TeamMessageKind
      from: string
    },
    delivery: TeamDeliveryResult,
  ): Promise<{ record: TeamMessage; ok: boolean; error?: string }> {
    const record = await this.appendStoredMessage(rootId, {
      kind: input.kind,
      from: input.from,
      to: input.targetName,
      text: input.messageText,
      createdAt: Date.now(),
      delivered: delivery.ok,
      ...(delivery.ok ? {} : { error: delivery.error ?? 'delivery failed' }),
    })
    await this.broadcastSnapshot(rootId)
    return {
      record,
      ok: delivery.ok,
      ...(delivery.error !== undefined ? { error: delivery.error } : {}),
    }
  }

  /** Flip queued records to delivered:false + error. Matching is by seq and
   *  tolerant of a record already evicted by the 500-message log cap; store
   *  errors are logged instead of thrown so a flush cannot stick the lock. */
  private async markPendingFailed(items: readonly PendingTeamDelivery[], error: string): Promise<void> {
    const byRoot = new Map<string, number[]>()
    for (const item of items) {
      const seqs = byRoot.get(item.rootId) ?? []
      seqs.push(item.recordSeq)
      byRoot.set(item.rootId, seqs)
    }
    for (const [rootId, seqs] of byRoot) {
      const wanted = new Set(seqs)
      try {
        await this.mutateRecord(rootId, (draft) => {
          for (const message of draft.messages) {
            if (!wanted.has(message.seq)) continue
            message.delivered = false
            message.error = error
          }
        })
        await this.broadcastSnapshot(rootId)
      } catch (err) {
        log.warn(`[team ${rootId}] marking queued delivery failed: ${errorMessage(err)}`)
      }
    }
  }

  private async flushPendingLocked(targetId: string): Promise<TeamFlushResult> {
    const pending = this.pendingDeliveries.get(targetId)
    if (!pending || pending.length === 0) return { status: 'empty' }
    const failAll = async (reason: string): Promise<TeamFlushResult> => {
      this.pendingDeliveries.delete(targetId)
      await this.markPendingFailed(pending, reason)
      return { status: 'failed', error: reason }
    }
    const state = this.host.sessionState(targetId)
    if (!state || state.terminated || state.slept || !state.running) {
      return failAll('target session is unavailable')
    }
    if (state.turnInFlight === true) return { status: 'busy' }
    const epoch = this.deliveryEpochs.get(targetId) ?? 0
    const token = randomBytes(4).toString('hex')
    const selected = selectTeamDeliveryBatch(pending, token)
    const count = selected.items.length
    // Detach the selected prefix before awaiting delivery so a concurrent
    // discard() only handles what is still queued and new arrivals wait for
    // the next idle boundary.
    const batch = pending.slice(0, count)
    const rest = pending.slice(count)
    if (rest.length > 0) this.pendingDeliveries.set(targetId, rest)
    else this.pendingDeliveries.delete(targetId)
    const first = batch[0]!
    const origin: TeamMessageOrigin = {
      kind: first.kind === 'notice' ? 'team-notice' : 'team-message',
      from: first.from,
    }
    const delivery = await this.deliverDirect({
      sessionId: targetId,
      text: selected.text,
      origin,
    })
    if (delivery.ok) return { status: 'delivered' }
    const error = delivery.error ?? 'delivery failed'
    // A failed flush cannot wait for another settle: fail the batch and
    // whatever is still queued for this target in one store update (unless a
    // discard already took the remainder).
    const toFail = [...batch]
    if ((this.deliveryEpochs.get(targetId) ?? 0) === epoch) {
      const remaining = this.pendingDeliveries.get(targetId)
      if (remaining && remaining.length > 0) {
        this.pendingDeliveries.delete(targetId)
        toFail.push(...remaining)
      }
    }
    await this.markPendingFailed(toFail, error)
    return { status: 'failed', error }
  }

  private flushPendingDeliveries(targetId: string): Promise<TeamFlushResult> {
    return runKeyed(this.deliveryOps, targetId, () => this.flushPendingLocked(targetId))
  }

  private async deliverAndRecord(
    rootId: string,
    input: {
      targetId: string
      targetName: string
      text: string
      messageText: string
      kind: TeamMessageKind
      from: string
      steer?: boolean
    },
  ): Promise<{ record: TeamMessage; ok: boolean; error?: string }> {
    // Refuse before any side effect when the store is unreadable/corrupt: a
    // message must not be injected into a session and then fail to be logged.
    await this.readRecord(rootId)
    // Per-target serialization covers the buffer-vs-direct decision and any
    // flush it triggers; an idle target can never observe two concurrent
    // direct deliveries that each start a turn.
    return runKeyed(this.deliveryOps, input.targetId, async () => {
      const targetState = this.host.sessionState(input.targetId)
      // Cross-host ownership guardrail (both directions: lead→member and
      // member→lead notices). A target whose live handle belongs to another
      // host must not be resumed here; record the explicit failure instead.
      // Real cross-host forwarding is deferred to the RPC channel.
      if (targetState?.hostedElsewhere) {
        return this.recordDeliveryOutcome(rootId, input, {
          ok: false,
          error: this.crossHostError(input.targetName),
        })
      }
      const origin: TeamMessageOrigin = {
        kind: input.kind === 'notice' ? 'team-notice' : 'team-message',
        from: input.from,
      }
      const pending = this.pendingDeliveries.get(input.targetId)
      const shouldBuffer = input.steer !== true
        && (targetState?.turnInFlight === true || (pending !== undefined && pending.length > 0))
      if (!shouldBuffer) {
        const delivery = await this.deliverDirect({
          sessionId: input.targetId,
          text: input.text,
          origin,
          ...(input.steer === true ? { steer: true } : {}),
        })
        return this.recordDeliveryOutcome(rootId, input, delivery)
      }
      // Busy target: record the message as accepted (`delivered: true`) and
      // hold it in the inbox for the next idle-boundary batch.
      const epoch = this.deliveryEpochs.get(input.targetId) ?? 0
      const rootEpoch = this.rootEpochs.get(rootId) ?? 0
      const record = await this.appendStoredMessage(rootId, {
        kind: input.kind,
        from: input.from,
        to: input.targetName,
        text: input.messageText,
        createdAt: Date.now(),
        delivered: true,
      })
      await this.broadcastSnapshot(rootId)
      const item: PendingTeamDelivery = {
        rootId,
        targetId: input.targetId,
        targetName: input.targetName,
        kind: input.kind,
        from: input.from,
        text: input.messageText,
        recordSeq: record.seq,
        createdAt: record.createdAt,
      }
      const failBuffered = async (error: string) => {
        await this.markPendingFailed([item], error)
        return { record: { ...record, delivered: false, error }, ok: false, error }
      }
      // A discard() / removeTeam() / dispose() may have run while the record
      // was being appended.
      if (this.disposed
        || (this.deliveryEpochs.get(input.targetId) ?? 0) !== epoch
        || (this.rootEpochs.get(rootId) ?? 0) !== rootEpoch) {
        return failBuffered('target session is unavailable')
      }
      const nowState = this.host.sessionState(input.targetId)
      if (!nowState || nowState.terminated || nowState.slept || !nowState.running) {
        return failBuffered('target session is unavailable')
      }
      const queued = this.pendingDeliveries.get(input.targetId) ?? []
      queued.push(item)
      this.pendingDeliveries.set(input.targetId, queued)
      if (nowState.turnInFlight !== true) {
        // Target went idle while the record was appended; flush immediately
        // and propagate a failed flush to the caller.
        const flushed = await this.flushPendingLocked(input.targetId)
        if (flushed.status === 'failed') {
          return { record: { ...record, delivered: false, error: flushed.error }, ok: false, error: flushed.error }
        }
      }
      return { record, ok: true }
    })
  }

  /** Send a team message to another member (or the lead). The message is
   *  delivered as a normal user turn with a sender prefix; when the target is
   *  unavailable the failure is still recorded in the team log. */
  async sendMessage(callerId: string, input: { to: string; text: string; steer?: boolean }): Promise<TeamMessage> {
    const actor = this.requireEnabledActor(callerId)
    const text = typeof input.text === 'string' ? input.text.trim() : ''
    if (!text) throw new TeamError('TEAM_MESSAGE_EMPTY', 'message text must not be empty', 400)
    if (text.length > TEAM_MESSAGE_TEXT_MAX) {
      throw new TeamError('TEAM_MESSAGE_TOO_LONG', `message exceeds ${TEAM_MESSAGE_TEXT_MAX} characters`, 400)
    }
    const target = this.resolveTarget(actor, input.to)
    const result = await this.deliverAndRecord(actor.rootId, {
      targetId: target.sessionId,
      targetName: target.name,
      text: formatTeamMessageText(actor.name, text),
      messageText: text,
      kind: 'message',
      from: actor.name,
      steer: input.steer === true,
    })
    if (!result.ok) {
      throw new TeamError(
        'TEAM_TARGET_UNAVAILABLE',
        `teammate "${target.name}" is unavailable: ${result.error ?? 'delivery failed'}`,
        409,
      )
    }
    if (actor.role === 'member' && target.name === TEAM_LEAD_NAME) {
      // The lead already received this turn's report; suppress the duplicate
      // completion notice when the turn settles.
      this.memberReportedToLead.set(actor.sessionId, actor.rootId)
    }
    return result.record
  }

  /** Resolve the lead notice target for a member session: the member must belong
   *  to an enabled team whose root is live and not terminated. */
  private memberNoticeTarget(sessionId: string): { rootId: string; name: string } | null {
    const state = this.host.sessionState(sessionId)
    if (!state || !state.teamRootId || state.teamRootId === state.id) return null
    const rootId = state.teamRootId
    if (!this.host.isTeamEnabled(rootId)) return null
    const root = this.host.sessionState(rootId)
    if (!root || root.terminated) return null
    const name = state.teamName ?? ''
    if (!name) return null
    return { rootId, name }
  }

  /** Latest approved shutdown request for a member session, or null. Best
   *  effort: an unreadable store / disabled team leaves the idle path as
   *  before. */
  private async findApprovedShutdown(
    sessionId: string,
    state: TeamHostSessionState,
  ): Promise<{ rootId: string; request: TeamShutdownRequest } | null> {
    if (!state.teamRootId || state.teamRootId === state.id) return null
    const rootId = state.teamRootId
    if (!this.host.isTeamEnabled(rootId)) return null
    let record: TeamRecord | null
    try {
      record = await this.store.read(rootId)
      this.noteSettings(rootId, record)
    } catch (err) {
      log.warn(`[team ${rootId}] approved-shutdown lookup failed: ${errorMessage(err)}`)
      return null
    }
    const request = record?.shutdownRequests?.find(
      (candidate) => candidate.memberId === sessionId && candidate.state === 'approved',
    )
    return request ? { rootId, request } : null
  }

  /** Called by the host when a session's assistant turn settles. Delivers the
   *  member completion notice for the settled turn (using the summary captured
   *  at settle time, before any queued batch can start a new turn), then
   *  flushes queued team deliveries for the session on the idle boundary.
   *  A member that already sent a team message to the lead in this turn gets
   *  no duplicate notice. A member with an approved graceful-shutdown request
   *  is slept here instead (shutdown notice to the lead, generic completion
   *  notice suppressed, queued deliveries left unflushed).
   *
   *  `opts.skipDelivery` marks a settle that ended because the lead stopped
   *  the member: no completion notice is sent and queued team deliveries stay
   *  pending (they deliver on a later genuine idle boundary or new message)
   *  instead of immediately starting a new turn. */
  async onTurnSettled(
    sessionId: string,
    settled?: { summary?: string },
    opts?: { skipDelivery?: boolean },
  ): Promise<void> {
    const state = this.host.sessionState(sessionId)
    if (!state) return
    const reported = this.memberReportedToLead.delete(sessionId)
    if (!state.terminated && state.teamRootId && state.teamRootId !== state.id && state.teamName) {
      const summary = clipSummary(settled?.summary ?? state.lastTurnSummary ?? '')
      this.pushTeamEvents(state.teamRootId, [{
        kind: 'member',
        member: state.teamName,
        summary: `teammate "${state.teamName}" finished a turn${summary ? `: ${summary}` : ''}`,
      }])
    }
    if (state.terminated || state.slept) {
      await this.discardPendingForSession(
        sessionId,
        state.terminated ? 'target session is terminated' : 'target session is asleep',
      )
      return
    }
    if (opts?.skipDelivery === true) return
    // Approved graceful shutdown owns this idle boundary: sleep the member and
    // notify the lead with the shutdown-specific notice instead of the generic
    // completion notice, and leave queued deliveries unflushed. While the
    // member still has queued work (turnInFlight) or sleeping fails (background
    // subagent / terminal), keep the request approved for a later boundary and
    // suppress the generic notice anyway.
    const approved = await this.findApprovedShutdown(sessionId, state)
    if (approved) {
      if (state.turnInFlight === true) return
      await this.tryCompleteApprovedShutdown(sessionId, approved)
      return
    }
    try {
      if (state.turnInFlight !== true && !reported) {
        const target = this.memberNoticeTarget(sessionId)
        if (target) {
          const summary = settled?.summary ?? state.lastTurnSummary
          const text = formatTeamNoticeText(target.name, summary)
          await this.deliverAndRecord(target.rootId, {
            targetId: target.rootId,
            targetName: TEAM_LEAD_NAME,
            text,
            messageText: text,
            kind: 'notice',
            from: target.name,
          })
        }
      }
    } catch (err) {
      log.warn(`[team] completion notice for ${sessionId} failed: ${errorMessage(err)}`)
    }
    // flushPendingLocked re-reads the host state and returns 'busy' when
    // another turn took the session, so no stale entry-state guard is needed.
    const flushed = await this.flushPendingQuietly(sessionId)
    await this.afterIdleBoundary(sessionId, flushed)
  }

  /** Called by the host when a session becomes idle without a settled turn
   *  (e.g. interrupt cleanup). Attempts an approved graceful shutdown first,
   *  then flushes queued team deliveries for the idle session and clears any
   *  per-turn report flag; never sends a completion notice. A call while the
   *  session is still busy is a no-op so the flag survives for the turn that is
   *  actually settled. */
  async onSessionIdle(sessionId: string): Promise<void> {
    const state = this.host.sessionState(sessionId)
    if (!state) return
    if (state.terminated || state.slept || state.turnInFlight === true) return
    this.memberReportedToLead.delete(sessionId)
    const approved = await this.findApprovedShutdown(sessionId, state)
    if (approved) {
      // Mirror onTurnSettled: an approved shutdown owns this idle boundary —
      // never flush queued deliveries into a new turn, even when the sleep is
      // deferred (background subagent / terminal).
      await this.tryCompleteApprovedShutdown(sessionId, approved)
      return
    }
    const flushed = await this.flushPendingQuietly(sessionId)
    await this.afterIdleBoundary(sessionId, flushed)
  }

  /** Flush one target's queued deliveries, logging failures instead of
   *  throwing (settle and idle hooks are fire-and-forget). Returns the flush
   *  outcome so the idle boundary can tell whether a queued batch started a
   *  new turn (delivered -> skip auto-claim). */
  private async flushPendingQuietly(sessionId: string): Promise<TeamFlushResult | null> {
    try {
      return await this.flushPendingDeliveries(sessionId)
    } catch (err) {
      log.warn(`[team] flushing queued deliveries for ${sessionId} failed: ${errorMessage(err)}`)
      return null
    }
  }

  /** Member idle-boundary tail (Phase C-1): after queued deliveries were
   *  flushed without starting a new turn, offer ready board work to this idle
   *  member (auto-claim) and run a stale scan when reminders are on. */
  private async afterIdleBoundary(sessionId: string, flushed: TeamFlushResult | null): Promise<void> {
    const target = this.memberNoticeTarget(sessionId)
    if (!target) return
    if (flushed?.status !== 'delivered') {
      const state = this.host.sessionState(sessionId)
      if (
        state
        && !state.terminated
        && !state.slept
        && state.running === true
        && state.turnInFlight !== true
        && state.phase !== 'working'
      ) {
        await this.maybeAutoClaim(target.rootId, sessionId)
      }
    }
    if (this.settingsOf(target.rootId).staleReminders) {
      void this.scanStale(target.rootId).catch((err) => {
        log.warn(`[team ${target.rootId}] stale scan after idle failed: ${errorMessage(err)}`)
      })
    }
  }

  /** Internal port entry point for the task tool: trigger auto-claim after a
   *  TaskCreated hook allowed a deferred unowned create (either the lead or a
   *  teammate session may create an unowned task). Returns the claimed task,
   *  or null when nothing was claimable. */
  async autoClaimBoard(callerId: string): Promise<TeamTask | null> {
    const actor = this.requireEnabledActor(callerId)
    return this.maybeAutoClaim(actor.rootId)
  }

  /** Opt-in auto-claim (Phase C-1): hand the first ready unowned pending task
   *  to an idle teammate. Any failure is logged and swallowed so it never
   *  blocks the settle/task mutation that triggered it. The claim is atomic
   *  inside mutateRecord; delivery happens after the store lock is released. */
  async maybeAutoClaim(rootId: string, preferredMemberId?: string): Promise<TeamTask | null> {
    if (this.teardownRoots.has(rootId)) return null
    if (!this.settingsOf(rootId).autoClaim) return null
    try {
      const record = await this.readRecord(rootId)
      if (!record || record.autoClaim !== true || !this.host.isTeamEnabled(rootId)) return null
      if (!pickAutoClaimTask(record.tasks)) return null
      const members = this.host.listMembers(rootId)
      const approvedShutdown = new Set(
        (record.shutdownRequests ?? [])
          .filter((request) => request.state === 'approved')
          .map((request) => request.memberId),
      )
      const claimable = (member: TeamMemberBinding): boolean => {
        const state = this.host.sessionState(member.id)
        if (!state) return false
        if (state.id === rootId || state.teamRootId !== rootId || state.teamName !== member.name) return false
        if (state.running !== true || state.slept === true || state.terminated === true) return false
        if (state.turnInFlight === true || state.phase === 'working') return false
        if ((state.pendingPermissionCount ?? 0) > 0) return false
        if (approvedShutdown.has(member.id)) return false
        if ((this.pendingDeliveries.get(member.id)?.length ?? 0) > 0) return false
        // A member already working on an in_progress task is not idle for a
        // second one; pending_review does not block. The mutator re-checks this
        // atomically against the live draft.
        if (record.tasks.some(
          (task) => task.deletedAt === undefined
            && task.owner === member.name
            && task.status === 'in_progress',
        )) return false
        return true
      }
      const member = preferredMemberId !== undefined
        ? members.find((candidate) => candidate.id === preferredMemberId && claimable(candidate))
        : members.find(claimable)
      if (!member) return null
      const claimed = await this.mutateRecord(rootId, (draft) => {
        if (draft.autoClaim !== true) return null
        const task = pickAutoClaimTask(draft.tasks)
        if (!task) return null
        if (draft.tasks.some(
          (candidate) => candidate.deletedAt === undefined
            && candidate.owner === member.name
            && candidate.status === 'in_progress',
        )) return null
        const now = Date.now()
        task.owner = member.name
        task.status = 'in_progress'
        task.updatedAt = now
        task.revision += 1
        return structuredClone(task)
      })
      if (!claimed) return null
      await this.broadcastSnapshot(rootId)
      const body = formatTaskAutoClaimText(claimed)
      try {
        await this.deliverAndRecord(rootId, {
          targetId: member.id,
          targetName: member.name,
          kind: 'message',
          from: TEAM_LEAD_NAME,
          text: formatTeamMessageText(TEAM_LEAD_NAME, body),
          messageText: body,
        })
      } catch (err) {
        log.warn(`[team ${rootId}] auto-claim delivery to "${member.name}" failed: ${errorMessage(err)}`)
      }
      return claimed
    } catch (err) {
      log.warn(`[team ${rootId}] auto-claim failed: ${errorMessage(err)}`)
      return null
    }
  }

  /** Re-read one task after auto-claim so callers return the current board
   *  state (a freshly created/updated ready task may have been claimed). */
  private async latestTaskClone(rootId: string, taskId: string): Promise<TeamTask | null> {
    try {
      const record = await this.store.read(rootId)
      this.noteSettings(rootId, record)
      const task = record?.tasks.find((candidate) => candidate.id === taskId && candidate.deletedAt === undefined)
      return task ? structuredClone(task) : null
    } catch {
      return null
    }
  }

  /** Fail and drop queued team deliveries for a session (delete / sleep /
   *  unload / pump exit). Deliberately does NOT take deliveryOps: callers may
   *  hold the session opLock, so the inbox is mutated synchronously (epoch
   *  bump + delete) before any awaited store write. */
  async discardPendingForSession(sessionId: string, reason: string): Promise<void> {
    this.deliveryEpochs.set(sessionId, (this.deliveryEpochs.get(sessionId) ?? 0) + 1)
    this.memberReportedToLead.delete(sessionId)
    const pending = this.pendingDeliveries.get(sessionId)
    if (!pending || pending.length === 0) return
    this.pendingDeliveries.delete(sessionId)
    await this.markPendingFailed(pending, reason)
  }

  private dropPendingForRoot(rootId: string, reason: string): void {
    this.rootEpochs.set(rootId, (this.rootEpochs.get(rootId) ?? 0) + 1)
    for (const [targetId, items] of [...this.pendingDeliveries]) {
      const kept = items.filter((item) => item.rootId !== rootId)
      if (kept.length === items.length) continue
      this.deliveryEpochs.set(targetId, (this.deliveryEpochs.get(targetId) ?? 0) + 1)
      if (kept.length > 0) this.pendingDeliveries.set(targetId, kept)
      else this.pendingDeliveries.delete(targetId)
      log.warn(`[team ${rootId}] dropped ${items.length - kept.length} queued team delivery item(s): ${reason}`)
    }
    for (const [sessionId, root] of [...this.memberReportedToLead]) {
      if (root === rootId) this.memberReportedToLead.delete(sessionId)
    }
  }

  /** Called by the host when a member's first pending approval of a wait burst
   *  appears. Records/delivers one notice to the lead; the lead model cannot
   *  approve requests (the user answers them on the Team page). */
  async onMemberWaitingApproval(sessionId: string, requestLabel: string): Promise<void> {
    const target = this.memberNoticeTarget(sessionId)
    if (!target) return
    this.pushTeamEvents(target.rootId, [{
      kind: 'approval',
      member: target.name,
      summary: `teammate "${target.name}" is waiting for approval: ${clipSummary(requestLabel, 120)}`,
    }])
    const text = formatTeamApprovalNoticeText(target.name, requestLabel)
    await this.deliverAndRecord(target.rootId, {
      targetId: target.rootId,
      targetName: TEAM_LEAD_NAME,
      text,
      messageText: text,
      kind: 'notice',
      from: target.name,
    })
  }

  /** Release tasks owned by a deleted member and prune its shutdown requests:
   *  pending/in_progress tasks go back to the unowned pending pool; a
   *  pending_review task keeps its review state and report with the stale owner
   *  cleared (the lead can still accept or request changes; request_changes
   *  returns it to the unowned in-progress state for reassignment/claim).
   *  completed/cancelled history keeps the owner name. Message records are
   *  retained. Shutdown requests are matched by member id (preferred) and by
   *  the member name (legacy / renamed records). */
  async handleMemberRemoved(rootId: string, name: string, memberId?: string): Promise<void> {
    if (!name && !memberId) return
    let record: TeamRecord | null
    try {
      record = await this.store.read(rootId)
      this.noteSettings(rootId, record)
    } catch (err) {
      if (err instanceof TeamStoreCorruptError) {
        log.warn(`[team ${rootId}] member-removal task release skipped (${err.message})`)
        return
      }
      throw err
    }
    if (!record) return
    this.pushTeamEvents(rootId, [{
      kind: 'member',
      member: name,
      summary: `teammate "${name}" removed`,
    }])
    const ownsOpenTask = record.tasks.some(
      (t) => t.deletedAt === undefined && t.owner === name
        && (t.status === 'pending' || t.status === 'in_progress' || t.status === 'pending_review'),
    )
    const matchesRemovedMember = (request: { memberId: string; memberName: string }): boolean =>
      (memberId !== undefined && request.memberId === memberId)
      || (name !== '' && request.memberName === name)
    const matchesRemoved = (request: TeamShutdownRequest): boolean => matchesRemovedMember(request)
    const hasShutdownRequests = (record.shutdownRequests ?? []).some(matchesRemoved)
    const hasPermissionRequests = (record.permissionRequests ?? []).some(matchesRemovedMember)
    if (!ownsOpenTask && !hasShutdownRequests && !hasPermissionRequests) {
      await this.maybeAutoClaim(rootId)
      return
    }
    await this.mutateRecord(rootId, (draft) => {
      const now = Date.now()
      for (const task of draft.tasks) {
        if (task.deletedAt !== undefined) continue
        if (task.owner !== name) continue
        if (task.status === 'pending_review') {
          delete task.owner
          task.revision += 1
          task.updatedAt = now
          continue
        }
        if (task.status !== 'pending' && task.status !== 'in_progress') continue
        task.owner = undefined
        task.status = 'pending'
        task.revision += 1
        task.updatedAt = now
      }
      if (draft.shutdownRequests) {
        this.setShutdownRequests(draft, draft.shutdownRequests.filter((request) => !matchesRemoved(request)))
      }
      if (draft.permissionRequests) {
        this.setPermissionRequests(draft, draft.permissionRequests.filter((request) => !matchesRemovedMember(request)))
      }
    })
    await this.broadcastSnapshot(rootId)
    await this.maybeAutoClaim(rootId)
  }

  // ── permission collaboration (Phase C-2) ─────────────────────────

  /** Trimmed, bounded permission-request / decision reason. Absent or blank
   *  → undefined; non-string or over-long → TEAM_PERMISSION_INVALID. */
  private normalizePermissionReason(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined
    if (typeof raw !== 'string') throw new TeamError('TEAM_PERMISSION_INVALID', 'reason must be a string', 400)
    const value = raw.trim()
    if (value.length > TEAM_PERMISSION_REASON_MAX) {
      throw new TeamError('TEAM_PERMISSION_INVALID', `reason exceeds ${TEAM_PERMISSION_REASON_MAX} characters`, 400)
    }
    return value || undefined
  }

  /** Cap permission requests like shutdown requests: oldest rejected first,
   *  then oldest overall. */
  private capPermissionRequests(list: TeamPermissionRequest[]): TeamPermissionRequest[] {
    const out = [...list]
    while (out.length > TEAM_PERMISSION_REQUESTS_MAX) {
      const rejectedIndex = out.findIndex((request) => request.state === 'rejected')
      if (rejectedIndex >= 0) {
        out.splice(rejectedIndex, 1)
        continue
      }
      let oldestIndex = 0
      for (let i = 1; i < out.length; i++) {
        if (out[i]!.requestedAt < out[oldestIndex]!.requestedAt) oldestIndex = i
      }
      out.splice(oldestIndex, 1)
    }
    return out
  }

  private setPermissionRequests(draft: TeamRecord, list: TeamPermissionRequest[]): void {
    if (list.length > 0) draft.permissionRequests = list
    else delete draft.permissionRequests
  }

  /** Shared member-state guard for permission targets: missing → 404
   *  TEAM_MEMBER_NOT_FOUND (or 409 TEAM_PERMISSION_NOT_FOUND when resolving a
   *  stored request); terminated / hosted elsewhere → TEAM_TARGET_UNAVAILABLE. */
  private assertPermissionMemberState(
    state: TeamHostSessionState | undefined,
    name: string,
    missingCode: 'TEAM_MEMBER_NOT_FOUND' | 'TEAM_PERMISSION_NOT_FOUND',
  ): TeamHostSessionState {
    if (!state) {
      throw new TeamError(
        missingCode,
        `team member "${name}" not found`,
        missingCode === 'TEAM_MEMBER_NOT_FOUND' ? 404 : 409,
      )
    }
    if (state.terminated) {
      throw new TeamError('TEAM_TARGET_UNAVAILABLE', `teammate "${name}" is terminated`, 409)
    }
    if (state.hostedElsewhere) {
      throw new TeamError(
        'TEAM_TARGET_UNAVAILABLE',
        `teammate "${name}" is live in another host instance (web or desktop); cross-host team control is not supported`,
        409,
      )
    }
    return state
  }

  /** A preset-pinned permission mode cannot be changed until the agent is. */
  private assertModeNotPinned(name: string, state: TeamHostSessionState): void {
    if (state.agentPermissionPin === undefined) return
    throw new TeamError(
      'TEAM_PERMISSION_PINNED',
      `teammate "${name}" has its permission mode pinned by its agent preset; change or clear the agent first`,
      409,
    )
  }

  /** Lead proposals / approvals may not widen a mode beyond the lead's own
   *  effective mode (ask < auto < bypass). A preset pin wins at runtime, so
   *  the pin is the lead's effective mode when present (mirrors
   *  `effectiveStartAsAgent`). The user's direct switch is not capped. */
  private assertModeAllowedForLead(
    rootId: string,
    requested: TeamMemberPermissionMode,
    message: (leadMode: string) => string,
  ): void {
    const lead = this.host.sessionState(rootId)
    const leadMode = lead?.agentPermissionPin ?? lead?.permissionMode ?? 'default'
    if (teamPermissionModeRank(requested) > teamPermissionModeRank(leadMode)) {
      throw new TeamError('TEAM_PERMISSION_INVALID', message(leadMode), 400)
    }
  }

  /** Best-effort lead notice for a permission decision / direct change. MUST
   *  be called outside `runExclusive(root)`: delivering to the lead takes
   *  opLock(root). Never throws. */
  private async notifyPermissionDecision(
    rootId: string,
    memberName: string,
    text: string,
    label: string,
  ): Promise<void> {
    try {
      await this.deliverAndRecord(rootId, {
        targetId: rootId,
        targetName: TEAM_LEAD_NAME,
        kind: 'notice',
        from: memberName,
        text,
        messageText: text,
      })
    } catch (err) {
      log.warn(`[team ${rootId}] ${label} notice failed: ${errorMessage(err)}`)
    }
  }

  /** Allowed-path candidates must be existing directories; `invalid` is the
   *  proposal-time code, `apply` the approval-time code. */
  private async assertPermissionDirectory(path: string, mode: 'invalid' | 'apply'): Promise<void> {
    let info: Awaited<ReturnType<typeof fs.stat>>
    try {
      info = await fs.stat(path)
    } catch {
      throw mode === 'invalid'
        ? new TeamError('TEAM_PERMISSION_INVALID', `allowedPath "${path}" does not exist or is not a directory`, 400)
        : new TeamError('TEAM_PERMISSION_APPLY_FAILED', `allowed path "${path}" no longer exists`, 409)
    }
    if (!info.isDirectory()) {
      throw mode === 'invalid'
        ? new TeamError('TEAM_PERMISSION_INVALID', `allowedPath "${path}" is not a directory`, 400)
        : new TeamError('TEAM_PERMISSION_APPLY_FAILED', `allowed path "${path}" is no longer a directory`, 409)
    }
  }

  /** Realpath of an existing path, falling back to its lexical resolution
   *  (a missing allowed root grants nothing, so comparing its lexical form
   *  is sufficient for the "already allowed" check). */
  private async realOrResolved(path: string): Promise<string> {
    const absolute = resolve(path)
    try {
      return await fs.realpath(absolute)
    } catch {
      return absolute
    }
  }

  /** Canonicalize an allowed-path candidate for the member's allowlist.
   *  The path-fence resolves containment roots with realpath, so a symlink or
   *  junction such as `cwd/link → C:\` would otherwise pass a lexical check
   *  and then grant the real target. The returned canonical (realpath) form
   *  is what gets stored, shown, and applied — `mode` picks the error code
   *  (proposal-time `invalid` vs approval-time `apply`). */
  private async canonicalPermissionPath(
    state: TeamHostSessionState,
    raw: unknown,
    mode: 'invalid' | 'apply',
  ): Promise<string> {
    const deny = (message: string): TeamError =>
      mode === 'invalid'
        ? new TeamError('TEAM_PERMISSION_INVALID', message, 400)
        : new TeamError('TEAM_PERMISSION_APPLY_FAILED', message, 409)
    if (typeof raw !== 'string' || !raw.trim()) throw deny('allowedPath must be a non-empty string')
    const normalized = normalizeAdditionalDirectories(state.baseCwd, [raw])
    if (!normalized || normalized.length === 0) throw deny('allowedPath is not a valid path')
    const path = normalized[0]!
    if (path.length > TEAM_PERMISSION_PATH_MAX) {
      throw deny(`allowedPath exceeds ${TEAM_PERMISSION_PATH_MAX} characters`)
    }
    await this.assertPermissionDirectory(path, mode)
    let real: string
    try {
      real = await fs.realpath(path)
    } catch {
      throw deny(`allowedPath "${path}" cannot be resolved`)
    }
    if (real.length > TEAM_PERMISSION_PATH_MAX) {
      throw deny(`allowedPath exceeds ${TEAM_PERMISSION_PATH_MAX} characters`)
    }
    if (dirname(real) === real) throw deny('allowedPath must not be a filesystem root')
    if (state.baseCwd !== undefined && samePath(real, await this.realOrResolved(state.baseCwd))) {
      throw deny('allowedPath is already covered by the session working directory')
    }
    for (const dir of state.additionalDirectories ?? []) {
      if (samePath(real, await this.realOrResolved(dir))) {
        throw deny(`allowedPath "${real}" is already allowed`)
      }
    }
    return real
  }

  /** Lead-only proposal: the lead model may ask the user to widen one
   *  teammate's permission mode or allowed directories. This never changes
   *  any session configuration — only the user's approve route applies it. */
  async requestPermission(callerId: string, input: TeamPermissionRequestInput): Promise<TeamPermissionRequest> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    const name = this.normalizeMemberTargetName(input.member)
    const reason = this.normalizePermissionReason(input.reason)
    const hasMode = input.permissionMode !== undefined && input.permissionMode !== null
    const hasPath = input.allowedPath !== undefined && input.allowedPath !== null
    if (hasMode === hasPath) {
      throw new TeamError('TEAM_PERMISSION_INVALID', 'provide exactly one of permissionMode or allowedPath', 400)
    }
    const member = this.requireTeamMember(actor.rootId, name)
    const state = this.assertPermissionMemberState(this.host.sessionState(member.id), name, 'TEAM_MEMBER_NOT_FOUND')
    let payload: { permissionMode?: TeamMemberPermissionMode; allowedPath?: string }
    if (hasMode) {
      if (!isTeamMemberPermissionMode(input.permissionMode)) {
        throw new TeamError(
          'TEAM_PERMISSION_INVALID',
          'permissionMode must be "default", "auto" or "bypassPermissions"',
          400,
        )
      }
      const requested = input.permissionMode
      this.assertModeNotPinned(name, state)
      if ((state.permissionMode ?? 'default') === requested) {
        throw new TeamError('TEAM_PERMISSION_INVALID', `teammate "${name}" is already in that mode`, 400)
      }
      this.assertModeAllowedForLead(
        actor.rootId,
        requested,
        (leadMode) =>
          `requested permission mode "${requested}" is broader than the lead's effective mode "${leadMode}"; ` +
          'the lead cannot widen permissions beyond its own (the user can change it directly from the Team page)',
      )
      payload = { permissionMode: requested }
    } else {
      payload = { allowedPath: await this.canonicalPermissionPath(state, input.allowedPath, 'invalid') }
    }

    return this.runExclusive(actor.rootId, async () => {
      const currentActor = this.requireEnabledActor(callerId)
      this.requireLead(currentActor)
      if (!this.host.isTeamEnabled(currentActor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const currentMember = this.requireTeamMember(currentActor.rootId, name)
      const currentState = this.assertPermissionMemberState(
        this.host.sessionState(currentMember.id),
        name,
        'TEAM_MEMBER_NOT_FOUND',
      )
      if (payload.permissionMode !== undefined) this.assertModeNotPinned(name, currentState)
      const id = `perm-${randomBytes(4).toString('hex')}`
      const requested: TeamPermissionRequest = {
        id,
        kind: payload.permissionMode !== undefined ? 'permission_mode' : 'allowed_path',
        memberId: currentMember.id,
        memberName: currentMember.name,
        ...(payload.permissionMode !== undefined ? { permissionMode: payload.permissionMode } : {}),
        ...(payload.allowedPath !== undefined ? { allowedPath: payload.allowedPath } : {}),
        ...(reason !== undefined ? { reason } : {}),
        state: 'pending',
        requestedAt: Date.now(),
      }
      const saved = await this.mutateRecord(currentActor.rootId, (draft) => {
        const rest = (draft.permissionRequests ?? []).filter((existing) => {
          if (existing.state !== 'pending') return true
          if (existing.memberId !== currentMember.id) return true
          if (existing.kind !== requested.kind) return true
          if (requested.kind === 'allowed_path') return existing.allowedPath !== requested.allowedPath
          return false
        })
        this.setPermissionRequests(draft, this.capPermissionRequests([...rest, requested]))
        return structuredClone(requested)
      })
      await this.broadcastSnapshot(currentActor.rootId)
      return saved
    })
  }

  /** User-only direct permission-mode switch for one teammate (Team page
   *  member menu). Not capped by the lead's mode: the user is the decider.
   *  Supersedes any pending permission-mode proposal for that member and
   *  notifies the lead AFTER leaving the root-exclusive section. */
  async setMemberPermissionMode(
    callerId: string,
    memberId: string,
    mode: unknown,
  ): Promise<TeamSnapshot> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    if (!isTeamMemberPermissionMode(mode)) {
      throw new TeamError(
        'TEAM_PERMISSION_INVALID',
        'permission mode must be "default", "auto" or "bypassPermissions"',
        400,
      )
    }
    const member = this.host.listMembers(actor.rootId).find((candidate) => candidate.id === memberId)
    if (!member) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
    const state = this.assertPermissionMemberState(
      this.host.sessionState(memberId),
      member.name,
      'TEAM_MEMBER_NOT_FOUND',
    )
    this.assertModeNotPinned(member.name, state)

    let noticeMemberName = member.name
    let changed = false
    await this.runExclusive(actor.rootId, async () => {
      if (!this.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const current = this.host.listMembers(actor.rootId).find((candidate) => candidate.id === memberId)
      if (!current) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
      const currentState = this.assertPermissionMemberState(
        this.host.sessionState(memberId),
        current.name,
        'TEAM_MEMBER_NOT_FOUND',
      )
      this.assertModeNotPinned(current.name, currentState)
      noticeMemberName = current.name
      const alreadyInMode = (currentState.permissionMode ?? 'default') === mode
      const record = await this.readRecord(actor.rootId)
      const hasPending = (record?.permissionRequests ?? []).some(
        (request) =>
          request.memberId === memberId && request.kind === 'permission_mode' && request.state === 'pending',
      )
      // Nothing to apply and nothing to supersede: no store write, no notice.
      if (alreadyInMode && !hasPending) return
      if (!alreadyInMode) {
        try {
          await this.host.setMemberPermissionMode(memberId, mode)
        } catch (err) {
          if (err instanceof TeamError) throw err
          throw new TeamError(
            'TEAM_PERMISSION_APPLY_FAILED',
            `failed to change permission mode: ${errorMessage(err)}`,
            409,
          )
        }
      }
      // Supersede pending proposals even when the mode is already applied: a
      // previous attempt may have changed the host mode and then failed to
      // persist the record, so a retry must still close the stale proposal.
      const now = Date.now()
      await this.mutateRecord(actor.rootId, (draft) => {
        for (const request of draft.permissionRequests ?? []) {
          if (request.memberId !== memberId || request.kind !== 'permission_mode' || request.state !== 'pending') continue
          request.state = 'rejected'
          request.responseReason = 'superseded by a direct permission-mode change'
          request.respondedAt = now
        }
      })
      await this.broadcastSnapshot(actor.rootId)
      changed = true
    })
    if (changed) {
      await this.notifyPermissionDecision(
        actor.rootId,
        noticeMemberName,
        formatTeamPermissionModeChangeText(noticeMemberName, mode),
        'permission-mode change',
      )
    }
    return this.buildSnapshot(actor.rootId)
  }

  /** User-only post-spawn member configuration edit (Phase C-4): forwards the
   *  patch to the host under the root-exclusive section (the host resolves,
   *  validates and applies it to the member session or stored meta), then
   *  notifies the lead outside the lock when any base field changed. Never
   *  mutates the team record, permission mode, name or tasks. */
  async setMemberConfig(
    callerId: string,
    memberId: string,
    patch: TeamMemberConfigPatch,
  ): Promise<void> {
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    const member = this.host.listMembers(actor.rootId).find((candidate) => candidate.id === memberId)
    if (!member) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
    this.assertPermissionMemberState(this.host.sessionState(memberId), member.name, 'TEAM_MEMBER_NOT_FOUND')

    let changed: TeamMemberConfigChange = {}
    let noticeName = member.name
    await this.runExclusive(actor.rootId, async () => {
      if (!this.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const current = this.host.listMembers(actor.rootId).find((candidate) => candidate.id === memberId)
      if (!current) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
      this.assertPermissionMemberState(
        this.host.sessionState(memberId),
        current.name,
        'TEAM_MEMBER_NOT_FOUND',
      )
      noticeName = current.name
      changed = await this.host.updateMemberConfig(memberId, patch)
    })

    if (Object.keys(changed).length > 0) {
      await this.notifyPermissionDecision(
        actor.rootId,
        noticeName,
        formatTeamMemberConfigChangeText(noticeName, changed),
        'member config change',
      )
    }
  }

  /** User-only approval of a pending permission request: applies the host
   *  action inside the root-exclusive section, marks the request approved,
   *  then notifies the lead AFTER leaving the section. Any host/validation
   *  failure leaves the request pending. */
  async approvePermissionRequest(callerId: string, requestId: string): Promise<{ request: TeamPermissionRequest }> {
    const id = typeof requestId === 'string' ? requestId.trim() : ''
    if (!id) throw new TeamError('TEAM_PERMISSION_INVALID', 'requestId is required', 400)
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    const rootId = actor.rootId
    const approved = await this.runExclusive(rootId, async () => {
      if (!this.host.isTeamEnabled(rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const record = await this.readRecord(rootId)
      if (!record) throw new TeamError('TEAM_PERMISSION_NOT_FOUND', `permission request ${id} not found`, 409)
      const request = record.permissionRequests?.find((candidate) => candidate.id === id)
      if (!request || request.state !== 'pending') {
        throw new TeamError('TEAM_PERMISSION_NOT_FOUND', `permission request ${id} not found or already handled`, 409)
      }
      const member = this.host.listMembers(rootId).find((candidate) => candidate.id === request.memberId)
      if (!member) throw new TeamError('TEAM_PERMISSION_NOT_FOUND', `team member ${request.memberId} not found`, 409)
      const state = this.assertPermissionMemberState(
        this.host.sessionState(request.memberId),
        member.name,
        'TEAM_PERMISSION_NOT_FOUND',
      )
      if (request.kind === 'permission_mode') {
        this.assertModeNotPinned(member.name, state)
        const requested = request.permissionMode
        if (!isTeamMemberPermissionMode(requested)) {
          throw new TeamError('TEAM_PERMISSION_INVALID', 'stored permission mode is not valid', 400)
        }
        this.assertModeAllowedForLead(
          rootId,
          requested,
          (leadMode) =>
            `requested permission mode "${requested}" is broader than the lead's current effective mode "${leadMode}"`,
        )
        try {
          await this.host.setMemberPermissionMode(request.memberId, requested)
        } catch (err) {
          if (err instanceof TeamError) throw err
          throw new TeamError(
            'TEAM_PERMISSION_APPLY_FAILED',
            `failed to apply permission mode: ${errorMessage(err)}`,
            409,
          )
        }
      } else {
        const path = request.allowedPath
        if (typeof path !== 'string' || !path) {
          throw new TeamError('TEAM_PERMISSION_APPLY_FAILED', 'stored allowed path is missing', 409)
        }
        // Re-run the full canonical validation at decision time: the proposed
        // path was stored as its realpath, so any symlink/junction swap or
        // hand-edited store entry that no longer resolves to the approved
        // target (or is now a root / cwd / already allowed) is refused.
        const canonical = await this.canonicalPermissionPath(state, path, 'apply')
        if (!samePath(canonical, path)) {
          throw new TeamError(
            'TEAM_PERMISSION_APPLY_FAILED',
            `allowed path "${path}" now resolves to "${canonical}"; ask the lead to propose it again`,
            409,
          )
        }
        try {
          await this.host.addMemberAllowedPath(request.memberId, canonical)
        } catch (err) {
          if (err instanceof TeamError) throw err
          throw new TeamError(
            'TEAM_PERMISSION_APPLY_FAILED',
            `failed to add allowed path: ${errorMessage(err)}`,
            409,
          )
        }
      }
      // Host apply runs before the record mutation. Both host actions are
      // idempotent (set mode / add an already-present path), so if the record
      // write fails the request stays pending and a retry converges; a user
      // can also reject it.
      const now = Date.now()
      const saved = await this.mutateRecord(rootId, (draft) => {
        const target = draft.permissionRequests?.find((candidate) => candidate.id === id)
        if (!target || target.state !== 'pending') {
          throw new TeamError(
            'TEAM_PERMISSION_NOT_FOUND',
            `permission request ${id} was handled or superseded before approval`,
            409,
          )
        }
        target.state = 'approved'
        target.respondedAt = now
        return structuredClone(target)
      })
      await this.broadcastSnapshot(rootId)
      return saved
    })
    await this.notifyPermissionDecision(
      rootId,
      approved.memberName,
      formatTeamPermissionDecisionText(approved.memberName, approved, 'approved'),
      'permission approval',
    )
    return { request: approved }
  }

  /** User-only rejection of a pending permission request (optional bounded
   *  reason), then a best-effort notice to the lead outside the section. */
  async rejectPermissionRequest(
    callerId: string,
    requestId: string,
    input: TeamPermissionDecisionInput = {},
  ): Promise<{ request: TeamPermissionRequest }> {
    const id = typeof requestId === 'string' ? requestId.trim() : ''
    if (!id) throw new TeamError('TEAM_PERMISSION_INVALID', 'requestId is required', 400)
    const reason = this.normalizePermissionReason(input?.reason)
    const actor = this.requireEnabledActor(callerId)
    this.requireLead(actor)
    const rootId = actor.rootId
    const rejected = await this.runExclusive(rootId, async () => {
      if (!this.host.isTeamEnabled(rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const record = await this.readRecord(rootId)
      if (!record) throw new TeamError('TEAM_PERMISSION_NOT_FOUND', `permission request ${id} not found`, 409)
      const now = Date.now()
      const saved = await this.mutateRecord(rootId, (draft) => {
        const target = draft.permissionRequests?.find((candidate) => candidate.id === id)
        if (!target || target.state !== 'pending') {
          throw new TeamError('TEAM_PERMISSION_NOT_FOUND', `permission request ${id} not found or already handled`, 409)
        }
        target.state = 'rejected'
        if (reason !== undefined) target.responseReason = reason
        target.respondedAt = now
        return structuredClone(target)
      })
      await this.broadcastSnapshot(rootId)
      return saved
    })
    await this.notifyPermissionDecision(
      rootId,
      rejected.memberName,
      formatTeamPermissionDecisionText(rejected.memberName, rejected, 'rejected', reason),
      'permission rejection',
    )
    return { request: rejected }
  }

  // ── task board ───────────────────────────────────────────────────

  private normalizeSubject(raw: unknown): string {
    if (typeof raw !== 'string') throw new TeamError('TEAM_TASK_INVALID', 'subject must be a string', 400)
    const value = raw.trim()
    if (!value) throw new TeamError('TEAM_TASK_INVALID', 'subject must not be empty', 400)
    if (value.length > TEAM_TASK_SUBJECT_MAX) {
      throw new TeamError('TEAM_TASK_INVALID', `subject exceeds ${TEAM_TASK_SUBJECT_MAX} characters`, 400)
    }
    return value
  }

  private normalizeDescription(raw: unknown): string {
    if (raw === undefined || raw === null) return ''
    if (typeof raw !== 'string') throw new TeamError('TEAM_TASK_INVALID', 'description must be a string', 400)
    if (raw.length > TEAM_TASK_DESCRIPTION_MAX) {
      throw new TeamError('TEAM_TASK_INVALID', `description exceeds ${TEAM_TASK_DESCRIPTION_MAX} characters`, 400)
    }
    return raw
  }

  private normalizeWriteScopes(raw: unknown): string[] {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw) || !raw.every((s) => typeof s === 'string')) {
      throw new TeamError('TEAM_TASK_INVALID', 'writeScopes must be an array of strings', 400)
    }
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of raw as string[]) {
      const rawScope = item.trim()
      if (!rawScope) continue
      if (rawScope.length > TEAM_TASK_WRITE_SCOPE_MAX_LEN) {
        throw new TeamError('TEAM_TASK_INVALID', `writeScope exceeds ${TEAM_TASK_WRITE_SCOPE_MAX_LEN} characters`, 400)
      }
      const normalized = normalizeTeamWriteScopePattern(rawScope)
      if (!normalized.ok) {
        throw new TeamError('TEAM_TASK_INVALID', `invalid writeScope "${rawScope}": ${normalized.error}`, 400)
      }
      const scope = normalized.scope
      if (seen.has(scope)) continue
      seen.add(scope)
      out.push(scope)
      if (out.length > TEAM_TASK_WRITE_SCOPES_MAX) {
        throw new TeamError('TEAM_TASK_INVALID', `writeScopes exceeds ${TEAM_TASK_WRITE_SCOPES_MAX} entries`, 400)
      }
    }
    return out
  }

  /** Normalize optional task acceptance criteria: strings only, trimmed, empty
   *  entries dropped, duplicates removed preserving order, bounded in count and
   *  item length. Returns [] when absent. */
  private normalizeAcceptanceCriteria(raw: unknown): string[] {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw) || !raw.every((item) => typeof item === 'string')) {
      throw new TeamError('TEAM_TASK_INVALID', 'acceptanceCriteria must be an array of strings', 400)
    }
    const out: string[] = []
    const seen = new Set<string>()
    for (const rawItem of raw as string[]) {
      const item = rawItem.trim()
      if (!item) continue
      if (item.length > TEAM_TASK_ACCEPTANCE_ITEM_MAX) {
        throw new TeamError('TEAM_TASK_INVALID', `acceptanceCriteria entry exceeds ${TEAM_TASK_ACCEPTANCE_ITEM_MAX} characters`, 400)
      }
      if (seen.has(item)) continue
      seen.add(item)
      out.push(item)
      if (out.length > TEAM_TASK_ACCEPTANCE_MAX) {
        throw new TeamError('TEAM_TASK_INVALID', `acceptanceCriteria exceeds ${TEAM_TASK_ACCEPTANCE_MAX} entries`, 400)
      }
    }
    return out
  }

  private normalizeDependencyIds(raw: unknown): string[] {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw) || !raw.every((s) => typeof s === 'string')) {
      throw new TeamError('TEAM_TASK_INVALID', 'blockedBy must be an array of task ids', 400)
    }
    const out: string[] = []
    for (const rawId of raw as string[]) {
      const id = rawId.trim()
      if (!id) continue
      if (out.includes(id)) continue
      out.push(id)
    }
    return out
  }

  private normalizeOwner(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined
    if (typeof raw !== 'string') throw new TeamError('TEAM_TASK_INVALID', 'owner must be a string', 400)
    const value = raw.trim()
    return value || undefined
  }

  /** Trimmed non-empty report text (summary / blocker / question) with a
   *  per-field cap. Absent, blank or over-long text is TEAM_REPORT_INVALID. */
  private normalizeReportText(raw: unknown, field: 'summary' | 'blocker' | 'question'): string {
    if (typeof raw !== 'string') {
      throw new TeamError('TEAM_REPORT_INVALID', `${field} must be a string`, 400)
    }
    const value = raw.trim()
    if (!value) throw new TeamError('TEAM_REPORT_INVALID', `${field} must not be empty`, 400)
    const max = field === 'summary' ? TEAM_REPORT_SUMMARY_MAX : TEAM_REPORT_FIELD_MAX
    if (value.length > max) {
      throw new TeamError('TEAM_REPORT_INVALID', `${field} exceeds ${max} characters`, 400)
    }
    return value
  }

  private isPlainRecord(raw: unknown): raw is Record<string, unknown> {
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
  }

  /** Strict evidence validation/normalization for a report: `files` and `tests`
   *  are trimmed, empty entries dropped, count/length capped; unknown keys and
   *  wrong types are TEAM_REPORT_INVALID. Returns undefined when nothing valid
   *  remains. */
  private normalizeReportEvidence(raw: unknown): TeamReportEvidence | undefined {
    if (raw === undefined || raw === null) return undefined
    if (!this.isPlainRecord(raw)) {
      throw new TeamError('TEAM_REPORT_INVALID', 'evidence must be an object', 400)
    }
    for (const key of Object.keys(raw)) {
      if (key !== 'files' && key !== 'tests' && key !== 'commit' && key !== 'branch') {
        throw new TeamError('TEAM_REPORT_INVALID', `evidence has unknown field "${key}"`, 400)
      }
    }
    const evidence: TeamReportEvidence = {}
    if (raw.files !== undefined) {
      if (!Array.isArray(raw.files) || !raw.files.every((item) => typeof item === 'string')) {
        throw new TeamError('TEAM_REPORT_INVALID', 'evidence.files must be an array of strings', 400)
      }
      if (raw.files.length > TEAM_REPORT_EVIDENCE_FILES_MAX) {
        throw new TeamError('TEAM_REPORT_INVALID', `evidence.files exceeds ${TEAM_REPORT_EVIDENCE_FILES_MAX} entries`, 400)
      }
      const files: string[] = []
      for (const rawFile of raw.files as string[]) {
        const file = rawFile.trim()
        if (!file) continue
        if (file.length > TEAM_REPORT_EVIDENCE_ITEM_MAX) {
          throw new TeamError('TEAM_REPORT_INVALID', `evidence.files entry exceeds ${TEAM_REPORT_EVIDENCE_ITEM_MAX} characters`, 400)
        }
        files.push(file)
      }
      if (files.length > 0) evidence.files = files
    }
    if (raw.tests !== undefined) {
      if (!Array.isArray(raw.tests)) {
        throw new TeamError('TEAM_REPORT_INVALID', 'evidence.tests must be an array', 400)
      }
      if (raw.tests.length > TEAM_REPORT_EVIDENCE_TESTS_MAX) {
        throw new TeamError('TEAM_REPORT_INVALID', `evidence.tests exceeds ${TEAM_REPORT_EVIDENCE_TESTS_MAX} entries`, 400)
      }
      const tests: TeamReportTest[] = []
      for (const item of raw.tests) {
        if (!this.isPlainRecord(item)) {
          throw new TeamError('TEAM_REPORT_INVALID', 'evidence.tests entries must be { command, ok } objects', 400)
        }
        for (const key of Object.keys(item)) {
          if (key !== 'command' && key !== 'ok') {
            throw new TeamError('TEAM_REPORT_INVALID', `evidence.tests entry has unknown field "${key}"`, 400)
          }
        }
        if (typeof item.command !== 'string' || typeof item.ok !== 'boolean') {
          throw new TeamError('TEAM_REPORT_INVALID', 'evidence.tests entries must be { command, ok } objects', 400)
        }
        const command = item.command.trim()
        if (!command) {
          throw new TeamError('TEAM_REPORT_INVALID', 'evidence.tests command must not be empty', 400)
        }
        if (command.length > TEAM_REPORT_EVIDENCE_ITEM_MAX) {
          throw new TeamError('TEAM_REPORT_INVALID', `evidence.tests command exceeds ${TEAM_REPORT_EVIDENCE_ITEM_MAX} characters`, 400)
        }
        tests.push({ command, ok: item.ok })
      }
      if (tests.length > 0) evidence.tests = tests
    }
    if (raw.commit !== undefined) {
      if (typeof raw.commit !== 'string') {
        throw new TeamError('TEAM_REPORT_INVALID', 'evidence.commit must be a string', 400)
      }
      const commit = raw.commit.trim()
      if (commit.length > TEAM_REPORT_EVIDENCE_ITEM_MAX) {
        throw new TeamError('TEAM_REPORT_INVALID', `evidence.commit exceeds ${TEAM_REPORT_EVIDENCE_ITEM_MAX} characters`, 400)
      }
      if (commit) evidence.commit = commit
    }
    if (raw.branch !== undefined) {
      if (typeof raw.branch !== 'string') {
        throw new TeamError('TEAM_REPORT_INVALID', 'evidence.branch must be a string', 400)
      }
      const branch = raw.branch.trim()
      if (branch.length > TEAM_REPORT_EVIDENCE_ITEM_MAX) {
        throw new TeamError('TEAM_REPORT_INVALID', `evidence.branch exceeds ${TEAM_REPORT_EVIDENCE_ITEM_MAX} characters`, 400)
      }
      if (branch) evidence.branch = branch
    }
    return Object.keys(evidence).length > 0 ? evidence : undefined
  }

  /** Optional verification feedback for accept; blank is treated as absent. */
  private normalizeReportFeedback(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined
    if (typeof raw !== 'string') throw new TeamError('TEAM_TASK_INVALID', 'feedback must be a string', 400)
    const value = raw.trim()
    if (!value) return undefined
    if (value.length > TEAM_REPORT_FEEDBACK_MAX) {
      throw new TeamError('TEAM_TASK_INVALID', `feedback exceeds ${TEAM_REPORT_FEEDBACK_MAX} characters`, 400)
    }
    return value
  }

  private reportStatusMessage(task: TeamTask): string {
    switch (task.status) {
      case 'pending_review':
        return `task ${task.id} is already pending review — wait for the lead to accept it or request changes`
      case 'pending':
        return `task ${task.id} has not been claimed yet — claim it before reporting`
      case 'completed':
        return `task ${task.id} is already completed`
      case 'cancelled':
        return `task ${task.id} is cancelled`
      default:
        return `cannot report on a ${task.status} task`
    }
  }

  private findTask(draft: TeamRecord, taskId: string): TeamTask {
    const task = draft.tasks.find((t) => t.id === taskId && t.deletedAt === undefined)
    if (!task) throw new TeamError('TEAM_TASK_NOT_FOUND', `task ${taskId} not found`, 404)
    return task
  }

  private validateBlockedBy(draft: TeamRecord, taskId: string | undefined, blockedBy: string[]): string[] {
    const byId = new Map(draft.tasks.map((t) => [t.id, t] as const))
    for (const depId of blockedBy) {
      if (taskId !== undefined && depId === taskId) {
        throw new TeamError('TEAM_TASK_DEPENDENCY_CYCLE', 'a task cannot depend on itself', 400)
      }
      const dep = byId.get(depId)
      if (!dep || dep.deletedAt !== undefined) {
        throw new TeamError('TEAM_TASK_NOT_FOUND', `blockedBy references unknown task ${depId}`, 400)
      }
    }
    if (taskId !== undefined && dependenciesCauseCycle(draft.tasks, taskId, blockedBy)) {
      throw new TeamError('TEAM_TASK_DEPENDENCY_CYCLE', 'dependencies would create a cycle', 400)
    }
    return [...blockedBy]
  }

  private assertTaskEditable(actor: TeamActor, task: TeamTask): void {
    if (actor.role === 'lead') return
    if (task.owner !== undefined && task.owner === actor.name) return
    throw new TeamError('TEAM_TASK_UNAUTHORIZED', 'only the task owner or the lead can modify this task', 403)
  }

  private assertCas(task: TeamTask, expectedRevision: number | undefined): void {
    if (expectedRevision === undefined) return
    if (task.revision !== expectedRevision) {
      throw new TeamError(
        'TEAM_TASK_STALE_REVISION',
        `task ${task.id} revision is ${task.revision}, expected ${expectedRevision}`,
        409,
      )
    }
  }

  async createTask(
    callerId: string,
    input: TeamTaskCreateInput,
    opts?: { deferAutoClaim?: boolean },
  ): Promise<TeamTask> {
    const actor = this.requireEnabledActor(callerId)
    const subject = this.normalizeSubject(input.subject)
    const description = this.normalizeDescription(input.description)
    const writeScopes = this.normalizeWriteScopes(input.writeScopes)
    const acceptanceCriteria = this.normalizeAcceptanceCriteria(input.acceptanceCriteria)
    const rawBlockedBy = this.normalizeDependencyIds(input.blockedBy)
    const owner = this.normalizeOwner(input.owner)
    if (owner !== undefined) {
      if (actor.role !== 'lead' && owner !== actor.name) {
        throw new TeamError('TEAM_LEAD_REQUIRED', 'only the lead can assign a task to another teammate', 403)
      }
      this.assertKnownMember(actor.rootId, owner)
    }

    const task = await this.mutateRecord(actor.rootId, (draft) => {
      if (draft.tasks.filter((t) => t.deletedAt === undefined).length >= TEAM_MAX_TASKS) {
        throw new TeamError('TEAM_TASK_LIMIT', `team already has ${TEAM_MAX_TASKS} tasks`, 409)
      }
      const blockedBy = this.validateBlockedBy(draft, undefined, rawBlockedBy)
      const id = `task-${draft.nextTaskNumber}`
      draft.nextTaskNumber += 1
      const now = Date.now()
      const created: TeamTask = {
        id,
        subject,
        description,
        status: 'pending',
        ...(owner !== undefined ? { owner } : {}),
        createdBy: actor.name,
        blockedBy,
        writeScopes,
        ...(acceptanceCriteria.length > 0 ? { acceptanceCriteria } : {}),
        createdAt: now,
        updatedAt: now,
        revision: 1,
      }
      draft.tasks.push(created)
      return created
    })
    await this.broadcastSnapshot(actor.rootId)
    // Only an UNOWNED create makes new work ready for auto-claim (an owned
    // create must not wake an idle member for some other pending task). The
    // task tool defers this until its TaskCreated hook allows the creation.
    const autoClaimed = owner === undefined && opts?.deferAutoClaim !== true
      ? await this.maybeAutoClaim(actor.rootId)
      : null
    if (autoClaimed?.id === task.id) return autoClaimed
    return (await this.latestTaskClone(actor.rootId, task.id)) ?? structuredClone(task)
  }

  async listTasks(callerId: string, filter?: { status?: TeamTaskStatus; owner?: string }): Promise<TeamTask[]> {
    const actor = this.requireEnabledActor(callerId)
    if (filter?.status !== undefined && !TEAM_TASK_STATUSES.includes(filter.status)) {
      throw new TeamError('TEAM_TASK_INVALID', 'invalid task status filter', 400)
    }
    const record = await this.readRecord(actor.rootId)
    if (!record) return []
    return record.tasks
      .filter((t) => t.deletedAt === undefined)
      .filter((t) => filter?.status === undefined || t.status === filter.status)
      .filter((t) => filter?.owner === undefined || t.owner === filter.owner)
      .map((t) => structuredClone(t))
  }

  async getTask(callerId: string, taskId: string): Promise<TeamTask> {
    const actor = this.requireEnabledActor(callerId)
    const record = await this.readRecord(actor.rootId)
    if (!record) throw new TeamError('TEAM_TASK_NOT_FOUND', `task ${taskId} not found`, 404)
    const task = record.tasks.find((t) => t.id === taskId && t.deletedAt === undefined)
    if (!task) throw new TeamError('TEAM_TASK_NOT_FOUND', `task ${taskId} not found`, 404)
    return structuredClone(task)
  }

  /** Structured task report (verification loop input) from the task owner or
   *  the lead on an `in_progress` task. `done` moves the task to
   *  `pending_review`; `blocked` / `question` keep it in progress. Every report
   *  clears the previous verification, bumps the CAS revision, and — for a
   *  member reporter — records/delivers a clipped notice to the lead (delivery
   *  failure is recorded, never thrown) and suppresses that turn's duplicate
   *  completion notice. The lead's own reports send no notice. */
  async reportTask(callerId: string, input: TeamReportInput): Promise<TeamTask> {
    const actor = this.requireEnabledActor(callerId)
    const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
    if (!taskId) throw new TeamError('TEAM_TASK_INVALID', 'taskId is required', 400)
    if (!isTeamReportOutcome(input.outcome)) {
      throw new TeamError('TEAM_REPORT_INVALID', 'outcome must be one of done, blocked, question', 400)
    }
    const outcome = input.outcome
    const summary = this.normalizeReportText(input.summary, 'summary')
    let evidence = this.normalizeReportEvidence(input.evidence)
    // Worktree-isolated members: record the branch they actually worked on
    // unless the report already names one (pure session metadata, no git call).
    if (actor.role === 'member' && evidence?.branch === undefined) {
      const worktreeBranch = this.host.sessionState(actor.sessionId)?.worktreeBranch
      if (worktreeBranch) evidence = { ...(evidence ?? {}), branch: worktreeBranch }
    }
    const blocker = outcome === 'blocked' ? this.normalizeReportText(input.blocker, 'blocker') : undefined
    const question = outcome === 'question' ? this.normalizeReportText(input.question, 'question') : undefined
    const task = await this.mutateRecord(actor.rootId, (draft) => {
      const target = this.findTask(draft, taskId)
      this.assertCas(target, input.expectedRevision)
      if (actor.role !== 'lead' && target.owner !== actor.name) {
        throw new TeamError('TEAM_TASK_UNAUTHORIZED', 'only the task owner or the lead can report on this task', 403)
      }
      if (target.status !== 'in_progress') {
        throw new TeamError('TEAM_TASK_INVALID', this.reportStatusMessage(target), 409)
      }
      const now = Date.now()
      const report: TeamTaskReport = {
        outcome,
        summary,
        ...(evidence !== undefined ? { evidence } : {}),
        ...(blocker !== undefined ? { blocker } : {}),
        ...(question !== undefined ? { question } : {}),
        by: actor.name,
        at: now,
      }
      target.report = report
      delete target.verification
      if (outcome === 'done') target.status = 'pending_review'
      target.updatedAt = now
      target.revision += 1
      return target
    })
    await this.broadcastSnapshot(actor.rootId)
    if (actor.role === 'member') {
      const report = task.report
      if (report) {
        // The structured report notice replaces this turn's generic completion
        // notice; set the dedupe flag before delivery so a settle landing
        // during the await cannot double-notify.
        this.memberReportedToLead.set(actor.sessionId, actor.rootId)
        try {
          const text = formatTeamReportNoticeText(actor.name, task, report)
          await this.deliverAndRecord(actor.rootId, {
            targetId: actor.rootId,
            targetName: TEAM_LEAD_NAME,
            text,
            messageText: text,
            kind: 'notice',
            from: actor.name,
          })
        } catch (err) {
          log.warn(`[team ${actor.rootId}] report notice for "${actor.name}" failed: ${errorMessage(err)}`)
        }
      }
    }
    return structuredClone(task)
  }

  /** Internal rollback for a just-created task whose TaskCreated hook blocked
   *  (or threw). Unlike the public `delete` action this bypasses concurrent
   *  claim/ownership and dependent checks — the task never existed from the
   *  team's point of view — and drops its id from any blockedBy lists created
   *  while the hook ran. Creator or lead only; missing/already-deleted is a
   *  no-op. */
  async discardTask(callerId: string, rawTaskId: string): Promise<void> {
    const actor = this.requireEnabledActor(callerId)
    const taskId = typeof rawTaskId === 'string' ? rawTaskId.trim() : ''
    if (!taskId) throw new TeamError('TEAM_TASK_INVALID', 'taskId is required', 400)
    const changed = await this.mutateRecord(actor.rootId, (draft) => {
      const target = draft.tasks.find((t) => t.id === taskId)
      if (!target || target.deletedAt !== undefined) return false
      if (actor.role !== 'lead' && target.createdBy !== actor.name) {
        throw new TeamError('TEAM_TASK_UNAUTHORIZED', 'only the task creator or the lead can roll back this task', 403)
      }
      const now = Date.now()
      for (const other of draft.tasks) {
        if (other.id === taskId || other.deletedAt !== undefined) continue
        if (!other.blockedBy.includes(taskId)) continue
        other.blockedBy = other.blockedBy.filter((depId) => depId !== taskId)
        other.updatedAt = now
        other.revision += 1
      }
      target.deletedAt = now
      target.updatedAt = now
      target.revision += 1
      return true
    })
    if (changed) {
      await this.broadcastSnapshot(actor.rootId)
      await this.maybeAutoClaim(actor.rootId)
    }
  }

  async updateTask(callerId: string, input: TeamTaskUpdateInput): Promise<TeamTask> {
    const actor = this.requireEnabledActor(callerId)
    const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
    if (!taskId) throw new TeamError('TEAM_TASK_INVALID', 'taskId is required', 400)
    const action = input.action
    const task = await this.mutateRecord(actor.rootId, (draft) => {
      const target = this.findTask(draft, taskId)
      this.assertCas(target, input.expectedRevision)
      const now = Date.now()
      switch (action) {
        case 'claim': {
          if (target.owner !== undefined && target.owner !== actor.name && actor.role !== 'lead') {
            throw new TeamError('TEAM_TASK_UNAUTHORIZED', 'task is owned by another teammate', 403)
          }
          if (target.status === 'pending_review') {
            throw new TeamError('TEAM_TASK_INVALID', `task ${taskId} is pending review — wait for the lead to accept it or request changes`, 409)
          }
          if (target.status === 'completed' || target.status === 'cancelled') {
            throw new TeamError('TEAM_TASK_INVALID', `cannot claim a ${target.status} task`, 409)
          }
          if (taskIsBlocked(target, draft.tasks)) {
            throw new TeamError('TEAM_TASK_BLOCKED', `task ${taskId} is blocked by incomplete dependencies`, 409)
          }
          target.owner = actor.name
          target.status = 'in_progress'
          break
        }
        case 'release': {
          this.assertTaskEditable(actor, target)
          if (target.status === 'pending_review') {
            throw new TeamError('TEAM_TASK_INVALID', `cannot release task ${taskId} while it is pending review`, 409)
          }
          if (target.status === 'completed' || target.status === 'cancelled') {
            throw new TeamError('TEAM_TASK_INVALID', `cannot release a ${target.status} task`, 409)
          }
          delete target.owner
          target.status = 'pending'
          break
        }
        case 'edit': {
          // Owner changes are lead-only; this check runs before editability so
          // a member's owner-carrying edit is rejected as a whole.
          if (input.owner !== undefined) this.requireLead(actor)
          this.assertTaskEditable(actor, target)
          const hasPatch = input.subject !== undefined
            || input.description !== undefined
            || input.writeScopes !== undefined
            || input.acceptanceCriteria !== undefined
            || input.blockedBy !== undefined
            || input.owner !== undefined
          if (!hasPatch) {
            throw new TeamError(
              'TEAM_TASK_INVALID',
              'edit requires subject, description, writeScopes, acceptanceCriteria, blockedBy, or owner',
              400,
            )
          }
          if (input.owner !== undefined && target.status === 'pending_review') {
            throw new TeamError(
              'TEAM_TASK_INVALID',
              `cannot reassign task ${taskId} while it is pending review — use accept or request_changes first`,
              409,
            )
          }
          // Validate and normalize EVERY provided field before applying any of
          // them: one edit is one atomic mutation, so a failed validation must
          // leave the task untouched (TeamStore.mutate also discards on throw).
          const subject = input.subject !== undefined ? this.normalizeSubject(input.subject) : undefined
          const description = input.description !== undefined
            ? this.normalizeDescription(input.description)
            : undefined
          const writeScopes = input.writeScopes !== undefined
            ? this.normalizeWriteScopes(input.writeScopes)
            : undefined
          const criteria = input.acceptanceCriteria !== undefined
            ? this.normalizeAcceptanceCriteria(input.acceptanceCriteria)
            : undefined
          const blockedBy = input.blockedBy !== undefined
            ? this.validateBlockedBy(draft, target.id, this.normalizeDependencyIds(input.blockedBy))
            : undefined
          let owner: string | null | undefined
          if (input.owner !== undefined) {
            const nextOwner = this.normalizeOwner(input.owner)
            if (nextOwner !== undefined) this.assertKnownMember(actor.rootId, nextOwner)
            owner = nextOwner ?? null
          }

          if (subject !== undefined) target.subject = subject
          if (description !== undefined) target.description = description
          if (writeScopes !== undefined) target.writeScopes = writeScopes
          if (criteria !== undefined) {
            if (criteria.length > 0) target.acceptanceCriteria = criteria
            else delete target.acceptanceCriteria
          }
          if (blockedBy !== undefined) target.blockedBy = blockedBy
          if (owner !== undefined) {
            if (owner === null) delete target.owner
            else target.owner = owner
          }
          break
        }
        case 'complete': {
          this.assertTaskEditable(actor, target)
          if (target.status === 'pending_review') {
            throw new TeamError('TEAM_TASK_INVALID', `task ${taskId} is pending review — use accept or request_changes`, 409)
          }
          if (target.status === 'cancelled') {
            throw new TeamError('TEAM_TASK_INVALID', 'reopen a cancelled task before completing it', 409)
          }
          if (taskIsBlocked(target, draft.tasks)) {
            throw new TeamError('TEAM_TASK_BLOCKED', `task ${taskId} is blocked by incomplete dependencies`, 409)
          }
          target.status = 'completed'
          break
        }
        case 'accept': {
          this.requireLead(actor)
          if (target.status !== 'pending_review') {
            throw new TeamError('TEAM_TASK_INVALID', `cannot accept task ${taskId}: status is ${target.status}, expected pending_review`, 409)
          }
          if (taskIsBlocked(target, draft.tasks)) {
            throw new TeamError('TEAM_TASK_BLOCKED', `task ${taskId} is blocked by incomplete dependencies`, 409)
          }
          const feedback = this.normalizeReportFeedback(input.feedback)
          target.status = 'completed'
          target.verification = {
            decision: 'accepted',
            ...(feedback !== undefined ? { feedback } : {}),
            by: actor.name,
            at: now,
          }
          break
        }
        case 'request_changes': {
          this.requireLead(actor)
          if (target.status !== 'pending_review') {
            throw new TeamError('TEAM_TASK_INVALID', `cannot request changes on task ${taskId}: status is ${target.status}, expected pending_review`, 409)
          }
          const feedback = this.normalizeReportFeedback(input.feedback)
          if (feedback === undefined) {
            throw new TeamError('TEAM_TASK_INVALID', 'request_changes requires non-empty feedback', 400)
          }
          target.status = 'in_progress'
          target.verification = {
            decision: 'changes_requested',
            feedback,
            by: actor.name,
            at: now,
          }
          break
        }
        case 'cancel': {
          this.assertTaskEditable(actor, target)
          if (target.status === 'completed') {
            throw new TeamError('TEAM_TASK_INVALID', 'reopen a completed task before cancelling it', 409)
          }
          target.status = 'cancelled'
          break
        }
        case 'reopen': {
          this.assertTaskEditable(actor, target)
          if (target.status !== 'completed' && target.status !== 'cancelled') {
            throw new TeamError('TEAM_TASK_INVALID', 'only completed or cancelled tasks can be reopened', 409)
          }
          target.status = 'pending'
          break
        }
        case 'delete': {
          // The lead or the owner may delete; an unowned task's creator may
          // also delete it (the native TaskCreated hook rolls back a blocked
          // creation by deleting the task it just created as a member).
          const canDelete = actor.role === 'lead'
            || (target.owner !== undefined ? target.owner === actor.name : target.createdBy === actor.name)
          if (!canDelete) {
            throw new TeamError('TEAM_TASK_UNAUTHORIZED', 'only the task owner or the lead can modify this task', 403)
          }
          const dependent = draft.tasks.find(
            (t) => t.deletedAt === undefined && t.id !== target.id && t.blockedBy.includes(target.id),
          )
          if (dependent) {
            throw new TeamError(
              'TEAM_TASK_HAS_DEPENDENTS',
              `task ${taskId} is a dependency of ${dependent.id}`,
              409,
            )
          }
          target.deletedAt = now
          break
        }
        default: {
          throw new TeamError('TEAM_TASK_INVALID', `unknown task action: ${String(action)}`, 400)
        }
      }
      target.updatedAt = now
      target.revision += 1
      return target
    })
    await this.broadcastSnapshot(actor.rootId)
    const autoClaimed = await this.maybeAutoClaim(actor.rootId)
    const result = (autoClaimed?.id === task.id ? autoClaimed : await this.latestTaskClone(actor.rootId, task.id))
      ?? structuredClone(task)
    // `request_changes` routes the feedback back to the owner as a team message
    // through the normal inbox/delivery path. A delivery failure is recorded on
    // the message record (or logged) and never fails the verification itself.
    if (
      action === 'request_changes'
      && result.verification?.decision === 'changes_requested'
      && result.verification.feedback !== undefined
      && result.owner !== undefined
      && result.owner !== actor.name
    ) {
      const owner = result.owner
      const member = this.host.listMembers(actor.rootId).find((m) => m.name === owner)
      if (!member) {
        log.warn(`[team ${actor.rootId}] changes-requested message skipped: teammate "${owner}" not found`)
      } else {
        const body = formatTaskChangesRequestedText(result, result.verification.feedback)
        try {
          await this.deliverAndRecord(actor.rootId, {
            targetId: member.id,
            targetName: owner,
            text: formatTeamMessageText(actor.name, body),
            messageText: body,
            kind: 'message',
            from: actor.name,
          })
        } catch (err) {
          log.warn(`[team ${actor.rootId}] changes-requested message for "${owner}" failed: ${errorMessage(err)}`)
        }
      }
    }
    return result
  }
}