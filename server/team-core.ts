// TeamRuntime — shared TeamService state, store/concurrency helpers and host-aware member lookup.
//
// Team collaborators (snapshot/board/delivery/membership/permission/worktree)
// share one runtime so per-root locking, epochs, settings cache, retired and
// teardown fences have a single owner. It never imports SessionManager or the
// pump loop.

import type { ReasoningEffortId } from '../shared/model-capability.js'
import type { SdkAgentPermissionMode } from '../shared/permission-modes.js'
import type { SessionPhase } from '../shared/session-info.js'
import { TEAM_LEAD_NAME, normalizeTeamWriteScopesMode } from '../shared/team.js'
import type { TeamDeliveryBatchItem, TeamIsolationMode, TeamMemberComposition, TeamMemberConfigChange, TeamMemberConfigPatch, TeamMemberPermissionMode, TeamMessage, TeamMessageKind, TeamMessageOrigin, TeamRole, TeamSnapshot, TeamSpawnContext, TeamWaitEvent, TeamWaitEventKind, TeamWaitResult, TeamWorktreeDiscardResult, TeamWorktreeMergeResult, TeamWorktreeStatus, TeamWriteScopesMode } from '../shared/team.js'
import { runKeyed } from './keyed-queue.js'
import { TeamError } from './team-error.js'
import { TeamStore, TeamStoreCorruptError, TeamStoreLockedError } from './team-store.js'
import type { TeamRecord } from './team-store.js'
import { createLogger } from './log.js'

const log = createLogger('team')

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

export interface TeamDeliverRecordInput {
  targetId: string
  targetName: string
  text: string
  messageText: string
  kind: TeamMessageKind
  from: string
  steer?: boolean
}

export interface TeamDeliverRecordResult {
  record: TeamMessage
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

export interface TeamActor {
  sessionId: string
  rootId: string
  name: string
  role: TeamRole
  enabled: boolean
}

export type StoredMessageInput = Omit<TeamMessage, 'seq'>

/** One queued team delivery held while its target has a turn or queued input
 *  in flight. `text` is the raw message body (kind message) or the full
 *  model-facing notice text (kind notice); `recordSeq` points at the TeamStore
 *  record written when the message was accepted. */
export interface PendingTeamDelivery extends TeamDeliveryBatchItem {
  rootId: string
  targetId: string
  targetName: string
  recordSeq: number
  createdAt: number
}

export type TeamFlushResult =
  | { status: 'empty' | 'busy' | 'delivered' }
  | { status: 'failed'; error: string }

/** Cached per-root team settings for synchronous tool/policy rendering. */
export interface TeamSettingsCache {
  writeScopesMode: TeamWriteScopesMode
  autoClaim: boolean
  staleReminders: boolean
}

export interface TeamWaitWaiter {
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
export interface TeamWaitState {
  seq: number
  events: TeamWaitEvent[]
  waiters: Set<TeamWaitWaiter>
  /** Slim baseline of the previous snapshot: message bodies are dropped (the
   *  highest message seq lives in `lastMessageSeq`) so an idle root's wait
   *  state does not retain up to 500 message bodies for the process lifetime. */
  lastSnapshot?: TeamSnapshot
  lastMessageSeq: number
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export class TeamRuntime {
  readonly memberOps = new Map<string, Promise<unknown>>()
  /** Per-target serialization for team delivery decisions and flushes. Lock
   *  order: deliveryOps -> SessionManager opLock (never the reverse). Cleanup
   *  paths (discardPendingForSession) mutate the inbox synchronously without
   *  taking deliveryOps so they cannot deadlock with opLock holders. */
  readonly deliveryOps = new Map<string, Promise<unknown>>()
  /** Bumped whenever a target's inbox is discarded; in-flight delivery work
   *  checks it before pushing/marking so a stale op cannot resurrect items. */
  readonly deliveryEpochs = new Map<string, number>()
  /** Bumped when a whole root is removed (removeTeam); buffered appends check
   *  it so an in-flight delivery for a removed team cannot resurrect. */
  readonly rootEpochs = new Map<string, number>()
  /** Last observed team settings per root, so the synchronous tool/policy
   *  context can render an accurate mode without blocking on disk. Refreshed
   *  by every store read/mutation and `primeTeam`. */
  readonly settings = new Map<string, TeamSettingsCache>()
  /** Roots currently migrating (/clear) or just torn down (disband / root
   *  delete). In-flight writers for a retired root must not resurrect its
   *  TeamStore file (TeamStore.mutate would create a fresh record); the id
   *  becomes writable again when it is the target of a transfer or Team mode
   *  is re-enabled (`ensureTeam`). */
  readonly retiredRoots = new Set<string>()
  /** Roots whose members are being cascade-deleted (disband / lead delete):
   *  board progression (auto-claim) is suspended for the duration. */
  readonly teardownRoots = new Set<string>()
  /** Member sessions that already sent a team message to the lead during the
   *  current turn, mapped to their rootId (for root-scoped cleanup). */
  readonly memberReportedToLead = new Map<string, string>()
  /** Set by dispose(); an in-flight buffered append checks it so it cannot
   *  resurrect an inbox after the service was torn down. */
  disposed = false

  constructor(
    readonly store: TeamStore,
    readonly host: TeamHost,
    private readonly onSettingsChanged?: (rootId: string, next: TeamSettingsCache) => void,
  ) {}

  // ── store helpers / error mapping ────────────────────────────────

  mapStoreError(err: unknown): Error {
    if (err instanceof TeamError) return err
    if (err instanceof TeamStoreCorruptError) {
      return new TeamError('TEAM_STORE_CORRUPT', err.message, 409)
    }
    if (err instanceof TeamStoreLockedError) {
      return new TeamError('TEAM_STORE_BUSY', err.message, 409)
    }
    return err instanceof Error ? err : new Error(String(err))
  }

  noteSettings(rootId: string, record: TeamRecord | null): void {
    const next: TeamSettingsCache = {
      writeScopesMode: normalizeTeamWriteScopesMode(record?.writeScopesMode),
      autoClaim: record?.autoClaim === true,
      staleReminders: record?.staleReminders === true,
    }
    this.settings.set(rootId, next)
    this.onSettingsChanged?.(rootId, next)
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

  async readRecord(rootId: string): Promise<TeamRecord | null> {
    try {
      const record = await this.store.read(rootId)
      this.noteSettings(rootId, record)
      return record
    } catch (err) {
      throw this.mapStoreError(err)
    }
  }

  assertRootWritable(rootId: string): void {
    if (this.retiredRoots.has(rootId)) {
      throw new TeamError('TEAM_DISABLED', `team ${rootId} is transitioning or was disbanded`, 409)
    }
  }

  async mutateRecord<T>(rootId: string, mutator: (draft: TeamRecord) => T): Promise<T> {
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

  // ── actors / membership ──────────────────────────────────────────

  resolveActor(sessionId: string): TeamActor {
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

  requireEnabledActor(sessionId: string): TeamActor {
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

  requireLead(actor: TeamActor): void {
    if (actor.role !== 'lead') {
      throw new TeamError('TEAM_LEAD_REQUIRED', 'only the lead can perform this action', 403)
    }
  }

  assertKnownMember(rootId: string, name: string): void {
    if (name === TEAM_LEAD_NAME) return
    const members = this.host.listMembers(rootId)
    if (!members.some((m) => m.name === name)) {
      throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${name}" not found`, 404)
    }
  }

  resolveTarget(actor: TeamActor, rawTo: string): { name: string; sessionId: string } {
    const to = typeof rawTo === 'string' ? rawTo.trim() : ''
    if (!to) throw new TeamError('TEAM_MEMBER_NOT_FOUND', 'target teammate name is required', 400)
    if (to === TEAM_LEAD_NAME) return { name: TEAM_LEAD_NAME, sessionId: actor.rootId }
    const member = this.host.listMembers(actor.rootId).find((m) => m.name === to)
    if (!member) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${to}" not found`, 404)
    return { name: member.name, sessionId: member.id }
  }

  /** Validate a lifecycle target name: teammates only, never the lead (which
   *  includes the lead caller itself). */
  normalizeMemberTargetName(raw: unknown): string {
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
  requireTeamMember(rootId: string, name: string): TeamMemberBinding {
    const member = this.host.listMembers(rootId).find((m) => m.name === name)
    if (!member) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${name}" not found`, 404)
    const state = this.host.sessionState(member.id)
    if (!state || state.id === rootId || state.teamRootId !== rootId || state.teamName !== name) {
      throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${name}" not found`, 404)
    }
    return member
  }
}

