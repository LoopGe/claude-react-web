// TeamPermissionService — writeScopes enforcement and teammate permission-request collaboration.
//
// All store mutations and broadcasts go through injected dependencies; the
// service never imports SessionManager or the pump loop.

import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { promises as fs } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { TEAM_LEAD_NAME, TEAM_PERMISSION_PATH_MAX, TEAM_PERMISSION_REASON_MAX, TEAM_PERMISSION_REQUESTS_MAX, formatTeamMemberConfigChangeText, formatTeamPermissionDecisionText, formatTeamPermissionModeChangeText, isTeamMemberPermissionMode, normalizeTeamWriteScopesMode, teamPermissionModeRank, teamWriteScopeMatches } from '../shared/team.js'
import type { TeamMemberConfigChange, TeamMemberConfigPatch, TeamMemberPermissionMode, TeamPermissionDecisionInput, TeamPermissionRequest, TeamPermissionRequestInput, TeamSnapshot } from '../shared/team.js'
import { normalizeAdditionalDirectories } from './additional-directories.js'
import { TeamRuntime, errorMessage } from './team-core.js'
import type { TeamActor, TeamDeliverRecordInput, TeamDeliverRecordResult, TeamHostSessionState } from './team-core.js'
import { TeamError } from './team-error.js'
import type { TeamRecord } from './team-store.js'
import { createLogger } from './log.js'

const log = createLogger('team')


/** Canonical-path equality: Windows paths are case-insensitive, so a
 *  hand-edited store entry differing only in case still matches its realpath. */
function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

export interface TeamPermissionDeps {
  broadcastSnapshot: (rootId: string) => Promise<TeamSnapshot>
  buildSnapshot: (rootId: string) => Promise<TeamSnapshot>
  deliverAndRecord: (rootId: string, input: TeamDeliverRecordInput) => Promise<TeamDeliverRecordResult>
  runExclusive: <T>(rootId: string, fn: () => Promise<T>) => Promise<T>
}

export class TeamPermissionService {
  private readonly runtime: TeamRuntime
  private readonly deps: TeamPermissionDeps

  constructor(runtime: TeamRuntime, deps: TeamPermissionDeps) {
    this.runtime = runtime
    this.deps = deps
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
      actor = this.runtime.resolveActor(callerId)
    } catch (err) {
      if (err instanceof TeamError) return null
      throw err
    }
    if (!actor.enabled || actor.role !== 'member') return null
    let record: TeamRecord | null
    try {
      record = await this.runtime.store.read(actor.rootId)
      this.runtime.noteSettings(actor.rootId, record)
    } catch (err) {
      log.warn(`[team ${actor.rootId}] writeScopes check skipped (store error): ${errorMessage(err)}`)
      return null
    }
    if (!record || normalizeTeamWriteScopesMode(record.writeScopesMode) !== 'enforced') return null
    const state = this.runtime.host.sessionState(callerId)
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
    const lead = this.runtime.host.sessionState(rootId)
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
      await this.deps.deliverAndRecord(rootId, {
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
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    const name = this.runtime.normalizeMemberTargetName(input.member)
    const reason = this.normalizePermissionReason(input.reason)
    const hasMode = input.permissionMode !== undefined && input.permissionMode !== null
    const hasPath = input.allowedPath !== undefined && input.allowedPath !== null
    if (hasMode === hasPath) {
      throw new TeamError('TEAM_PERMISSION_INVALID', 'provide exactly one of permissionMode or allowedPath', 400)
    }
    const member = this.runtime.requireTeamMember(actor.rootId, name)
    const state = this.assertPermissionMemberState(this.runtime.host.sessionState(member.id), name, 'TEAM_MEMBER_NOT_FOUND')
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

    return this.deps.runExclusive(actor.rootId, async () => {
      const currentActor = this.runtime.requireEnabledActor(callerId)
      this.runtime.requireLead(currentActor)
      if (!this.runtime.host.isTeamEnabled(currentActor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const currentMember = this.runtime.requireTeamMember(currentActor.rootId, name)
      const currentState = this.assertPermissionMemberState(
        this.runtime.host.sessionState(currentMember.id),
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
      const saved = await this.runtime.mutateRecord(currentActor.rootId, (draft) => {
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
      await this.deps.broadcastSnapshot(currentActor.rootId)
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
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    if (!isTeamMemberPermissionMode(mode)) {
      throw new TeamError(
        'TEAM_PERMISSION_INVALID',
        'permission mode must be "default", "auto" or "bypassPermissions"',
        400,
      )
    }
    const member = this.runtime.host.listMembers(actor.rootId).find((candidate) => candidate.id === memberId)
    if (!member) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
    const state = this.assertPermissionMemberState(
      this.runtime.host.sessionState(memberId),
      member.name,
      'TEAM_MEMBER_NOT_FOUND',
    )
    this.assertModeNotPinned(member.name, state)

    let noticeMemberName = member.name
    let changed = false
    await this.deps.runExclusive(actor.rootId, async () => {
      if (!this.runtime.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const current = this.runtime.host.listMembers(actor.rootId).find((candidate) => candidate.id === memberId)
      if (!current) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
      const currentState = this.assertPermissionMemberState(
        this.runtime.host.sessionState(memberId),
        current.name,
        'TEAM_MEMBER_NOT_FOUND',
      )
      this.assertModeNotPinned(current.name, currentState)
      noticeMemberName = current.name
      const alreadyInMode = (currentState.permissionMode ?? 'default') === mode
      const record = await this.runtime.readRecord(actor.rootId)
      const hasPending = (record?.permissionRequests ?? []).some(
        (request) =>
          request.memberId === memberId && request.kind === 'permission_mode' && request.state === 'pending',
      )
      // Nothing to apply and nothing to supersede: no store write, no notice.
      if (alreadyInMode && !hasPending) return
      if (!alreadyInMode) {
        try {
          await this.runtime.host.setMemberPermissionMode(memberId, mode)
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
      await this.runtime.mutateRecord(actor.rootId, (draft) => {
        for (const request of draft.permissionRequests ?? []) {
          if (request.memberId !== memberId || request.kind !== 'permission_mode' || request.state !== 'pending') continue
          request.state = 'rejected'
          request.responseReason = 'superseded by a direct permission-mode change'
          request.respondedAt = now
        }
      })
      await this.deps.broadcastSnapshot(actor.rootId)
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
    return this.deps.buildSnapshot(actor.rootId)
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
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    const member = this.runtime.host.listMembers(actor.rootId).find((candidate) => candidate.id === memberId)
    if (!member) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
    this.assertPermissionMemberState(this.runtime.host.sessionState(memberId), member.name, 'TEAM_MEMBER_NOT_FOUND')

    let changed: TeamMemberConfigChange = {}
    let noticeName = member.name
    await this.deps.runExclusive(actor.rootId, async () => {
      if (!this.runtime.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const current = this.runtime.host.listMembers(actor.rootId).find((candidate) => candidate.id === memberId)
      if (!current) throw new TeamError('TEAM_MEMBER_NOT_FOUND', `team member ${memberId} not found`, 404)
      this.assertPermissionMemberState(
        this.runtime.host.sessionState(memberId),
        current.name,
        'TEAM_MEMBER_NOT_FOUND',
      )
      noticeName = current.name
      changed = await this.runtime.host.updateMemberConfig(memberId, patch)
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
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    const rootId = actor.rootId
    const approved = await this.deps.runExclusive(rootId, async () => {
      if (!this.runtime.host.isTeamEnabled(rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const record = await this.runtime.readRecord(rootId)
      if (!record) throw new TeamError('TEAM_PERMISSION_NOT_FOUND', `permission request ${id} not found`, 409)
      const request = record.permissionRequests?.find((candidate) => candidate.id === id)
      if (!request || request.state !== 'pending') {
        throw new TeamError('TEAM_PERMISSION_NOT_FOUND', `permission request ${id} not found or already handled`, 409)
      }
      const member = this.runtime.host.listMembers(rootId).find((candidate) => candidate.id === request.memberId)
      if (!member) throw new TeamError('TEAM_PERMISSION_NOT_FOUND', `team member ${request.memberId} not found`, 409)
      const state = this.assertPermissionMemberState(
        this.runtime.host.sessionState(request.memberId),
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
          await this.runtime.host.setMemberPermissionMode(request.memberId, requested)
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
          await this.runtime.host.addMemberAllowedPath(request.memberId, canonical)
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
      const saved = await this.runtime.mutateRecord(rootId, (draft) => {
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
      await this.deps.broadcastSnapshot(rootId)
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
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    const rootId = actor.rootId
    const rejected = await this.deps.runExclusive(rootId, async () => {
      if (!this.runtime.host.isTeamEnabled(rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const record = await this.runtime.readRecord(rootId)
      if (!record) throw new TeamError('TEAM_PERMISSION_NOT_FOUND', `permission request ${id} not found`, 409)
      const now = Date.now()
      const saved = await this.runtime.mutateRecord(rootId, (draft) => {
        const target = draft.permissionRequests?.find((candidate) => candidate.id === id)
        if (!target || target.state !== 'pending') {
          throw new TeamError('TEAM_PERMISSION_NOT_FOUND', `permission request ${id} not found or already handled`, 409)
        }
        target.state = 'rejected'
        if (reason !== undefined) target.responseReason = reason
        target.respondedAt = now
        return structuredClone(target)
      })
      await this.deps.broadcastSnapshot(rootId)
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

  /** Drop permission requests belonging to a removed member (called inside a
   *  TeamStore mutation while handling member removal). */
  pruneRequests(
    draft: TeamRecord,
    matches: (request: { memberId: string; memberName: string }) => boolean,
  ): void {
    if (draft.permissionRequests) {
      this.setPermissionRequests(draft, draft.permissionRequests.filter((request) => !matches(request)))
    }
  }
}

