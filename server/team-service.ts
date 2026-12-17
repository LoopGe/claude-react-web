// TeamService — coordination logic over the host-level TeamStore.
//
// It owns the team task board (CAS revisions, DAG dependencies, owner/lead
// authorization), the bounded message/notice log, teammate spawning (via the
// host port), and the snapshot subscription fan-out. It never touches
// SessionManager internals directly: every session action goes through the
// narrow TeamHost port, so the service can be unit-tested with a fake host
// and SessionManager stays provider-agnostic.

import { createAsyncSubscription, type AsyncSubscription } from './async-subscription.js'
import { HttpError } from './errors.js'
import { createLogger } from './log.js'
import { runKeyed } from './keyed-queue.js'
import { TeamStore, TeamStoreCorruptError, type TeamRecord } from './team-store.js'
import type { SessionPhase } from '../shared/session-info.js'
import {
  formatTeamApprovalNoticeText,
  formatTeamMessageText,
  formatTeamNoticeText,
  isValidTeamMemberName,
  TEAM_LEAD_NAME,
  TEAM_MAX_MEMBERS,
  TEAM_MAX_MESSAGES,
  TEAM_MAX_TASKS,
  TEAM_MESSAGE_TEXT_MAX,
  TEAM_TASK_DESCRIPTION_MAX,
  TEAM_TASK_SUBJECT_MAX,
  TEAM_TASK_STATUSES,
  TEAM_TASK_WRITE_SCOPES_MAX,
  TEAM_TASK_WRITE_SCOPE_MAX_LEN,
  type TeamAgent,
  type TeamErrorCode,
  type TeamMemberSpawnInput,
  type TeamMessage,
  type TeamMessageKind,
  type TeamMessageOrigin,
  type TeamRole,
  type TeamSnapshot,
  type TeamTask,
  type TeamTaskCreateInput,
  type TeamTaskStatus,
  type TeamTaskUpdateInput,
} from '../shared/team.js'

const log = createLogger('team')

export class TeamError extends HttpError {
  readonly code: TeamErrorCode
  constructor(code: TeamErrorCode, message: string, status = 400) {
    super(status, message, { error: message, code })
    this.name = 'TeamError'
    this.code = code
  }
}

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
  pendingPermissionCount?: number
  lastTurnSummary?: string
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
  createMember(input: { rootId: string; name: string }): Promise<{ sessionId: string }>
  deleteMember(sessionId: string): Promise<void>
  deliverMessage(input: TeamDeliveryRequest): Promise<TeamDeliveryResult>
}

interface TeamActor {
  sessionId: string
  rootId: string
  name: string
  role: TeamRole
  enabled: boolean
}

type StoredMessageInput = Omit<TeamMessage, 'seq'>

export interface TeamServiceOptions {
  store: TeamStore
  host: TeamHost
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function taskIsBlocked(task: TeamTask, tasks: readonly TeamTask[]): boolean {
  if (task.blockedBy.length === 0) return false
  const byId = new Map(tasks.map((t) => [t.id, t] as const))
  for (const id of task.blockedBy) {
    const dep = byId.get(id)
    if (!dep || dep.deletedAt !== undefined || dep.status !== 'completed') return true
  }
  return false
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
  private readonly subs = new Map<string, Set<AsyncSubscription<TeamSnapshot>>>()
  private readonly memberOps = new Map<string, Promise<unknown>>()

  constructor(opts: TeamServiceOptions) {
    this.store = opts.store
    this.host = opts.host
  }

  // ── store helpers / error mapping ────────────────────────────────

  private mapStoreError(err: unknown): Error {
    if (err instanceof TeamError) return err
    if (err instanceof TeamStoreCorruptError) {
      return new TeamError('TEAM_STORE_CORRUPT', err.message, 409)
    }
    return err instanceof Error ? err : new Error(String(err))
  }

  private async readRecord(rootId: string): Promise<TeamRecord | null> {
    try {
      return await this.store.read(rootId)
    } catch (err) {
      throw this.mapStoreError(err)
    }
  }

  private async mutateRecord<T>(rootId: string, mutator: (draft: TeamRecord) => T): Promise<T> {
    try {
      const { result } = await this.store.mutate(rootId, mutator)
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

  // ── snapshots / subscriptions ────────────────────────────────────

  private emptySnapshot(rootId: string, enabled: boolean, failure?: string): TeamSnapshot {
    return {
      rootId,
      rev: 0,
      enabled,
      tasks: [],
      messages: [],
      ...(failure !== undefined ? { failure } : {}),
    }
  }

  private async buildSnapshot(rootId: string): Promise<TeamSnapshot> {
    const enabled = this.host.isTeamEnabled(rootId)
    try {
      const record = await this.store.read(rootId)
      if (!record) return this.emptySnapshot(rootId, enabled)
      return {
        rootId,
        rev: record.rev,
        enabled,
        tasks: record.tasks.filter((t) => t.deletedAt === undefined),
        messages: record.messages,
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
    const subs = this.subs.get(rootId)
    if (!subs) return
    for (const sub of [...subs]) {
      if (sub.closed) {
        subs.delete(sub)
        continue
      }
      sub.push(snapshot)
    }
    if (subs.size === 0) this.subs.delete(rootId)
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
      set.delete(sub)
      if (set.size === 0 && this.subs.get(rootId) === set) this.subs.delete(rootId)
    })
    set.add(sub)
    const snapshot = await this.buildSnapshot(rootId)
    return {
      iterable: sub.iterable,
      snapshot,
      unsubscribe: () => {
        sub.end()
        set.delete(sub)
        if (set.size === 0 && this.subs.get(rootId) === set) this.subs.delete(rootId)
      },
    }
  }

  /** Ensure the team file exists (called when Team mode is enabled). */
  async ensureTeam(rootId: string): Promise<void> {
    try {
      await this.store.ensure(rootId)
    } catch (err) {
      throw this.mapStoreError(err)
    }
  }

  /** Bump the store revision for a session-level Team mode change so snapshot
   *  `rev` stays monotonic across mode toggles as well as stored mutations. */
  async touchTeam(rootId: string): Promise<void> {
    try {
      await this.store.mutate(rootId, () => {})
    } catch (err) {
      throw this.mapStoreError(err)
    }
  }

  /** Drop the team store and end every live snapshot subscription (root
   *  deletion cascade). */
  async removeTeam(rootId: string): Promise<void> {
    const subs = this.subs.get(rootId)
    if (subs) {
      this.subs.delete(rootId)
      for (const sub of subs) sub.end()
    }
    await this.store.delete(rootId)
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

  // ── agents / spawning ────────────────────────────────────────────

  async listAgents(callerId: string): Promise<TeamAgent[]> {
    const actor = this.requireEnabledActor(callerId)
    const out: TeamAgent[] = []
    const root = this.host.sessionState(actor.rootId)
    if (root) {
      out.push({
        name: TEAM_LEAD_NAME,
        sessionId: actor.rootId,
        role: 'lead',
        phase: root.phase,
        live: root.running,
        ...(root.pendingPermissionCount !== undefined ? { pendingPermissionCount: root.pendingPermissionCount } : {}),
        ...(root.lastTurnSummary !== undefined ? { lastTurnSummary: root.lastTurnSummary } : {}),
      })
    }
    const members = [...this.host.listMembers(actor.rootId)].sort((a, b) => a.name.localeCompare(b.name))
    for (const member of members) {
      const state = this.host.sessionState(member.id)
      if (!state) continue
      out.push({
        name: member.name,
        sessionId: member.id,
        role: 'member',
        phase: state.phase,
        live: state.running,
        ...(state.pendingPermissionCount !== undefined ? { pendingPermissionCount: state.pendingPermissionCount } : {}),
        ...(state.lastTurnSummary !== undefined ? { lastTurnSummary: state.lastTurnSummary } : {}),
      })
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
      const { sessionId } = await this.host.createMember({ rootId: actor.rootId, name })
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
    let delivery: TeamDeliveryResult
    try {
      delivery = await this.host.deliverMessage({
        sessionId: input.targetId,
        text: input.text,
        origin: { kind: input.kind === 'notice' ? 'team-notice' : 'team-message', from: input.from },
        ...(input.steer === true ? { steer: true } : {}),
      })
    } catch (err) {
      delivery = { ok: false, error: errorMessage(err) }
    }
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

  /** Called by the host when a member's turn settles. Injects a completion
   *  notice into the lead when Team mode is still enabled. Failures are
   *  recorded in the team message log; the host logs thrown store errors. */
  async onTurnSettled(sessionId: string): Promise<void> {
    const state = this.host.sessionState(sessionId)
    if (!state || state.phase !== 'idle') return
    const target = this.memberNoticeTarget(sessionId)
    if (!target) return
    const text = formatTeamNoticeText(target.name, state.lastTurnSummary)
    await this.deliverAndRecord(target.rootId, {
      targetId: target.rootId,
      targetName: TEAM_LEAD_NAME,
      text,
      messageText: text,
      kind: 'notice',
      from: target.name,
    })
  }

  /** Called by the host when a member's first pending approval of a wait burst
   *  appears. Records/delivers one notice to the lead; the lead model cannot
   *  approve requests (the user answers them on the Team page). */
  async onMemberWaitingApproval(sessionId: string, requestLabel: string): Promise<void> {
    const target = this.memberNoticeTarget(sessionId)
    if (!target) return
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

  /** Release tasks owned by a deleted member: pending/in_progress tasks go
   *  back to the unowned pending pool; completed/cancelled history keeps the
   *  owner name. Message records are retained. */
  async handleMemberRemoved(rootId: string, name: string): Promise<void> {
    if (!name) return
    let record: TeamRecord | null
    try {
      record = await this.store.read(rootId)
    } catch (err) {
      if (err instanceof TeamStoreCorruptError) {
        log.warn(`[team ${rootId}] member-removal task release skipped (${err.message})`)
        return
      }
      throw err
    }
    if (!record) return
    const ownsOpenTask = record.tasks.some(
      (t) => t.deletedAt === undefined && t.owner === name && (t.status === 'pending' || t.status === 'in_progress'),
    )
    if (!ownsOpenTask) return
    await this.mutateRecord(rootId, (draft) => {
      const now = Date.now()
      for (const task of draft.tasks) {
        if (task.deletedAt !== undefined) continue
        if (task.owner !== name) continue
        if (task.status !== 'pending' && task.status !== 'in_progress') continue
        task.owner = undefined
        task.status = 'pending'
        task.revision += 1
        task.updatedAt = now
      }
    })
    await this.broadcastSnapshot(rootId)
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
      const scope = item.trim()
      if (!scope) continue
      if (scope.length > TEAM_TASK_WRITE_SCOPE_MAX_LEN) {
        throw new TeamError('TEAM_TASK_INVALID', `writeScope exceeds ${TEAM_TASK_WRITE_SCOPE_MAX_LEN} characters`, 400)
      }
      if (seen.has(scope)) continue
      seen.add(scope)
      out.push(scope)
      if (out.length > TEAM_TASK_WRITE_SCOPES_MAX) {
        throw new TeamError('TEAM_TASK_INVALID', `writeScopes exceeds ${TEAM_TASK_WRITE_SCOPES_MAX} entries`, 400)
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

  async createTask(callerId: string, input: TeamTaskCreateInput): Promise<TeamTask> {
    const actor = this.requireEnabledActor(callerId)
    const subject = this.normalizeSubject(input.subject)
    const description = this.normalizeDescription(input.description)
    const writeScopes = this.normalizeWriteScopes(input.writeScopes)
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
        createdAt: now,
        updatedAt: now,
        revision: 1,
      }
      draft.tasks.push(created)
      return created
    })
    await this.broadcastSnapshot(actor.rootId)
    return structuredClone(task)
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
          if (target.status === 'completed' || target.status === 'cancelled') {
            throw new TeamError('TEAM_TASK_INVALID', `cannot release a ${target.status} task`, 409)
          }
          delete target.owner
          target.status = 'pending'
          break
        }
        case 'edit': {
          this.assertTaskEditable(actor, target)
          const hasPatch = input.subject !== undefined || input.description !== undefined || input.writeScopes !== undefined
          if (!hasPatch) throw new TeamError('TEAM_TASK_INVALID', 'edit requires subject, description, or writeScopes', 400)
          if (input.subject !== undefined) target.subject = this.normalizeSubject(input.subject)
          if (input.description !== undefined) target.description = this.normalizeDescription(input.description)
          if (input.writeScopes !== undefined) target.writeScopes = this.normalizeWriteScopes(input.writeScopes)
          break
        }
        case 'set_dependencies': {
          this.assertTaskEditable(actor, target)
          if (input.blockedBy === undefined) {
            throw new TeamError('TEAM_TASK_INVALID', 'set_dependencies requires blockedBy', 400)
          }
          const requested = this.normalizeDependencyIds(input.blockedBy)
          target.blockedBy = this.validateBlockedBy(draft, target.id, requested)
          break
        }
        case 'complete': {
          this.assertTaskEditable(actor, target)
          if (target.status === 'cancelled') {
            throw new TeamError('TEAM_TASK_INVALID', 'reopen a cancelled task before completing it', 409)
          }
          if (taskIsBlocked(target, draft.tasks)) {
            throw new TeamError('TEAM_TASK_BLOCKED', `task ${taskId} is blocked by incomplete dependencies`, 409)
          }
          target.status = 'completed'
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
        case 'reassign': {
          this.requireLead(actor)
          if (input.owner === undefined) {
            throw new TeamError('TEAM_TASK_INVALID', 'reassign requires owner (string or null)', 400)
          }
          const nextOwner = this.normalizeOwner(input.owner)
          if (nextOwner !== undefined) this.assertKnownMember(actor.rootId, nextOwner)
          if (nextOwner === undefined) delete target.owner
          else target.owner = nextOwner
          break
        }
        case 'delete': {
          this.assertTaskEditable(actor, target)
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
    return structuredClone(task)
  }
}