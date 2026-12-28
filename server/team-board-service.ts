// TeamBoardService — task board CAS revisions, dependency validation, ownership rules and auto-claim.
//
// Delivery and snapshot fan-out enter through injected callbacks so board
// mutations stay unit-testable without SessionManager or the pump loop.

import { TEAM_LEAD_NAME, TEAM_MAX_TASKS, TEAM_REPORT_EVIDENCE_FILES_MAX, TEAM_REPORT_EVIDENCE_ITEM_MAX, TEAM_REPORT_EVIDENCE_TESTS_MAX, TEAM_REPORT_FEEDBACK_MAX, TEAM_REPORT_FIELD_MAX, TEAM_REPORT_SUMMARY_MAX, TEAM_TASK_ACCEPTANCE_ITEM_MAX, TEAM_TASK_ACCEPTANCE_MAX, TEAM_TASK_DESCRIPTION_MAX, TEAM_TASK_STATUSES, TEAM_TASK_SUBJECT_MAX, TEAM_TASK_WRITE_SCOPES_MAX, TEAM_TASK_WRITE_SCOPE_MAX_LEN, formatTaskAutoClaimText, formatTaskChangesRequestedText, formatTeamMessageText, formatTeamReportNoticeText, isTeamReportOutcome, normalizeTeamWriteScopePattern, teamTaskOpenBlockers } from '../shared/team.js'
import type { TeamReportEvidence, TeamReportInput, TeamReportTest, TeamSnapshot, TeamTask, TeamTaskCreateInput, TeamTaskReport, TeamTaskStatus, TeamTaskUpdateInput } from '../shared/team.js'
import { pickAutoClaimTask } from './team-board.js'
import { TeamRuntime, errorMessage } from './team-core.js'
import type { TeamActor, TeamDeliverRecordInput, TeamDeliverRecordResult, TeamMemberBinding } from './team-core.js'
import { TeamError } from './team-error.js'
import type { TeamRecord } from './team-store.js'
import { createLogger } from './log.js'

const log = createLogger('team')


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

export interface TeamBoardDeps {
  broadcastSnapshot: (rootId: string) => Promise<TeamSnapshot>
  deliverAndRecord: (rootId: string, input: TeamDeliverRecordInput) => Promise<TeamDeliverRecordResult>
  hasPendingDeliveries: (targetId: string) => boolean
}

export class TeamBoardService {
  private readonly runtime: TeamRuntime
  private readonly deps: TeamBoardDeps

  constructor(runtime: TeamRuntime, deps: TeamBoardDeps) {
    this.runtime = runtime
    this.deps = deps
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
    const actor = this.runtime.requireEnabledActor(callerId)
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
      this.runtime.assertKnownMember(actor.rootId, owner)
    }

    const task = await this.runtime.mutateRecord(actor.rootId, (draft) => {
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
    await this.deps.broadcastSnapshot(actor.rootId)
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
    const actor = this.runtime.requireEnabledActor(callerId)
    if (filter?.status !== undefined && !TEAM_TASK_STATUSES.includes(filter.status)) {
      throw new TeamError('TEAM_TASK_INVALID', 'invalid task status filter', 400)
    }
    const record = await this.runtime.readRecord(actor.rootId)
    if (!record) return []
    return record.tasks
      .filter((t) => t.deletedAt === undefined)
      .filter((t) => filter?.status === undefined || t.status === filter.status)
      .filter((t) => filter?.owner === undefined || t.owner === filter.owner)
      .map((t) => structuredClone(t))
  }

  async getTask(callerId: string, taskId: string): Promise<TeamTask> {
    const actor = this.runtime.requireEnabledActor(callerId)
    const record = await this.runtime.readRecord(actor.rootId)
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
    const actor = this.runtime.requireEnabledActor(callerId)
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
      const worktreeBranch = this.runtime.host.sessionState(actor.sessionId)?.worktreeBranch
      if (worktreeBranch) evidence = { ...(evidence ?? {}), branch: worktreeBranch }
    }
    const blocker = outcome === 'blocked' ? this.normalizeReportText(input.blocker, 'blocker') : undefined
    const question = outcome === 'question' ? this.normalizeReportText(input.question, 'question') : undefined
    const task = await this.runtime.mutateRecord(actor.rootId, (draft) => {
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
    await this.deps.broadcastSnapshot(actor.rootId)
    if (actor.role === 'member') {
      const report = task.report
      if (report) {
        // The structured report notice replaces this turn's generic completion
        // notice; set the dedupe flag before delivery so a settle landing
        // during the await cannot double-notify.
        this.runtime.memberReportedToLead.set(actor.sessionId, actor.rootId)
        try {
          const text = formatTeamReportNoticeText(actor.name, task, report)
          await this.deps.deliverAndRecord(actor.rootId, {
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
    const actor = this.runtime.requireEnabledActor(callerId)
    const taskId = typeof rawTaskId === 'string' ? rawTaskId.trim() : ''
    if (!taskId) throw new TeamError('TEAM_TASK_INVALID', 'taskId is required', 400)
    const changed = await this.runtime.mutateRecord(actor.rootId, (draft) => {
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
      await this.deps.broadcastSnapshot(actor.rootId)
      await this.maybeAutoClaim(actor.rootId)
    }
  }

  async updateTask(callerId: string, input: TeamTaskUpdateInput): Promise<TeamTask> {
    const actor = this.runtime.requireEnabledActor(callerId)
    const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
    if (!taskId) throw new TeamError('TEAM_TASK_INVALID', 'taskId is required', 400)
    const action = input.action
    const task = await this.runtime.mutateRecord(actor.rootId, (draft) => {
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
          if (input.owner !== undefined) this.runtime.requireLead(actor)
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
            if (nextOwner !== undefined) this.runtime.assertKnownMember(actor.rootId, nextOwner)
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
          this.runtime.requireLead(actor)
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
          this.runtime.requireLead(actor)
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
    await this.deps.broadcastSnapshot(actor.rootId)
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
      const member = this.runtime.host.listMembers(actor.rootId).find((m) => m.name === owner)
      if (!member) {
        log.warn(`[team ${actor.rootId}] changes-requested message skipped: teammate "${owner}" not found`)
      } else {
        const body = formatTaskChangesRequestedText(result, result.verification.feedback)
        try {
          await this.deps.deliverAndRecord(actor.rootId, {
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

  /** Internal port entry point for the task tool: trigger auto-claim after a
   *  TaskCreated hook allowed a deferred unowned create (either the lead or a
   *  teammate session may create an unowned task). Returns the claimed task,
   *  or null when nothing was claimable. */
  async autoClaimBoard(callerId: string): Promise<TeamTask | null> {
    const actor = this.runtime.requireEnabledActor(callerId)
    return this.maybeAutoClaim(actor.rootId)
  }

  /** Opt-in auto-claim (Phase C-1): hand the first ready unowned pending task
   *  to an idle teammate. Any failure is logged and swallowed so it never
   *  blocks the settle/task mutation that triggered it. The claim is atomic
   *  inside mutateRecord; delivery happens after the store lock is released. */
  async maybeAutoClaim(rootId: string, preferredMemberId?: string): Promise<TeamTask | null> {
    if (this.runtime.teardownRoots.has(rootId)) return null
    if (!this.runtime.settingsOf(rootId).autoClaim) return null
    try {
      const record = await this.runtime.readRecord(rootId)
      if (!record || record.autoClaim !== true || !this.runtime.host.isTeamEnabled(rootId)) return null
      if (!pickAutoClaimTask(record.tasks)) return null
      const members = this.runtime.host.listMembers(rootId)
      const approvedShutdown = new Set(
        (record.shutdownRequests ?? [])
          .filter((request) => request.state === 'approved')
          .map((request) => request.memberId),
      )
      const claimable = (member: TeamMemberBinding): boolean => {
        const state = this.runtime.host.sessionState(member.id)
        if (!state) return false
        if (state.id === rootId || state.teamRootId !== rootId || state.teamName !== member.name) return false
        if (state.running !== true || state.slept === true || state.terminated === true) return false
        if (state.turnInFlight === true || state.phase === 'working') return false
        if ((state.pendingPermissionCount ?? 0) > 0) return false
        if (approvedShutdown.has(member.id)) return false
        if (this.deps.hasPendingDeliveries(member.id)) return false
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
      const claimed = await this.runtime.mutateRecord(rootId, (draft) => {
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
      await this.deps.broadcastSnapshot(rootId)
      const body = formatTaskAutoClaimText(claimed)
      try {
        await this.deps.deliverAndRecord(rootId, {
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
      const record = await this.runtime.store.read(rootId)
      this.runtime.noteSettings(rootId, record)
      const task = record?.tasks.find((candidate) => candidate.id === taskId && candidate.deletedAt === undefined)
      return task ? structuredClone(task) : null
    } catch {
      return null
    }
  }
}

