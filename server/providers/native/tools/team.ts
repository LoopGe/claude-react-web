// Agent Team tools + dynamic Team policy (neutral core side).
//
// The seventeen team_* tools delegate every action through the host's
// TeamToolPort. The coordination tools (spawn / member / task / message /
// report / wait / permission request) never touch files or the network; the
// worktree delivery tools (team_worktree_status / merge / discard) act on git
// branches, worktrees and the lead's workspace through the host on the lead's
// behalf. NativeSession mounts them on the MAIN thread only while the live
// Team mode is enabled (the lead-only tools — team_spawn, team_member_update,
// team_remove_member, team_worktree_status, team_worktree_merge,
// team_worktree_discard, team_wait, team_permission_request, team_disband —
// are hidden from members) and strips them from nested Agent/Task runs. The
// matching policy is rendered per turn so a Team mode toggle lands on the next
// turn without a respawn. `team_task_create` / `team_task_update` also
// dispatch the task-board TaskCreated / TaskCompleted hooks through the
// session's ToolHookPort.

import {
  formatTaskAssignmentText,
  isTeamMemberPermissionMode,
  isTeamMemberUpdateAction,
  isTeamReportOutcome,
  isTeamShutdownDecision,
  isTeamSpawnContext,
  isTeamWaitEventKind,
  TEAM_LEAD_NAME,
  TEAM_MEMBER_PERMISSION_MODES,
  TEAM_MEMBER_UPDATE_ACTIONS,
  TEAM_REPORT_OUTCOMES,
  TEAM_SHUTDOWN_DECISIONS,
  TEAM_SPAWN_CONTEXTS,
  TEAM_TASK_STATUSES,
  TEAM_TASK_UPDATE_ACTIONS,
  TEAM_WAIT_EVENT_KINDS,
  type TeamErrorCode,
  type TeamDisbandInput,
  type TeamMemberSpawnInput,
  type TeamMemberUpdateInput,
  type TeamMessage,
  type TeamPermissionRequestInput,
  type TeamReportEvidence,
  type TeamReportInput,
  type TeamShutdownResponseInput,
  type TeamTask,
  type TeamTaskCreateInput,
  type TeamTaskStatus,
  type TeamTaskUpdateAction,
  type TeamTaskUpdateInput,
  type TeamWaitEventKind,
  type TeamWaitInput,
  type TeamWorktreeDiscardInput,
  type TeamWorktreeMergeInput,
} from '../../../../shared/team.js'
import { createLogger } from '../../../log.js'
import { TeamToolError, type TeamToolContext, type TeamToolPort } from '../../team-port.js'
import { ToolInputError, type ToolContext, type ToolDef, type ToolOutcome } from './types.js'
import type { ToolHookPort } from './hook-port.js'

const log = createLogger('native-team')

export const TEAM_TOOL_NAMES: ReadonlySet<string> = new Set([
  'team_spawn',
  'team_member_update',
  'team_remove_member',
  'team_list_agents',
  'team_send_message',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  'team_report',
  'team_worktree_status',
  'team_worktree_merge',
  'team_worktree_discard',
  'team_shutdown_response',
  'team_disband',
  'team_wait',
  'team_permission_request',
])

/** Team tools mounted for the lead only; NativeSession filters these out for
 *  teammate sessions (members cannot spawn or manage members, manage isolated
 *  worktrees, wait on the board, request permission changes, or disband the
 *  team). */
export const TEAM_LEAD_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'team_spawn',
  'team_member_update',
  'team_remove_member',
  'team_worktree_status',
  'team_worktree_merge',
  'team_worktree_discard',
  'team_disband',
  'team_wait',
  'team_permission_request',
])

export const TEAM_SPAWN_GUIDANCE = 'Spawn a named standalone teammate session that works asynchronously and can be messaged later; optionally compose per-member model, effort, agent preset, permission mode and context (fresh default, or fork to seed the lead\'s completed conversation history).'
export const TEAM_MEMBER_UPDATE_GUIDANCE = 'Lead-only: stop a teammate\'s current turn, sleep an idle teammate, wake a dormant/slept teammate without starting a turn, rename a teammate (pass name), or request a graceful shutdown (pass reason; the member answers with team_shutdown_response).'
export const TEAM_REMOVE_MEMBER_GUIDANCE = 'Lead-only, destructive: permanently remove a teammate and delete its session; its open team tasks return to the unowned pending pool. Use only when the user agrees or the teammate is done.'
export const TEAM_LIST_AGENTS_GUIDANCE = 'List the team lead and teammates with their roles, session ids and live status.'
export const TEAM_SEND_MESSAGE_GUIDANCE = 'Send a team message to the lead or a teammate; a busy target queues it unless steer is requested.'
export const TEAM_TASK_CREATE_GUIDANCE = 'Create a shared team task with an owner, dependencies, write scopes and optional acceptance criteria. Assigning a teammate notifies and wakes them by default (pass notify:false to skip).'
export const TEAM_TASK_LIST_GUIDANCE = 'List active shared team tasks, optionally filtered by status or owner.'
export const TEAM_TASK_GET_GUIDANCE = 'Read one shared team task by id.'
export const TEAM_TASK_UPDATE_GUIDANCE = 'Update a shared team task (claim, release, edit, complete, accept, request changes, cancel, reopen, delete). edit can replace subject/description/writeScopes/acceptanceCriteria/blockedBy and (lead only) owner in one atomic call; assigning a teammate as owner notifies and wakes them by default (pass notify:false to skip).'
export const TEAM_REPORT_GUIDANCE = 'Submit a structured report on a shared task you own: done moves it to pending_review for lead verification; blocked/question keep it in progress; include summary and optional evidence, blocker or question.'
export const TEAM_WORKTREE_STATUS_GUIDANCE = 'Lead-only, read-only: show derived delivery status for worktree-isolated teammates (ahead/behind, merged, dirty, diff, conflicts, lead target); use before merge or discard.'
export const TEAM_WORKTREE_MERGE_GUIDANCE = 'Lead-only: merge an isolated teammate branch into the lead workspace with --no-ff; refuses busy members, a dirty or detached lead workspace, and uncommitted member work unless commitUncommitted:true; conflicts abort without changing the lead workspace.'
export const TEAM_WORKTREE_DISCARD_GUIDANCE = 'Lead-only, destructive: remove an isolated teammate worktree and branch and return the member to the shared workspace; requires confirm:true; refused while the member is working.'
export const TEAM_SHUTDOWN_RESPONSE_GUIDANCE = 'Respond to a lead shutdown request (only the targeted member): approve ends your turn and sleeps you after it settles; reject keeps you working and requires a reason.'
export const TEAM_DISBAND_GUIDANCE = 'Lead-only, destructive: disband the team (confirm:true) — deletes every teammate session, removes worktree dirs (keeps branches), clears the task board, messages and team store, keeps the lead session; goes through the normal permission gate; prefer graceful shutdowns first.'
export const TEAM_WAIT_GUIDANCE = 'Lead-only, read-only: wait for the next team event (task, message, shutdown, member, approval, stale, settings) or a bounded timeout instead of polling; pass the previous seq as sinceSeq.'
export const TEAM_PERMISSION_REQUEST_GUIDANCE = 'Lead-only: ask the USER to approve a teammate permission-mode change or an extra allowed path (exactly one of permissionMode or allowedPath); the lead cannot change permissions itself and the user decides on the Team page.'

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new ToolInputError(`${field} must be a string`)
  return value
}

function asOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new ToolInputError(`${field} must be a string`)
  return value
}

function asOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new ToolInputError(`${field} must be a boolean`)
  return value
}

function asOptionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ToolInputError(`${field} must be a number`)
  return value
}

function asStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new ToolInputError(`${field} must be an array of strings`)
  }
  return value as string[]
}

/** Shape-validate the optional structured evidence object of `team_report`.
 *  Semantic limits (counts, lengths) are the backend's TEAM_REPORT_INVALID. */
function parseReportEvidence(value: unknown): TeamReportEvidence | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ToolInputError('evidence must be an object')
  }
  const raw = value as Record<string, unknown>
  const evidence: TeamReportEvidence = {}
  const files = asStringArray(raw.files, 'evidence.files')
  if (files !== undefined) evidence.files = files
  if (raw.tests !== undefined) {
    if (!Array.isArray(raw.tests)) throw new ToolInputError('evidence.tests must be an array')
    evidence.tests = raw.tests.map((item, index) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new ToolInputError(`evidence.tests[${index}] must be an object`)
      }
      const entry = item as Record<string, unknown>
      const command = asString(entry.command, `evidence.tests[${index}].command`)
      if (typeof entry.ok !== 'boolean') {
        throw new ToolInputError(`evidence.tests[${index}].ok must be a boolean`)
      }
      return { command, ok: entry.ok }
    })
  }
  const commit = asOptionalString(raw.commit, 'evidence.commit')
  if (commit !== undefined) evidence.commit = commit
  const branch = asOptionalString(raw.branch, 'evidence.branch')
  if (branch !== undefined) evidence.branch = branch
  return evidence
}

function teamErrorOutcome(code: TeamErrorCode, message: string): ToolOutcome {
  return { text: JSON.stringify({ error: { code, message } }), isError: true }
}

/** Marker for a tool-authored error outcome (hook block) returned through
 *  `invoke`: the text is prose for the model, not JSON. */
class HookBlocked {
  constructor(readonly outcome: ToolOutcome) {}
}

async function notifyAssignee(
  sessionId: string,
  port: TeamToolPort,
  task: TeamTask,
  owner: string,
): Promise<{ task: TeamTask; message?: TeamMessage; notificationError?: { code: TeamErrorCode; message: string } }> {
  try {
    const message = await port.sendMessage(sessionId, { to: owner, text: formatTaskAssignmentText(task) })
    return { task, message }
  } catch (err) {
    if (err instanceof TeamToolError) {
      return { task, notificationError: { code: err.code, message: err.message } }
    }
    throw err
  }
}

async function invoke(fn: () => Promise<unknown>): Promise<ToolOutcome> {
  try {
    const value = await fn()
    if (value instanceof HookBlocked) return value.outcome
    return { text: JSON.stringify(value) }
  } catch (err) {
    if (err instanceof TeamToolError) return teamErrorOutcome(err.code, err.message)
    throw err
  }
}

const TEAM_PROMPT_ORDER = 190

export function createTeamTools(port: TeamToolPort, sessionId: string, hooks?: ToolHookPort): ToolDef[] {
  const teamSpawn: ToolDef<Record<string, unknown>> = {
    name: 'team_spawn',
    description:
      'Spawn a durable teammate as an independent session with its own transcript and context. By default the teammate shares this working directory and inherits your session configuration; pass isolation "worktree" to give it its own git worktree and branch cut from your current workspace HEAD. Optional per-member overrides: model (an exact id from this profile\'s model list), effort (a level the effective model offers; null clears your inherited level — changing the model also drops it), agent (an enabled personal agent preset; null clears your inherited persona), permissionMode ("default" = Ask, "auto", "bypassPermissions"; never broader than your own) and context ("fresh" default starts the teammate with an empty conversation; "fork" seeds it with your completed conversation history up to now — requires at least one completed lead turn and uses more context tokens; prefer "fresh" unless the teammate needs prior context). An agent preset\'s own model/effort/permissionMode pins win at runtime and conflict with an explicit override of the same field — use a preset without the pin instead. The teammate runs asynchronously and can be messaged later with team_send_message. Only the lead can spawn teammates. Use Agent/Task instead for a one-shot nested subtask whose only output is a final report.',
    guidance: TEAM_SPAWN_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    schema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Unique teammate name: lowercase letters, digits and hyphens, starting with a letter, max 32 chars; cannot be "lead".',
        },
        prompt: {
          type: 'string',
          description: 'Optional initial task delivered to the new teammate as its first user message.',
        },
        isolation: {
          type: 'string',
          enum: ['shared', 'worktree'],
          description: 'Workspace isolation: "shared" (default) works in this session\'s directory; "worktree" gets its own git worktree and branch cut from the lead\'s current workspace HEAD.',
        },
        model: {
          type: 'string',
          description: 'Optional base model override — must be one of this profile\'s models. Omit to inherit the lead\'s model.',
        },
        effort: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Optional reasoning level for the effective model; null clears the lead\'s inherited explicit level. Omit to inherit (or let a changed model\'s default apply).',
        },
        agent: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Optional enabled personal agent preset name (prompt/tools/skills/MCP/hooks/maxTurns and pinned settings); null clears the lead\'s inherited persona. Omit to inherit.',
        },
        permissionMode: {
          type: 'string',
          enum: [...TEAM_MEMBER_PERMISSION_MODES],
          description: 'Optional permission mode: "default" (Ask), "auto" or "bypassPermissions". May not be broader than the lead\'s own mode. Omit to inherit.',
        },
        context: {
          type: 'string',
          enum: [...TEAM_SPAWN_CONTEXTS],
          description: 'Conversation context seed: fresh (default) starts empty; fork inherits the lead\'s completed conversation history up to now — requires the lead to have at least one completed turn and uses more context tokens.',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    async run(input) {
      const name = asString(input.name, 'name')
      const prompt = asOptionalString(input.prompt, 'prompt')
      const isolation = asOptionalString(input.isolation, 'isolation')
      if (isolation !== undefined && isolation !== 'shared' && isolation !== 'worktree') {
        throw new ToolInputError('isolation must be "shared" or "worktree"')
      }
      const model = asOptionalString(input.model, 'model')
      let effort: string | null | undefined
      if (input.effort === null) effort = null
      else if (input.effort !== undefined) effort = asString(input.effort, 'effort')
      let agent: string | null | undefined
      if (input.agent === null) agent = null
      else if (input.agent !== undefined) agent = asString(input.agent, 'agent')
      const permissionMode = asOptionalString(input.permissionMode, 'permissionMode')
      if (permissionMode !== undefined && !isTeamMemberPermissionMode(permissionMode)) {
        throw new ToolInputError(`permissionMode must be one of ${TEAM_MEMBER_PERMISSION_MODES.join(', ')}`)
      }
      const context = asOptionalString(input.context, 'context')
      if (context !== undefined && !isTeamSpawnContext(context)) {
        throw new ToolInputError('context must be "fresh" or "fork"')
      }
      const request: TeamMemberSpawnInput = {
        name,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(isolation !== undefined ? { isolation } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(context !== undefined ? { context } : {}),
      }
      return invoke(async () => {
        const spawned = await port.spawnMember(sessionId, request)
        return { sessionId: spawned.sessionId, name: spawned.name }
      })
    },
  }

  const teamMemberUpdate: ToolDef<Record<string, unknown>> = {
    name: 'team_member_update',
    description:
      'Manage a teammate\'s lifecycle. Only the lead can call this. action "stop" interrupts the teammate\'s current assistant turn or queued input; a teammate with no turn in flight (idle, dormant, or only running background work such as a background subagent or embedded terminal) is a no-op. Queued team messages stay pending for a later idle boundary instead of starting a new turn, and no completion notice is sent for the aborted turn. action "sleep" unloads an idle teammate to dormant to release its resources; a teammate in the working phase (including background work) is refused — wait for its work to finish, or stop an in-flight turn first. action "wake" resumes a dormant or slept teammate without starting a turn (an already-live teammate is a no-op). action "rename" changes the teammate\'s name to `name` (required; same slug rules as team_spawn; task owners and open shutdown requests follow the new name). action "shutdown_request" asks the teammate to wrap up gracefully with an optional `reason`: the member receives a Team notice and answers with team_shutdown_response; an approved member finishes its current turn and is then put to sleep. Returns the member\'s state after the action (for shutdown_request, the fresh member state).',
    guidance: TEAM_MEMBER_UPDATE_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    schema: {
      type: 'object',
      properties: {
        member: {
          type: 'string',
          description: 'Teammate name as shown by team_list_agents; cannot be "lead".',
        },
        action: {
          type: 'string',
          enum: [...TEAM_MEMBER_UPDATE_ACTIONS],
          description: 'Lifecycle action to apply: "stop" (interrupt current turn), "sleep" (idle only), "wake" (resume dormant/slept), "rename" (requires name) or "shutdown_request" (graceful; optional reason).',
        },
        name: {
          type: 'string',
          description: 'rename: the new teammate name (lowercase letters, digits and hyphens, starting with a letter, max 32 chars; cannot be "lead").',
        },
        reason: {
          type: 'string',
          description: 'shutdown_request: optional reason shown to the teammate.',
        },
      },
      required: ['member', 'action'],
      additionalProperties: false,
    },
    async run(input) {
      const member = asString(input.member, 'member')
      const action = asString(input.action, 'action')
      if (!isTeamMemberUpdateAction(action)) {
        throw new ToolInputError(`action must be one of ${TEAM_MEMBER_UPDATE_ACTIONS.join(', ')}`)
      }
      const name = asOptionalString(input.name, 'name')
      const reason = asOptionalString(input.reason, 'reason')
      if (action === 'rename' && (name === undefined || name.trim() === '')) {
        throw new ToolInputError('name is required for rename')
      }
      const request: TeamMemberUpdateInput = {
        member,
        action,
        ...(action === 'rename' ? { name: (name as string).trim() } : {}),
        ...(action === 'shutdown_request' && reason !== undefined ? { reason } : {}),
      }
      return invoke(async () => {
        const updated = await port.updateMember(sessionId, request)
        return { member: updated }
      })
    },
  }

  const teamRemoveMember: ToolDef<Record<string, unknown>> = {
    name: 'team_remove_member',
    description:
      'Permanently remove a teammate from the team. Destructive: the teammate\'s session is deleted (its session entry, handle and context are gone), any pending or in-progress team tasks it owns are released back to the unowned pending pool (completed/cancelled history keeps the owner name), and its pending queued team deliveries are discarded; the team message log stays. Use this only when the user agrees the teammate should be removed or the teammate is done. Requires user permission unless permissions are bypassed. Only the lead can call this.',
    guidance: TEAM_REMOVE_MEMBER_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    schema: {
      type: 'object',
      properties: {
        member: {
          type: 'string',
          description: 'Teammate name as shown by team_list_agents; cannot be "lead".',
        },
      },
      required: ['member'],
      additionalProperties: false,
    },
    async run(input) {
      const member = asString(input.member, 'member')
      return invoke(async () => {
        const removed = await port.removeMember(sessionId, member)
        return { removed: true, member: removed }
      })
    },
  }

  const teamListAgents: ToolDef<Record<string, unknown>> = {
    name: 'team_list_agents',
    description:
      'List the team lead and every teammate with their session id, role, current status (idle, working, dormant or terminated, plus pending permission count), any worktree branch and their effective configuration (model, effort, permissionMode, agent). Use it to see who is available, still working, or how a teammate was composed. For a worktree-isolated teammate\'s delivery details (ahead/behind, dirty, diff, conflicts), use team_worktree_status.',
    guidance: TEAM_LIST_AGENTS_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    readOnlyHint: true,
    isConcurrencySafe: () => true,
    schema: { type: 'object', properties: {}, additionalProperties: false },
    async run() {
      return invoke(async () => {
        const agents = await port.listAgents(sessionId)
        return { agents }
      })
    },
  }

  const teamSendMessage: ToolDef<Record<string, unknown>> = {
    name: 'team_send_message',
    description:
      'Send a team message to "lead" or to a teammate name. The target receives it as a user message with a sender prefix: an idle target starts a new turn, a busy target queues it unless steer is true (which attempts to inject it into the in-progress turn). A non-slept dormant target may be resumed; asleep or terminated targets are unavailable.',
    guidance: TEAM_SEND_MESSAGE_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    schema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Target name: "lead" or a teammate name in this team.' },
        text: { type: 'string', description: 'Message text to deliver.' },
        steer: { type: 'boolean', description: 'Attempt mid-turn injection instead of queueing while the target is working.' },
      },
      required: ['to', 'text'],
      additionalProperties: false,
    },
    async run(input) {
      const to = asString(input.to, 'to')
      const text = asString(input.text, 'text')
      if (input.steer !== undefined && typeof input.steer !== 'boolean') {
        throw new ToolInputError('steer must be a boolean')
      }
      const steer = input.steer === true
      return invoke(async () => {
        const message = await port.sendMessage(sessionId, { to, text, ...(steer ? { steer: true } : {}) })
        return { message }
      })
    },
  }

  const teamTaskCreate: ToolDef<Record<string, unknown>> = {
    name: 'team_task_create',
    description:
      'Create a task on the shared team task board. The task gets a task-N id, starts pending, and carries an owner, dependencies (blockedBy), writeScopes, optional acceptanceCriteria and a CAS revision. When owner is a teammate, a team message is sent to them by default so they wake and act (pass notify:false to skip); other task changes do not wake anyone. A configured TaskCreated hook runs before the task is kept — if it blocks, the task is not created and the hook reason is returned as the tool error.',
    guidance: TEAM_TASK_CREATE_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    schema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'Short imperative task title (max 200 chars).' },
        description: { type: 'string', description: 'Detailed task instructions (max 16384 chars).' },
        owner: { type: 'string', description: 'Optional owner name: "lead" or a teammate name.' },
        notify: { type: 'boolean', description: 'When owner is a teammate: send them a team message that wakes them (default true). Ignored without a teammate owner.' },
        blockedBy: {
          type: 'array',
          items: { type: 'string' },
          description: 'Task ids that must be completed before this task can be claimed or completed.',
        },
        writeScopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relative file/glob hints for this task\'s writes. Advisory by default; enforced against teammate Write/Edit/NotebookEdit when the team enables writeScopes enforcement. Never a file lock.',
        },
        acceptanceCriteria: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional acceptance criteria the verification loop checks the work against when the owner reports the task done.',
        },
      },
      required: ['subject'],
      additionalProperties: false,
    },
    async run(input, ctx: ToolContext) {
      const subject = asString(input.subject, 'subject')
      const description = asOptionalString(input.description, 'description')
      const owner = asOptionalString(input.owner, 'owner')
      const notify = asOptionalBoolean(input.notify, 'notify')
      const blockedBy = asStringArray(input.blockedBy, 'blockedBy')
      const writeScopes = asStringArray(input.writeScopes, 'writeScopes')
      const acceptanceCriteria = asStringArray(input.acceptanceCriteria, 'acceptanceCriteria')
      const request: TeamTaskCreateInput = {
        subject,
        ...(description !== undefined ? { description } : {}),
        ...(owner !== undefined ? { owner } : {}),
        ...(blockedBy !== undefined ? { blockedBy } : {}),
        ...(writeScopes !== undefined ? { writeScopes } : {}),
        ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
      }
      return invoke(async () => {
        // An unowned create may auto-claim the new task, so it must wait for
        // the TaskCreated hook: a blocked/rolled-back task must never wake an
        // idle teammate. The claim is triggered after the hook allows it.
        const deferAutoClaim = hooks !== undefined && owner === undefined
        const task = deferAutoClaim
          ? await port.createTask(sessionId, request, { deferAutoClaim: true })
          : await port.createTask(sessionId, request)
        // TaskCreated runs BEFORE the assignment notice: a blocked creation
        // must not wake the owner for a task that was rolled back.
        if (hooks) {
          const rollback = async (): Promise<void> => {
            try {
              await port.discardTask(sessionId, task.id)
            } catch (rollbackErr) {
              // Rollback is best-effort: the original hook result/error is
              // what the model sees.
              log.warn(`[${sessionId}] failed to roll back task ${task.id} after TaskCreated hook`, rollbackErr)
            }
          }
          let decision
          try {
            decision = await hooks.dispatch('TaskCreated', {
              task_id: task.id,
              task_subject: task.subject,
              task_description: task.description,
            }, ctx.signal)
          } catch (err) {
            await rollback()
            throw err
          }
          if (decision.action === 'block') {
            const reason = decision.block?.reason ?? 'blocked by hook'
            await rollback()
            return new HookBlocked({
              text: `Task "${task.subject}" (${task.id}) was not created: ${reason}`,
              isError: true,
            })
          }
        }
        // Trigger the deferred auto-claim only after the hook allowed the
        // creation (best-effort: the task exists either way).
        let finalTask = task
        if (deferAutoClaim) {
          try {
            const claimed = await port.autoClaim(sessionId)
            if (claimed !== null && claimed.id === task.id) finalTask = claimed
          } catch (autoClaimErr) {
            log.warn(`[${sessionId}] auto-claim after creating task ${task.id} failed`, autoClaimErr)
          }
        }
        // Only the explicitly requested teammate owner gets the assignment
        // notice; an auto-claimed owner already received the auto-claim message.
        if (notify === false || owner === undefined || owner === TEAM_LEAD_NAME || finalTask.owner !== owner) {
          return { task: finalTask }
        }
        return notifyAssignee(sessionId, port, finalTask, owner)
      })
    },
  }

  const teamTaskList: ToolDef<Record<string, unknown>> = {
    name: 'team_task_list',
    description:
      'List active tasks on the shared team task board, optionally filtered by status or owner. Deleted tasks are omitted.',
    guidance: TEAM_TASK_LIST_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    readOnlyHint: true,
    isConcurrencySafe: () => true,
    schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: [...TEAM_TASK_STATUSES], description: 'Only tasks in this status.' },
        owner: { type: 'string', description: 'Only tasks owned by this name.' },
      },
      additionalProperties: false,
    },
    async run(input) {
      const status = asOptionalString(input.status, 'status') as TeamTaskStatus | undefined
      const owner = asOptionalString(input.owner, 'owner')
      if (status !== undefined && !(TEAM_TASK_STATUSES as readonly string[]).includes(status)) {
        throw new ToolInputError(`status must be one of ${TEAM_TASK_STATUSES.join(', ')}`)
      }
      const filter = {
        ...(status !== undefined ? { status } : {}),
        ...(owner !== undefined ? { owner } : {}),
      }
      return invoke(async () => {
        const tasks = await port.listTasks(sessionId, Object.keys(filter).length > 0 ? filter : undefined)
        return { tasks }
      })
    },
  }

  const teamTaskGet: ToolDef<Record<string, unknown>> = {
    name: 'team_task_get',
    description: 'Read one task from the shared team task board by id (for example "task-3").',
    guidance: TEAM_TASK_GET_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    readOnlyHint: true,
    isConcurrencySafe: () => true,
    schema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task id, e.g. "task-1".' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    async run(input) {
      const taskId = asString(input.taskId, 'taskId')
      return invoke(async () => {
        const task = await port.getTask(sessionId, taskId)
        return { task }
      })
    },
  }

  const teamTaskUpdate: ToolDef<Record<string, unknown>> = {
    name: 'team_task_update',
    description:
      'Update a task on the shared team task board. Actions: claim (take ownership, status -> in_progress; refused while dependencies are incomplete), release (clear owner, status -> pending), edit (replace subject/description/writeScopes/acceptanceCriteria/blockedBy; owner or lead — an edit carrying owner is lead only and refused on a pending_review task; blockedBy is validated for unknowns/cycles), complete (blocked until dependencies complete; owner or lead), accept (pending_review -> completed; lead only; optional feedback), request_changes (pending_review -> in_progress; lead only; feedback required and sent to the owner), cancel (status -> cancelled; owner or lead), reopen (completed/cancelled -> pending; owner or lead), delete (tombstone; refused while other tasks depend on it; owner or lead). Assigning a teammate via edit with owner sends them a team message and wakes them by default unless notify:false. A configured TaskCompleted hook runs before complete or accept lands — if it blocks, the task is unchanged and the hook reason is returned as the tool error. Pass expectedRevision to enable compare-and-set; a stale revision returns TEAM_TASK_STALE_REVISION.',
    guidance: TEAM_TASK_UPDATE_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    schema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task id, e.g. "task-1".' },
        action: { type: 'string', enum: [...TEAM_TASK_UPDATE_ACTIONS], description: 'Mutation to apply.' },
        expectedRevision: {
          type: 'number',
          description: 'CAS guard: fail with TEAM_TASK_STALE_REVISION unless the task is still at this revision.',
        },
        subject: { type: 'string', description: 'edit: new subject.' },
        description: { type: 'string', description: 'edit: new description.' },
        writeScopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'edit: replacement write scopes (relative glob patterns).',
        },
        acceptanceCriteria: {
          type: 'array',
          items: { type: 'string' },
          description: 'edit: replacement acceptance criteria the verification loop checks the work against.',
        },
        blockedBy: {
          type: 'array',
          items: { type: 'string' },
          description: 'edit: replacement dependency task ids (acyclic; unknown/deleted ids rejected).',
        },
        owner: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'edit: lead-only new owner name, or null to clear.',
        },
        notify: {
          type: 'boolean',
          description: 'edit with owner only: when the new owner is a teammate, send them a team message that wakes them (default true).',
        },
        feedback: {
          type: 'string',
          description: 'request_changes (required) or accept (optional): verification feedback; request_changes sends it to the task owner.',
        },
      },
      required: ['taskId', 'action'],
      additionalProperties: false,
    },
    async run(input, ctx: ToolContext) {
      const taskId = asString(input.taskId, 'taskId')
      const action = asString(input.action, 'action') as TeamTaskUpdateAction
      if (!(TEAM_TASK_UPDATE_ACTIONS as readonly string[]).includes(action)) {
        throw new ToolInputError(`action must be one of ${TEAM_TASK_UPDATE_ACTIONS.join(', ')}`)
      }
      if (input.expectedRevision !== undefined && typeof input.expectedRevision !== 'number') {
        throw new ToolInputError('expectedRevision must be a number')
      }
      const subject = asOptionalString(input.subject, 'subject')
      const description = asOptionalString(input.description, 'description')
      const writeScopes = asStringArray(input.writeScopes, 'writeScopes')
      const acceptanceCriteria = asStringArray(input.acceptanceCriteria, 'acceptanceCriteria')
      const blockedBy = asStringArray(input.blockedBy, 'blockedBy')
      let owner: string | null | undefined
      if (input.owner === null) owner = null
      else if (input.owner !== undefined) owner = asString(input.owner, 'owner')
      const notify = asOptionalBoolean(input.notify, 'notify')
      const feedback = asOptionalString(input.feedback, 'feedback')
      const request: TeamTaskUpdateInput = {
        taskId,
        action,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
        ...(subject !== undefined ? { subject } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(writeScopes !== undefined ? { writeScopes } : {}),
        ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
        ...(blockedBy !== undefined ? { blockedBy } : {}),
        ...(owner !== undefined ? { owner } : {}),
        ...(feedback !== undefined ? { feedback } : {}),
      }
      return invoke(async () => {
        // TaskCompleted fires on the transition INTO completed (complete or
        // accept), before the backend mutates: a block leaves the task
        // unchanged and the hook reason is the model-visible tool error.
        // Preflight the real transition conditions (role, status, CAS,
        // ownership, blockedBy) so hooks with side effects do not run for
        // calls the backend would refuse; the backend remains authoritative.
        if (hooks && (action === 'complete' || action === 'accept')) {
          const existing = await port.getTask(sessionId, taskId)
          const actor = port.context(sessionId)
          const casOk = input.expectedRevision === undefined || existing.revision === input.expectedRevision
          let validTransition = false
          if (actor !== null && casOk) {
            if (action === 'accept') {
              validTransition = actor.role === 'lead' && existing.status === 'pending_review'
            } else {
              validTransition = (actor.role === 'lead' || existing.owner === actor.name)
                && existing.status !== 'pending_review'
                && existing.status !== 'cancelled'
                && existing.status !== 'completed'
            }
            if (validTransition && existing.blockedBy.length > 0) {
              const tasks = await port.listTasks(sessionId)
              const byId = new Map(tasks.map((candidate) => [candidate.id, candidate] as const))
              validTransition = existing.blockedBy.every((depId) => {
                const dep = byId.get(depId)
                return dep !== undefined && dep.deletedAt === undefined && dep.status === 'completed'
              })
            }
          }
          if (validTransition) {
            const decision = await hooks.dispatch('TaskCompleted', {
              task_id: existing.id,
              task_subject: existing.subject,
              task_description: existing.description,
            }, ctx.signal)
            if (decision.action === 'block') {
              const reason = decision.block?.reason ?? 'blocked by hook'
              return new HookBlocked({
                text: `Task "${existing.subject}" (${existing.id}) was not completed: ${reason}`,
                isError: true,
              })
            }
          }
        }
        const task = await port.updateTask(sessionId, request)
        // Notify only the teammate the lead explicitly assigned via `edit`
        // with an explicit owner. `owner: null` (a task auto-claim may grab it
        // immediately — its returned owner differs from the requested null)
        // and edits without an owner never send an assignment notice, and the
        // returned owner must match the requested one so an auto-claimed
        // owner does not get a duplicate notice.
        if (
          action !== 'edit'
          || notify === false
          || owner === undefined
          || owner === null
          || owner === TEAM_LEAD_NAME
          || task.owner !== owner
        ) return { task }
        return notifyAssignee(sessionId, port, task, owner)
      })
    },
  }

  const teamReport: ToolDef<Record<string, unknown>> = {
    name: 'team_report',
    description:
      'Submit a structured report on a shared team task you own (the lead may also report). outcome "done" moves the task from in_progress to pending_review so the lead can verify it (accept or request_changes); "blocked" and "question" keep the task in_progress and carry a blocker or question. Attach optional evidence (files, test commands with pass/fail, commit, branch). The lead gets a Team notice with the outcome and summary; the full report stays on the task (team_task_get). Pass expectedRevision to guard against a concurrent change.',
    guidance: TEAM_REPORT_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    schema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task id, e.g. "task-1".' },
        outcome: {
          type: 'string',
          enum: [...TEAM_REPORT_OUTCOMES],
          description: '"done" moves the task to pending_review; "blocked" and "question" keep it in_progress.',
        },
        summary: { type: 'string', description: 'Concise report of what was done, what is blocked, or what you need answered.' },
        evidence: {
          type: 'object',
          properties: {
            files: {
              type: 'array',
              items: { type: 'string' },
              description: 'Files or paths changed or inspected.',
            },
            tests: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  command: { type: 'string', description: 'Test command that was run.' },
                  ok: { type: 'boolean', description: 'Whether the command passed.' },
                },
                required: ['command', 'ok'],
                additionalProperties: false,
              },
              description: 'Test commands run and whether they passed.',
            },
            commit: { type: 'string', description: 'Commit hash, when one was made.' },
            branch: { type: 'string', description: 'Branch name, when relevant.' },
          },
          additionalProperties: false,
        },
        blocker: { type: 'string', description: 'blocked: what external dependency or obstacle stops the work.' },
        question: { type: 'string', description: 'question: the decision or answer you need.' },
        expectedRevision: {
          type: 'number',
          description: 'CAS guard: fail with TEAM_TASK_STALE_REVISION unless the task is still at this revision.',
        },
      },
      required: ['taskId', 'outcome', 'summary'],
      additionalProperties: false,
    },
    async run(input) {
      const taskId = asString(input.taskId, 'taskId')
      const outcome = asString(input.outcome, 'outcome')
      if (!isTeamReportOutcome(outcome)) {
        throw new ToolInputError(`outcome must be one of ${TEAM_REPORT_OUTCOMES.join(', ')}`)
      }
      const summary = asString(input.summary, 'summary')
      const evidence = parseReportEvidence(input.evidence)
      const blocker = asOptionalString(input.blocker, 'blocker')
      const question = asOptionalString(input.question, 'question')
      const expectedRevision = asOptionalNumber(input.expectedRevision, 'expectedRevision')
      const request: TeamReportInput = {
        taskId,
        outcome,
        summary,
        ...(evidence !== undefined ? { evidence } : {}),
        ...(blocker !== undefined ? { blocker } : {}),
        ...(question !== undefined ? { question } : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      }
      return invoke(async () => {
        const task = await port.reportTask(sessionId, request)
        return { task }
      })
    },
  }

  const teamWorktreeStatus: ToolDef<Record<string, unknown>> = {
    name: 'team_worktree_status',
    description:
      'Show derived delivery status for worktree-isolated teammates relative to your current workspace HEAD. Read-only — never mutates the repo. Returns the lead target (branch, HEAD, dirty) and, per isolated teammate: branch, ahead/behind, merged, available, worktreeExists, uncommitted changes (dirty), diff summary, changed files, a read-only merge-conflict preview and whether the member is busy. Pass member to narrow to one teammate. Use it before team_worktree_merge or team_worktree_discard. Only the lead can call this.',
    guidance: TEAM_WORKTREE_STATUS_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    readOnlyHint: true,
    isConcurrencySafe: () => true,
    schema: {
      type: 'object',
      properties: {
        member: { type: 'string', description: 'Optional teammate name: show only that member\'s worktree delivery.' },
      },
      additionalProperties: false,
    },
    async run(input) {
      const member = asOptionalString(input.member, 'member')
      return invoke(async () => {
        const status = await port.worktreeStatus(sessionId, member ? { member } : undefined)
        return { target: status.target, worktrees: status.worktrees }
      })
    },
  }

  const teamWorktreeMerge: ToolDef<Record<string, unknown>> = {
    name: 'team_worktree_merge',
    description:
      'Merge an isolated teammate\'s branch into your current workspace with git merge --no-ff. Only the lead can call this. Refused when the teammate is working, the lead workspace is dirty or on a detached HEAD, or the worktree belongs to a different repository. Uncommitted changes on the member branch are refused unless commitUncommitted:true, which commits them on the member branch first (optional message). On conflict the merge is aborted and the lead workspace is left unchanged; the conflict file list is returned in the error. Merging work already in the target is a no-op success (alreadyMerged:true). Does not change any task status.',
    guidance: TEAM_WORKTREE_MERGE_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    schema: {
      type: 'object',
      properties: {
        member: { type: 'string', description: 'Teammate name as shown by team_list_agents (never "lead").' },
        commitUncommitted: { type: 'boolean', description: 'Commit the member\'s uncommitted changes on its branch before merging (default false: uncommitted work is refused).' },
        message: { type: 'string', description: 'Optional commit message for the auto-commit (default "team: <name> worktree").' },
      },
      required: ['member'],
      additionalProperties: false,
    },
    async run(input) {
      const member = asString(input.member, 'member')
      const commitUncommitted = asOptionalBoolean(input.commitUncommitted, 'commitUncommitted')
      const message = asOptionalString(input.message, 'message')
      const request: TeamWorktreeMergeInput = {
        member,
        ...(commitUncommitted !== undefined ? { commitUncommitted } : {}),
        ...(message !== undefined ? { message } : {}),
      }
      return invoke(async () => port.mergeWorktree(sessionId, request))
    },
  }

  const teamWorktreeDiscard: ToolDef<Record<string, unknown>> = {
    name: 'team_worktree_discard',
    description:
      'Destructive, lead-only: remove an isolated teammate\'s worktree and branch and return the member to the shared workspace. A merged branch is cleanup, while an unmerged branch discards its commits and uncommitted files. Requires confirm:true. Refused while the teammate is working. Use team_worktree_merge first when the work should land.',
    guidance: TEAM_WORKTREE_DISCARD_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    schema: {
      type: 'object',
      properties: {
        member: { type: 'string', description: 'Teammate name as shown by team_list_agents (never "lead").' },
        confirm: { type: 'boolean', description: 'Must be true: confirms removing the worktree and deleting the branch (unmerged commits and dirty files are discarded).' },
      },
      required: ['member', 'confirm'],
      additionalProperties: false,
    },
    async run(input) {
      const member = asString(input.member, 'member')
      if (input.confirm !== true) {
        throw new ToolInputError('confirm must be true to discard a teammate worktree')
      }
      const request: TeamWorktreeDiscardInput = { member, confirm: true }
      return invoke(async () => port.discardWorktree(sessionId, request))
    },
  }

  const teamShutdownResponse: ToolDef<Record<string, unknown>> = {
    name: 'team_shutdown_response',
    description:
      'Respond to a lead\'s graceful shutdown request (the Team notice carries the requestId). Only the teammate the request targets can respond. Use "approve" when your current work and final reports are done: it ends your current turn and the member is put to sleep after the turn settles (transcript kept; the lead can wake you). Use "reject" to keep working — a reason is required. Returns the updated request.',
    guidance: TEAM_SHUTDOWN_RESPONSE_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    schema: {
      type: 'object',
      properties: {
        requestId: { type: 'string', description: 'Shutdown request id from the Team notice, e.g. "shutdown-1a2b3c4d".' },
        decision: {
          type: 'string',
          enum: [...TEAM_SHUTDOWN_DECISIONS],
          description: '"approve" ends your turn and puts you to sleep; "reject" keeps you working (reason required).',
        },
        reason: { type: 'string', description: 'Reason for rejecting (required for "reject"); optional note for "approve".' },
      },
      required: ['requestId', 'decision'],
      additionalProperties: false,
    },
    async run(input) {
      const requestId = asString(input.requestId, 'requestId')
      const decision = asString(input.decision, 'decision')
      if (!isTeamShutdownDecision(decision)) {
        throw new ToolInputError(`decision must be one of ${TEAM_SHUTDOWN_DECISIONS.join(', ')}`)
      }
      const reason = asOptionalString(input.reason, 'reason')
      const request: TeamShutdownResponseInput = {
        requestId,
        decision,
        ...(reason !== undefined ? { reason } : {}),
      }
      return invoke(async () => {
        const updated = await port.respondShutdown(sessionId, request)
        return { request: updated }
      })
    },
  }

  const teamDisband: ToolDef<Record<string, unknown>> = {
    name: 'team_disband',
    description:
      'Destructive, lead-only: disband the whole team. Deletes every teammate session (worktree directories are removed, branches are kept), clears the shared task board, message log and team store, and removes your team binding; your lead session and transcript are kept. Requires confirm:true. Prefer requesting graceful shutdowns (team_member_update action "shutdown_request") and reviewing reported work first. Goes through the normal permission gate (not auto-approved).',
    guidance: TEAM_DISBAND_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    schema: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: 'Must be true: confirms deleting every teammate and clearing the task board, messages and team store (the lead session is kept).' },
      },
      required: ['confirm'],
      additionalProperties: false,
    },
    async run(input) {
      if (input.confirm !== true) {
        throw new ToolInputError('confirm must be true to disband the team')
      }
      const request: TeamDisbandInput = { confirm: true }
      return invoke(async () => port.disbandTeam(sessionId, request))
    },
  }

  const teamWait: ToolDef<Record<string, unknown>> = {
    name: 'team_wait',
    description:
      'Wait for the next team event instead of polling. Only the lead can call this. Resolves when a matching event occurs or after timeoutMs (default 30000, max 60000; 0 checks immediately): task created/changed/reported/deleted, teammate message/notice, shutdown response, teammate turn settled, teammate waiting for approval, stale reminder, or team settings change. Pass the seq from the previous result as sinceSeq to immediately receive events that arrived while you were busy. Optional kinds and taskId narrow the matches; the result carries status ("event" | "timeout" | "aborted"), elapsedMs, the next seq, events and truncated. Waits are bounded: keep them short and summarize to the user when nothing changed — do not poll in a tight loop.',
    guidance: TEAM_WAIT_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    readOnlyHint: true,
    isConcurrencySafe: () => true,
    schema: {
      type: 'object',
      properties: {
        timeoutMs: {
          type: 'number',
          description: 'How long to wait in milliseconds: 0 checks immediately; default 30000, max 60000.',
        },
        sinceSeq: {
          type: 'number',
          description: 'Return events with seq greater than this immediately (pass the previous result\'s seq to catch events missed while busy).',
        },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: [...TEAM_WAIT_EVENT_KINDS] },
          description: 'Optional event kinds to wait for; omit to match every kind.',
        },
        taskId: { type: 'string', description: 'Optional task id: only task/stale events for this task match.' },
      },
      additionalProperties: false,
    },
    async run(input, ctx: ToolContext) {
      const timeoutMs = asOptionalNumber(input.timeoutMs, 'timeoutMs')
      const sinceSeq = asOptionalNumber(input.sinceSeq, 'sinceSeq')
      const taskId = asOptionalString(input.taskId, 'taskId')
      let kinds: TeamWaitEventKind[] | undefined
      if (input.kinds !== undefined) {
        if (!Array.isArray(input.kinds)
          || !input.kinds.every((kind): kind is TeamWaitEventKind => isTeamWaitEventKind(kind))) {
          throw new ToolInputError(`kinds must be an array of ${TEAM_WAIT_EVENT_KINDS.join(', ')}`)
        }
        kinds = [...input.kinds]
      }
      const request: TeamWaitInput = {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(sinceSeq !== undefined ? { sinceSeq } : {}),
        ...(kinds !== undefined ? { kinds } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
      }
      return invoke(async () => port.waitForTeam(sessionId, request, ctx.signal))
    },
  }

  const teamPermissionRequest: ToolDef<Record<string, unknown>> = {
    name: 'team_permission_request',
    description:
      'Ask the USER to approve a permission change for a teammate. Only the lead can call this: the lead cannot change permissions itself and requests are never auto-approved. Pass exactly one of `permissionMode` (canonical "default" | "auto" | "bypassPermissions"; may not be broader than your own mode; refused when the teammate\'s agent preset pins permissionMode) or `allowedPath` (an existing directory to add to the teammate\'s additional allowed directories). Optional `reason` explains the need. The user approves or rejects the request on the Team page and a Team notice reports the decision; the lead receives the created pending request.',
    guidance: TEAM_PERMISSION_REQUEST_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    schema: {
      type: 'object',
      properties: {
        member: { type: 'string', description: 'Teammate name as shown by team_list_agents; cannot be "lead".' },
        permissionMode: {
          type: 'string',
          enum: [...TEAM_MEMBER_PERMISSION_MODES],
          description: 'Ask the user to set this permission mode ("default" = Ask, "auto", "bypassPermissions"); may not be broader than your own mode.',
        },
        allowedPath: {
          type: 'string',
          description: 'Ask the user to add this existing directory to the teammate\'s additional allowed directories.',
        },
        reason: { type: 'string', description: 'Optional reason shown to the user with the request.' },
      },
      required: ['member'],
      additionalProperties: false,
    },
    async run(input) {
      const member = asString(input.member, 'member')
      const permissionMode = asOptionalString(input.permissionMode, 'permissionMode')
      if (permissionMode !== undefined && !isTeamMemberPermissionMode(permissionMode)) {
        throw new ToolInputError(`permissionMode must be one of ${TEAM_MEMBER_PERMISSION_MODES.join(', ')}`)
      }
      const allowedPath = asOptionalString(input.allowedPath, 'allowedPath')
      const reason = asOptionalString(input.reason, 'reason')
      if ((permissionMode === undefined) === (allowedPath === undefined)) {
        throw new ToolInputError('provide exactly one of permissionMode or allowedPath')
      }
      const request: TeamPermissionRequestInput = {
        member,
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(allowedPath !== undefined ? { allowedPath } : {}),
        ...(reason !== undefined ? { reason } : {}),
      }
      return invoke(async () => {
        const created = await port.requestPermission(sessionId, request)
        return { request: created }
      })
    },
  }

  return [
    teamSpawn,
    teamMemberUpdate,
    teamRemoveMember,
    teamListAgents,
    teamSendMessage,
    teamTaskCreate,
    teamTaskList,
    teamTaskGet,
    teamTaskUpdate,
    teamReport,
    teamWorktreeStatus,
    teamWorktreeMerge,
    teamWorktreeDiscard,
    teamShutdownResponse,
    teamDisband,
    teamWait,
    teamPermissionRequest,
  ]
}

/** Role-aware Team policy rendered into the MAIN turn's system prompt while
 *  Team mode is enabled. Nested Agent/Task runs never receive it. */
export function renderTeamPolicy(ctx: TeamToolContext): string {
  const identity = ctx.role === 'lead'
    ? `You are the team lead ("${TEAM_LEAD_NAME}") for this Agent Team.`
    : `You are teammate "${ctx.name}" on the Agent Team led by "${TEAM_LEAD_NAME}".`
  const worktree = ctx.worktree
  const ownWorktree = worktree
    ? `Your session works in its own git worktree at "${worktree.path}"${worktree.branch ? ` on branch "${worktree.branch}"` : ' (detached HEAD)'}.`
    : ''
  const enforced = ctx.writeScopesMode === 'enforced'
  const scopeRule = enforced
    ? ctx.role === 'lead'
      ? '`writeScopes` enforcement is ON for teammates: their Write/Edit/NotebookEdit calls are checked against the `in_progress` tasks they own (non-empty `writeScopes` globs resolved relative to the teammate\'s base working directory). You (the lead) are not restricted, and Bash, PowerShell, MCP and other tools are NOT constrained. There are no file locks.'
      : '`writeScopes` enforcement is ON: your Write/Edit/NotebookEdit calls are checked against the `in_progress` tasks you own — claim a task with non-empty `writeScopes` before editing. Globs resolve relative to your base working directory (`*` one path segment, `**` any segments, `?` one character; Windows matching is case-insensitive). Your in-progress tasks without non-empty `writeScopes` authorize nothing. Bash, PowerShell, MCP and other tools are NOT constrained, and there are no file locks.'
    : 'There are no file locks: `writeScopes` are advisory coordination hints, not enforcement.'
  const workspaceParts = ctx.role === 'lead'
    ? [
        worktree ? ownWorktree : '',
        'Teammates spawned with `isolation: "shared"` (the default) work in the same directory and filesystem as you; `isolation: "worktree"` gives a teammate its own git worktree and branch cut from your current workspace HEAD.',
        scopeRule,
        'Coordinate through the shared task board and explicit messages.',
      ]
    : [
        worktree
          ? `${ownWorktree} Other teammates may work in separate worktrees or share the lead's directory.`
          : 'You share the lead\'s working directory and filesystem with other shared members (some teammates may work in their own git worktrees).',
        scopeRule,
        'Coordinate through the shared task board and explicit messages.',
      ]
  const workspaceLine = workspaceParts.filter((line) => line !== '').join(' ')
  const roleRules = ctx.role === 'lead'
    ? [
        '- You alone can call `team_spawn` to create teammates. Each teammate is a durable independent session with its own transcript, context and history — it is not a one-shot nested subagent.',
        '- Spawn a teammate when work can proceed independently or should continue across later messages. Use `Agent`/`Task` for a one-shot nested subtask that only returns a final report.',
        '- Give every spawned teammate a complete, self-contained initial task; teammates cannot see your conversation. Follow up with `team_send_message`.',
        '- Per-member composition: `team_spawn` optionally overrides `model` (a model from this profile\'s list), `effort` (a level the effective model offers; `null` clears your inherited level — changing the model also drops it), `agent` (an enabled personal agent preset; `null` clears your inherited persona), `permissionMode` (`default` = Ask, `auto`, `bypassPermissions`; never broader than your own) and `context` (`"fresh"` default starts empty; `"fork"` inherits your completed conversation history — needs at least one completed turn and costs more tokens). Unspecified fields inherit your session. An agent preset\'s own model/effort/permissionMode pins win and conflict with an explicit override of the same field — use a preset without the pin instead. Use personal agent presets for custom prompts, tools, skills, MCP, hooks or maxTurns; there are no raw per-spawn tool overrides.',
        '- You alone can manage teammates with `team_member_update`: `stop` interrupts a teammate\'s current turn or queued input (queued team messages stay pending for a later idle boundary instead of starting a new turn; no turn in flight — idle, dormant, or only background work — is a no-op), `sleep` unloads an idle teammate to release its resources (refused while working — wait for its work to finish, or stop an in-flight turn first), `wake` restores a dormant/slept teammate without starting a turn, `rename` changes the member name (pass `name`; task owners follow it), and `shutdown_request` asks a teammate to wrap up gracefully (optional `reason`; the member answers with `team_shutdown_response`, and an approved member finishes its current turn and then sleeps). An idle/dormant stop or sleep and a live wake are no-ops.',
        '- `team_remove_member` permanently deletes a teammate and its session and releases its open tasks to the unowned pending pool. It is destructive and requires user permission unless permissions are bypassed, so use it only when the user agrees or the teammate is done.',
        '- Verify teammate work: when an owner reports `done` the task enters `pending_review`. Review it (the report and evidence stay on the task — read it with `team_task_get`) and call `team_task_update` with `action: "accept"` (optional `feedback`) or `action: "request_changes"` (`feedback` required — it is sent to the owner and the task returns to `in_progress`). You alone can accept or request changes.',
        '- Worktree-isolated teammates deliver through git: `team_worktree_status` shows the derived delivery state (ahead/behind, merged, dirty, diff, conflict preview; read-only), then review or `team_worktree_merge` with `--no-ff` into your current workspace (busy members, dirty or detached targets, and uncommitted member changes without `commitUncommitted:true` are refused; conflicts abort and leave your workspace unchanged), then `team_worktree_discard` (`confirm:true`) to remove the worktree and branch and return the member to the shared workspace. Worktree failures and conflicts are returned as errors with a stable TEAM_WORKTREE_* code.',
        '- `team_disband` (`confirm:true`) is the destructive team teardown: it deletes every teammate session (worktree directories removed, branches kept), clears the task board, message log and team store, and keeps your lead session and transcript. It goes through the normal permission gate (not auto-approved). Prefer graceful `shutdown_request`s and reviewing reported work before disbanding.',
        '- `team_wait` waits for the next team event (task, message, shutdown, member, approval, stale, settings) instead of polling `team_task_list`/`team_list_agents`: pass the previous `seq` as `sinceSeq`, narrow with `kinds`/`taskId`, keep waits short (default 30s, max 60s), and summarize to the user when a wait times out with nothing changed. Do not poll in a tight loop.',
        '- You cannot change a teammate\'s permission mode or allowed paths yourself — use `team_permission_request` to ask the USER (exactly one of `permissionMode` or `allowedPath`). A requested mode must not be broader than your own; a teammate whose agent preset pins permissionMode cannot be changed until the agent is changed; allowed paths must be existing directories. The user approves or rejects on the Team page and you receive a Team notice with the decision; the user may also change a mode directly, which supersedes a pending request. Do not repeat pending requests.',
        ...(ctx.autoClaim ? ['- Auto-claim is ON: when a teammate finishes a turn it automatically claims the next ready unowned pending task, and a newly-ready task is auto-claimed for an idle teammate (they receive a team message). Keep the board\'s unowned pending tasks ready and ordered.'] : []),
        ...(ctx.staleReminders ? ['- Stale reminders are ON: you receive a `Team notice: task board: ...` notice when tasks stop progressing or wait for review; review, reassign, request changes, or remind the owner.'] : []),
      ]
    : [
        `- You were spawned by the lead as a durable teammate session named "${ctx.name}". You cannot spawn more teammates and you cannot manage members (stop, sleep, wake, rename, remove) — only the lead can; report blockers or ask for a split via \`team_send_message\` to "lead".`,
        '- Work on tasks from the shared team task board: claim a task before editing, keep its status current, and complete it when done.',
        '- Report progress with `team_report` (outcome `done` / `blocked` / `question`, a summary, and optional evidence files/tests/commit/branch, blocker or question). `done` moves your task to `pending_review`; `blocked`/`question` keep it `in_progress`. Only the lead can accept it or request changes — fix and report again when changes are requested.',
        '- Graceful shutdown: when the lead requests shutdown (a Team notice with a requestId), finish your current work and submit any final reports, then call `team_shutdown_response` with that requestId — `approve` ends your current turn and puts you to sleep; `reject` keeps you working and requires a `reason`.',
        '- If you need a broader permission mode or access to another directory, explain the need to the lead in a message (members cannot request permissions themselves).',
        ...(ctx.autoClaim ? ['- Auto-claim is ON: while you are idle the board may auto-claim the next ready unowned pending task for you and send you a Team message — start working and report with `team_report`.'] : []),
      ]
  return [
    '# Agent Team',
    identity,
    '',
    workspaceLine,
    '',
    ...roleRules,
    '- Shared task board: use `team_task_create`, `team_task_list`, `team_task_get`, `team_task_update`, and `team_report`. Claim before working; respect `blockedBy` dependencies (only `completed` satisfies them); pass `expectedRevision` on updates to avoid overwriting concurrent changes; only the lead can change a task\'s owner (edit with owner); tasks marked `deleted` are tombstones. Tasks may carry `acceptanceCriteria`; a task in `pending_review` cannot be claimed, released, have its owner changed, or completed. `writeScopes` are relative glob patterns (`*` one segment, `**` any segments, `?` one character); invalid/absolute/`..` patterns are rejected.',
    '- Task hooks: `TaskCreated` runs when a task is created and `TaskCompleted` before `complete`/`accept` lands; a blocking hook refuses the change with its reason as the tool error and leaves the task unchanged.',
    `- \`team_list_agents\` shows each teammate's live status (idle, working, dormant, terminated, pending permissions), any worktree branch and effective configuration (model, effort, permissionMode, agent). \`team_send_message\` delivers a user message to "lead" or a teammate: busy targets queue it unless \`steer\` is requested, idle targets start a turn, and the lead receives a completion notice when a teammate's turn settles — do not poll.`,
    '- Assigning a task to a teammate (`team_task_create` with a teammate owner, or `team_task_update` edit with owner) sends them a team message and wakes them by default; pass `notify:false` to skip that. Other task changes (edits without owner, status, dependencies) do not wake anyone — send an explicit `team_send_message` when a teammate needs to act.',
    '- Approvals: a teammate\'s tool-permission, question and plan-review requests are answered by the user from the Team page. You cannot approve or deny them. When a teammate starts waiting for approval, the lead receives a Team notice — do not poll, approve, or retry on its behalf.',
    '- Nested `Agent`/`Task` runs have no Team tools and no Team policy. Do not try to delegate `team_*` operations to a nested subagent.',
  ].join('\n')
}