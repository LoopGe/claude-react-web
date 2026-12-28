// TeamMembershipService — team lifecycle, roster, spawning, graceful shutdown, migration and member removal.
//
// Store mutations, snapshot/lifecycle cleanup and teammate delivery enter
// through injected ownership boundaries; the service never imports
// SessionManager or the pump loop.

import { randomBytes } from 'node:crypto'
import { TEAM_LEAD_NAME, TEAM_MAX_MEMBERS, TEAM_MEMBER_UPDATE_ACTIONS, TEAM_MESSAGE_TEXT_MAX, TEAM_SHUTDOWN_REASON_MAX, TEAM_SHUTDOWN_REQUESTS_MAX, formatTeamMessageText, formatTeamShutdownCompletedText, formatTeamShutdownRequestText, formatTeamShutdownResponseText, isTeamIsolationMode, isTeamMemberUpdateAction, isTeamShutdownDecision, isTeamSpawnContext, isTeamWriteScopesMode, isValidTeamMemberName } from '../shared/team.js'
import type { TeamAgent, TeamDisbandInput, TeamDisbandResult, TeamIsolationMode, TeamMemberComposition, TeamMemberSpawnInput, TeamMemberUpdateAction, TeamMemberUpdateInput, TeamRole, TeamSettingsPatch, TeamShutdownRequest, TeamShutdownRequestState, TeamShutdownResponseInput, TeamSnapshot, TeamTask } from '../shared/team.js'
import { HttpError } from './errors.js'
import type { TeamBoardEventDraft } from './team-board.js'
import { TeamRuntime, errorMessage } from './team-core.js'
import type { TeamActor, TeamDeliverRecordInput, TeamDeliverRecordResult, TeamHostSessionState } from './team-core.js'
import { TeamError } from './team-error.js'
import { TeamStoreCorruptError } from './team-store.js'
import type { TeamRecord } from './team-store.js'
import { createLogger } from './log.js'

const log = createLogger('team')


export interface TeamMembershipDeps {
  broadcastSnapshot: (rootId: string) => Promise<TeamSnapshot>
  pushTeamEvents: (rootId: string, drafts: readonly TeamBoardEventDraft[]) => void
  deliverAndRecord: (rootId: string, input: TeamDeliverRecordInput) => Promise<TeamDeliverRecordResult>
  maybeAutoClaim: (rootId: string) => Promise<TeamTask | null>
  runExclusive: <T>(rootId: string, fn: () => Promise<T>) => Promise<T>
  runTeardown: <T>(rootId: string, fn: () => Promise<T>) => Promise<T>
  dropPendingForRoot: (rootId: string, reason: string) => void
  snapshotDropRoot: (rootId: string) => void
  snapshotTransferRoot: (oldRootId: string, newRootId: string) => void
  deliveryTransferRoot: (oldRootId: string, newRootId: string) => Promise<void>
  prunePermissionRequests: (
    draft: TeamRecord,
    matches: (request: { memberId: string; memberName: string }) => boolean,
  ) => void
}

export class TeamMembershipService {
  private readonly runtime: TeamRuntime
  private readonly deps: TeamMembershipDeps

  constructor(runtime: TeamRuntime, deps: TeamMembershipDeps) {
    this.runtime = runtime
    this.deps = deps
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
    const actor = this.runtime.requireEnabledActor(callerId)
    // Best-effort shutdown-request enrichment: an unreadable store just omits
    // the optional `shutdown` field (the roster still lists agents).
    let record: TeamRecord | null = null
    try {
      record = await this.runtime.store.read(actor.rootId)
      this.runtime.noteSettings(actor.rootId, record)
    } catch {
      record = null
    }
    const shutdowns = this.activeShutdownsByMember(record)
    const out: TeamAgent[] = []
    const root = this.runtime.host.sessionState(actor.rootId)
    if (root) out.push(this.memberAgent(TEAM_LEAD_NAME, actor.rootId, root, 'lead'))
    const members = [...this.runtime.host.listMembers(actor.rootId)].sort((a, b) => a.name.localeCompare(b.name))
    for (const member of members) {
      const state = this.runtime.host.sessionState(member.id)
      if (!state) continue
      out.push(this.memberAgent(member.name, member.id, state, 'member', shutdowns.get(member.id)))
    }
    return out
  }

  /** Lead-only: spawn an independent teammate session and optionally deliver
   *  the initial task as its first user message. The member is removed again
   *  if the initial delivery fails. */
  async spawnMember(callerId: string, input: TeamMemberSpawnInput): Promise<{ sessionId: string; name: string }> {
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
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
    return this.deps.runExclusive(actor.rootId, async () => {
      if (!this.runtime.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      // Fail on a corrupt store BEFORE creating a session or delivering text.
      await this.runtime.readRecord(actor.rootId)
      const members = this.runtime.host.listMembers(actor.rootId)
      if (members.length >= TEAM_MAX_MEMBERS) {
        throw new TeamError('TEAM_MEMBER_LIMIT', `team already has ${TEAM_MAX_MEMBERS} teammates`, 409)
      }
      if (members.some((m) => m.name === name)) {
        throw new TeamError('TEAM_NAME_TAKEN', `teammate "${name}" already exists`, 409)
      }
      const { sessionId } = await this.runtime.host.createMember({
        rootId: actor.rootId,
        name,
        isolation,
        ...(context !== undefined ? { context } : {}),
        ...composition,
      })
      if (!rawPrompt) return { sessionId, name }
      try {
        const delivery = await this.deps.deliverAndRecord(actor.rootId, {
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
          await this.runtime.host.deleteMember(sessionId)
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
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    const name = rawName.trim()
    if (!isValidTeamMemberName(name)) {
      throw new TeamError(
        'TEAM_NAME_INVALID',
        'teammate name must match ^[a-z][a-z0-9-]{0,31}$ and cannot be "lead"',
        400,
      )
    }
    const id = memberId.trim()
    const member = id ? this.runtime.host.sessionState(id) : undefined
    if (!member || member.id === actor.rootId || member.teamRootId !== actor.rootId || !member.teamName) {
      throw new TeamError('TEAM_MEMBER_NOT_FOUND', `teammate ${id || '(empty)'} not found in this team`, 404)
    }
    const oldName = member.teamName
    if (oldName === name) return { sessionId: id, name }
    await this.deps.runExclusive(actor.rootId, () => this.renameMemberLocked(actor, id, oldName, name))
    return { sessionId: id, name }
  }

  /** Rename a teammate inside the root's exclusive section (shared by the REST
   *  rename route and `team_member_update` action "rename"). Re-validates the
   *  binding and uniqueness, renames the host session, then rewrites task
   *  owners and shutdown request member names in one record write; the host
   *  rename is compensated when the record write fails. */
  private async renameMemberLocked(actor: TeamActor, memberId: string, oldName: string, newName: string): Promise<void> {
    if (!this.runtime.host.isTeamEnabled(actor.rootId)) {
      throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
    }
    // Re-check the binding inside the exclusive section so a concurrent
    // delete/rename cannot leave task owners pointing at a name nobody has.
    const current = this.runtime.host.sessionState(memberId)
    if (!current || current.id === actor.rootId || current.teamRootId !== actor.rootId || current.teamName !== oldName) {
      throw new TeamError('TEAM_MEMBER_NOT_FOUND', `teammate ${memberId} not found in this team`, 404)
    }
    const members = this.runtime.host.listMembers(actor.rootId)
    if (members.some((m) => m.id !== memberId && m.name === newName)) {
      throw new TeamError('TEAM_NAME_TAKEN', `teammate "${newName}" already exists`, 409)
    }
    // Fail on a corrupt/busy store before touching the host session; the
    // host rename is compensated if the owner rewrite still fails.
    await this.runtime.readRecord(actor.rootId)
    await this.runtime.host.renameMember({ sessionId: memberId, name: newName })
    let changed = false
    try {
      await this.runtime.mutateRecord(actor.rootId, (draft) => {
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
        await this.runtime.host.renameMember({ sessionId: memberId, name: oldName })
      } catch (rollbackErr) {
        log.warn(`[team ${actor.rootId}] rollback of teammate rename "${newName}" -> "${oldName}" failed: ${errorMessage(rollbackErr)}`)
      }
      throw err
    }
    if (changed) await this.deps.broadcastSnapshot(actor.rootId)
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
      const record = await this.runtime.store.read(rootId)
      this.runtime.noteSettings(rootId, record)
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
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    const action = input.action
    if (!isTeamMemberUpdateAction(action)) {
      throw new TeamError(
        'TEAM_MEMBER_ACTION_INVALID',
        `action must be one of ${TEAM_MEMBER_UPDATE_ACTIONS.join(', ')}`,
        400,
      )
    }
    const name = this.runtime.normalizeMemberTargetName(input.member)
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
    const agent = await this.deps.runExclusive(actor.rootId, async () => {
      if (!this.runtime.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const member = this.runtime.requireTeamMember(actor.rootId, name)
      const state = this.runtime.host.sessionState(member.id)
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
          if (live && turnInFlight) await this.runMemberHostOp(() => this.runtime.host.interruptMember(member.id), action, name)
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
            await this.runMemberHostOp(() => this.runtime.host.sleepMember(member.id), action, name)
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
            await this.runMemberHostOp(() => this.runtime.host.resumeMember(member.id), action, name)
          }
          break
        }
        case 'rename': {
          const newName = requestedNewName!
          if (newName !== name) {
            await this.renameMemberLocked(actor, member.id, name, newName)
          }
          const renamed = this.runtime.host.sessionState(member.id)
          if (!renamed) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${newName}" not found`, 404)
          const shutdown = (await this.shutdownMapQuietly(actor.rootId)).get(member.id)
          return this.memberAgent(newName, member.id, renamed, 'member', shutdown)
        }
        case 'shutdown_request': {
          const requestId = `shutdown-${randomBytes(4).toString('hex')}`
          const now = Date.now()
          await this.runtime.mutateRecord(actor.rootId, (draft) => {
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
          await this.deps.broadcastSnapshot(actor.rootId)
          const text = formatTeamShutdownRequestText(requestId, shutdownReason)
          let delivery: { ok: boolean; error?: string }
          try {
            const result = await this.deps.deliverAndRecord(actor.rootId, {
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
            await this.deps.broadcastSnapshot(actor.rootId)
            throw new TeamError(
              'TEAM_TARGET_UNAVAILABLE',
              `failed to deliver the shutdown request to "${name}": ${delivery.error ?? 'unknown error'}`,
              409,
            )
          }
          const after = this.runtime.host.sessionState(member.id)
          if (!after) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member "${name}" not found`, 404)
          return this.memberAgent(name, member.id, after, 'member', { requestId, state: 'pending' })
        }
      }
      const after = this.runtime.host.sessionState(member.id)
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
      await this.runtime.mutateRecord(rootId, (draft) => {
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
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    const name = this.runtime.normalizeMemberTargetName(rawMember)
    const removed = await this.deps.runExclusive(actor.rootId, async () => {
      if (!this.runtime.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const member = this.runtime.requireTeamMember(actor.rootId, name)
      // The delete cascade releases the member's tasks; auto-claim is
      // suspended inside this root-exclusive section and triggered after it
      // releases (deliveries must not run under runExclusive(root)).
      await this.deps.runTeardown(actor.rootId, async () => {
        try {
          await this.runtime.host.deleteMember(member.id)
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
    await this.deps.maybeAutoClaim(actor.rootId)
    return removed
  }

  // ── graceful shutdown / disband / migration ───────────────────────

  /** Teammate response to a graceful shutdown request: only the target member
   *  may answer, and only while the request is still `pending`. Approving lets
   *  the current turn finish and then auto-sleeps the member
   *  (`tryCompleteApprovedShutdown`); rejecting keeps it working. The lead gets
   *  a notice either way (a failed notice is recorded, not thrown). */
  async respondShutdown(callerId: string, input: TeamShutdownResponseInput): Promise<TeamShutdownRequest> {
    const actor = this.runtime.requireEnabledActor(callerId)
    if (actor.role !== 'member') {
      throw new TeamError('TEAM_SHUTDOWN_UNAUTHORIZED', 'only the requested teammate can answer a shutdown request', 403)
    }
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
    if (!requestId) throw new TeamError('TEAM_SHUTDOWN_INVALID', 'requestId is required', 400)
    if (!isTeamShutdownDecision(input.decision)) {
      throw new TeamError('TEAM_SHUTDOWN_INVALID', 'decision must be "approve" or "reject"', 400)
    }
    const reason = this.normalizeShutdownReason(input.reason, input.decision === 'reject')
    const updated = await this.deps.runExclusive(actor.rootId, () =>
      this.runtime.mutateRecord(actor.rootId, (draft) => {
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
    await this.deps.broadcastSnapshot(actor.rootId)
    try {
      const text = formatTeamShutdownResponseText(actor.name, requestId, input.decision, reason)
      await this.deps.deliverAndRecord(actor.rootId, {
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
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    if (input.confirm !== true) {
      throw new TeamError('TEAM_DISBAND_CONFIRM_REQUIRED', 'disbanding the team requires confirm: true', 400)
    }
    return this.deps.runExclusive(actor.rootId, async () => {
      if (!this.runtime.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const members = [...this.runtime.host.listMembers(actor.rootId)]
      const removedNames: string[] = []
      // Member deletes release their tasks; auto-claim is suspended for the
      // whole cascade so no survivor is handed work it will never do.
      await this.deps.runTeardown(actor.rootId, async () => {
        for (const member of members) {
          try {
            await this.runtime.host.deleteMember(member.id)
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
        await this.runtime.host.clearTeamBinding(actor.rootId)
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
    await this.runtime.readRecord(rootId)
    for (const member of this.runtime.host.listMembers(rootId)) {
      const state = this.runtime.host.sessionState(member.id)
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
    const wasRetired = this.runtime.retiredRoots.has(oldRootId)
    this.runtime.retiredRoots.add(oldRootId)
    try {
      await this.runtime.store.transferRoot(oldRootId, newRootId)
    } catch (err) {
      if (!wasRetired) this.runtime.retiredRoots.delete(oldRootId)
      throw this.runtime.mapStoreError(err)
    }
    // The destination becomes the active root (this also re-activates the
    // source on a rollback transfer new->old).
    this.runtime.retiredRoots.delete(newRootId)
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
    await this.runtime.host.rehomeTeamMembers(oldRoot, newRoot)
  }

  /** Read one shutdown request by id (for REST responses after a concurrent
   *  replacement may have changed the snapshot). Null when absent. */
  async getShutdownRequest(rootId: string, requestId: string): Promise<TeamShutdownRequest | null> {
    const record = await this.runtime.readRecord(rootId)
    return record?.shutdownRequests?.find((request) => request.id === requestId) ?? null
  }

  /** Complete an approved shutdown once the member is at an idle boundary:
   *  sleep it through the host, then record the completion. A sleep failure
   *  (e.g. a background subagent or terminal still running) leaves the request
   *  approved for a later settle/idle boundary or a manual lead `sleep` and
   *  returns false. Never throws. */
  async tryCompleteApprovedShutdown(
    sessionId: string,
    approved: { rootId: string; request: TeamShutdownRequest },
  ): Promise<boolean> {
    try {
      await this.runtime.host.sleepMember(sessionId)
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
      const removed = await this.runtime.mutateRecord(approved.rootId, (draft) => {
        const current = draft.shutdownRequests
        if (!current?.some((request) => request.id === approved.request.id)) return false
        this.setShutdownRequests(draft, current.filter((request) => request.id !== approved.request.id))
        return true
      })
      if (removed) await this.deps.broadcastSnapshot(approved.rootId)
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
      await this.deps.deliverAndRecord(approved.rootId, {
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

  /** Latest approved shutdown request for a member session, or null. Best
   *  effort: an unreadable store / disabled team leaves the idle path as
   *  before. */
  async findApprovedShutdown(
    sessionId: string,
    state: TeamHostSessionState,
  ): Promise<{ rootId: string; request: TeamShutdownRequest } | null> {
    if (!state.teamRootId || state.teamRootId === state.id) return null
    const rootId = state.teamRootId
    if (!this.runtime.host.isTeamEnabled(rootId)) return null
    let record: TeamRecord | null
    try {
      record = await this.runtime.store.read(rootId)
      this.runtime.noteSettings(rootId, record)
    } catch (err) {
      log.warn(`[team ${rootId}] approved-shutdown lookup failed: ${errorMessage(err)}`)
      return null
    }
    const request = record?.shutdownRequests?.find(
      (candidate) => candidate.memberId === sessionId && candidate.state === 'approved',
    )
    return request ? { rootId, request } : null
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
      record = await this.runtime.store.read(rootId)
      this.runtime.noteSettings(rootId, record)
    } catch (err) {
      if (err instanceof TeamStoreCorruptError) {
        log.warn(`[team ${rootId}] member-removal task release skipped (${err.message})`)
        return
      }
      throw err
    }
    if (!record) return
    this.deps.pushTeamEvents(rootId, [{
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
      await this.deps.maybeAutoClaim(rootId)
      return
    }
    await this.runtime.mutateRecord(rootId, (draft) => {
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
      this.deps.prunePermissionRequests(draft, matchesRemovedMember)
    })
    await this.deps.broadcastSnapshot(rootId)
    await this.deps.maybeAutoClaim(rootId)
  }

  /** Ensure the team file exists (called when Team mode is enabled). */
  async ensureTeam(rootId: string): Promise<void> {
    try {
      const record = await this.runtime.store.ensure(rootId)
      // Re-enabling Team mode on a disbanded/torn-down root starts a fresh
      // team; an in-flight write for the old incarnation must not stay blocked.
      this.runtime.retiredRoots.delete(rootId)
      this.runtime.noteSettings(rootId, record)
    } catch (err) {
      throw this.runtime.mapStoreError(err)
    }
  }

  /** Bump the store revision for a session-level Team mode change so snapshot
   *  `rev` stays monotonic across mode toggles as well as stored mutations. */
  async touchTeam(rootId: string): Promise<void> {
    this.runtime.assertRootWritable(rootId)
    try {
      const { record } = await this.runtime.store.mutate(rootId, () => {})
      this.runtime.noteSettings(rootId, record)
    } catch (err) {
      throw this.runtime.mapStoreError(err)
    }
  }

  /** User/lead-only team settings write: partial patch over writeScopesMode /
   *  autoClaim / staleReminders. Every field is optional, at least one must be
   *  present, and values are validated (TEAM_SETTINGS_INVALID 400). Bumps the
   *  store revision and broadcasts the new snapshot. */
  async updateSettings(callerId: string, patch: unknown): Promise<TeamSnapshot> {
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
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
    await this.runtime.mutateRecord(actor.rootId, (draft) => {
      if (next.writeScopesMode !== undefined) draft.writeScopesMode = next.writeScopesMode
      if (next.autoClaim !== undefined) draft.autoClaim = next.autoClaim
      if (next.staleReminders !== undefined) draft.staleReminders = next.staleReminders
    })
    return this.deps.broadcastSnapshot(actor.rootId)
  }

  /** Drop the team store and end every live snapshot subscription (root
   *  deletion cascade). */
  async removeTeam(rootId: string): Promise<void> {
    // Retire before tearing down so in-flight settle notices / tool writes
    // cannot recreate the file we are about to delete.
    this.runtime.retiredRoots.add(rootId)
    this.deps.dropPendingForRoot(rootId, 'team removed')
    this.deps.snapshotDropRoot(rootId)
    this.runtime.settings.delete(rootId)
    this.runtime.teardownRoots.delete(rootId)
    try {
      await this.runtime.store.delete(rootId)
    } catch (err) {
      throw this.runtime.mapStoreError(err)
    }
  }

  /** Second step of a root move, once the store transfer, member rehome and
   *  new-lead binding all succeeded: re-key in-memory state. Never throws. */
  async commitTeamTransfer(oldRootId: string, newRootId: string): Promise<void> {
    if (oldRootId === newRootId) return
    this.deps.snapshotTransferRoot(oldRootId, newRootId)
    const cachedSettings = this.runtime.settings.get(oldRootId)
    this.runtime.settings.delete(oldRootId)
    if (cachedSettings !== undefined) this.runtime.settings.set(newRootId, cachedSettings)
    await this.deps.deliveryTransferRoot(oldRootId, newRootId)
    try {
      const record = await this.runtime.store.read(newRootId)
      this.runtime.noteSettings(newRootId, record)
    } catch {
      // Keep the copied mode; the snapshot will surface any store problem.
    }
  }

}

