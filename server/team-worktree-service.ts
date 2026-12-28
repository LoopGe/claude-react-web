// TeamWorktreeService — lead-only worktree delivery status, merge and discard authorization.
//
// Git semantics live in server/team-worktree.ts; this service owns team
// authorization and host forwarding.

import { TEAM_WORKTREE_MESSAGE_MAX } from '../shared/team.js'
import type { TeamWorktreeDiscardInput, TeamWorktreeDiscardResult, TeamWorktreeMergeInput, TeamWorktreeMergeResult, TeamWorktreeStatus } from '../shared/team.js'
import { HttpError } from './errors.js'
import { TeamRuntime } from './team-core.js'
import { TeamError } from './team-error.js'


export interface TeamWorktreeDeps {
  runExclusive: <T>(rootId: string, fn: () => Promise<T>) => Promise<T>
}

export class TeamWorktreeService {
  private readonly runtime: TeamRuntime
  private readonly deps: TeamWorktreeDeps

  constructor(runtime: TeamRuntime, deps: TeamWorktreeDeps) {
    this.runtime = runtime
    this.deps = deps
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
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    const memberName = input?.member !== undefined ? this.runtime.normalizeMemberTargetName(input.member) : undefined
    return this.deps.runExclusive(actor.rootId, async () => {
      if (!this.runtime.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const member = memberName !== undefined ? this.runtime.requireTeamMember(actor.rootId, memberName) : undefined
      const status = await this.runWorktreeHostOp(() =>
        this.runtime.host.worktreeStatus(actor.rootId, member ? { id: member.id, name: member.name } : undefined))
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
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    const name = this.runtime.normalizeMemberTargetName(input.member)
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
    return this.deps.runExclusive(actor.rootId, async () => {
      if (!this.runtime.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const member = this.runtime.requireTeamMember(actor.rootId, name)
      return this.runWorktreeHostOp(() => this.runtime.host.mergeMemberWorktree({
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
    const actor = this.runtime.requireEnabledActor(callerId)
    this.runtime.requireLead(actor)
    const name = this.runtime.normalizeMemberTargetName(input.member)
    if (input.confirm !== true) {
      throw new TeamError(
        'TEAM_WORKTREE_CONFIRM_REQUIRED',
        `discarding teammate "${name}"'s worktree requires confirm: true`,
        400,
      )
    }
    return this.deps.runExclusive(actor.rootId, async () => {
      if (!this.runtime.host.isTeamEnabled(actor.rootId)) {
        throw new TeamError('TEAM_DISABLED', 'team mode is not enabled', 409)
      }
      const member = this.runtime.requireTeamMember(actor.rootId, name)
      return this.runWorktreeHostOp(() => this.runtime.host.discardMemberWorktree({
        rootId: actor.rootId,
        memberId: member.id,
        memberName: member.name,
        confirm: true,
      }))
    })
  }
}

