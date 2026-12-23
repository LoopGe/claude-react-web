// Agent Team tools + dynamic Team policy (neutral core side).
//
// The nine team_* tools are session-local control tools: they never touch
// files or the network and delegate every action through the host's
// TeamToolPort. NativeSession mounts them on the MAIN thread only while the
// live Team mode is enabled (the lead-only tools — team_spawn,
// team_member_update, team_remove_member — are hidden from members) and
// strips them from nested Agent/Task runs. The matching policy is rendered
// per turn so a Team mode toggle lands on the next turn without a respawn.

import {
  formatTaskAssignmentText,
  isTeamMemberPermissionMode,
  isTeamMemberUpdateAction,
  TEAM_LEAD_NAME,
  TEAM_MEMBER_PERMISSION_MODES,
  TEAM_MEMBER_UPDATE_ACTIONS,
  TEAM_TASK_STATUSES,
  TEAM_TASK_UPDATE_ACTIONS,
  type TeamErrorCode,
  type TeamMemberSpawnInput,
  type TeamMessage,
  type TeamTask,
  type TeamTaskCreateInput,
  type TeamTaskStatus,
  type TeamTaskUpdateAction,
  type TeamTaskUpdateInput,
} from '../../../../shared/team.js'
import { TeamToolError, type TeamToolContext, type TeamToolPort } from '../../team-port.js'
import { ToolInputError, type ToolDef, type ToolOutcome } from './types.js'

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
])

/** Team tools mounted for the lead only; NativeSession filters these out for
 *  teammate sessions (members cannot spawn or manage members). */
export const TEAM_LEAD_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'team_spawn',
  'team_member_update',
  'team_remove_member',
])

export const TEAM_SPAWN_GUIDANCE = 'Spawn a named standalone teammate session that works asynchronously and can be messaged later; optionally compose per-member model, effort, agent preset and permission mode.'
export const TEAM_MEMBER_UPDATE_GUIDANCE = 'Lead-only: stop a teammate\'s current turn, sleep an idle teammate, or wake a dormant/slept teammate without starting a turn.'
export const TEAM_REMOVE_MEMBER_GUIDANCE = 'Lead-only, destructive: permanently remove a teammate and delete its session; its open team tasks return to the unowned pending pool. Use only when the user agrees or the teammate is done.'
export const TEAM_LIST_AGENTS_GUIDANCE = 'List the team lead and teammates with their roles, session ids and live status.'
export const TEAM_SEND_MESSAGE_GUIDANCE = 'Send a team message to the lead or a teammate; a busy target queues it unless steer is requested.'
export const TEAM_TASK_CREATE_GUIDANCE = 'Create a shared team task with an owner, dependencies and write scopes. Assigning a teammate notifies and wakes them by default (pass notify:false to skip).'
export const TEAM_TASK_LIST_GUIDANCE = 'List active shared team tasks, optionally filtered by status or owner.'
export const TEAM_TASK_GET_GUIDANCE = 'Read one shared team task by id.'
export const TEAM_TASK_UPDATE_GUIDANCE = 'Update a shared team task (claim, release, edit, set dependencies, complete, cancel, reopen, reassign, delete). Reassigning to a teammate notifies and wakes them by default (pass notify:false to skip).'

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

function asStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new ToolInputError(`${field} must be an array of strings`)
  }
  return value as string[]
}

function teamErrorOutcome(code: TeamErrorCode, message: string): ToolOutcome {
  return { text: JSON.stringify({ error: { code, message } }), isError: true }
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
    return { text: JSON.stringify(value) }
  } catch (err) {
    if (err instanceof TeamToolError) return teamErrorOutcome(err.code, err.message)
    throw err
  }
}

const TEAM_PROMPT_ORDER = 190

export function createTeamTools(port: TeamToolPort, sessionId: string): ToolDef[] {
  const teamSpawn: ToolDef<Record<string, unknown>> = {
    name: 'team_spawn',
    description:
      'Spawn a durable teammate as an independent session with its own transcript and context. By default the teammate shares this working directory and inherits your session configuration; pass isolation "worktree" to give it its own git worktree and branch cut from your current workspace HEAD. Optional per-member overrides: model (an exact id from this profile\'s model list), effort (a level the effective model offers; null clears your inherited level — changing the model also drops it), agent (an enabled personal agent preset; null clears your inherited persona) and permissionMode ("default" = Ask, "auto", "bypassPermissions"; never broader than your own). An agent preset\'s own model/effort/permissionMode pins win at runtime and conflict with an explicit override of the same field — use a preset without the pin instead. The teammate runs asynchronously and can be messaged later with team_send_message. Only the lead can spawn teammates. Use Agent/Task instead for a one-shot nested subtask whose only output is a final report.',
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
      const request: TeamMemberSpawnInput = {
        name,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(isolation !== undefined ? { isolation } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(permissionMode !== undefined ? { permissionMode } : {}),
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
      'Manage a teammate\'s lifecycle. Only the lead can call this. action "stop" interrupts the teammate\'s current assistant turn or queued input; a teammate with no turn in flight (idle, dormant, or only running background work such as a background subagent or embedded terminal) is a no-op. Queued team messages stay pending for a later idle boundary instead of starting a new turn, and no completion notice is sent for the aborted turn. action "sleep" unloads an idle teammate to dormant to release its resources; a teammate in the working phase (including background work) is refused — wait for its work to finish, or stop an in-flight turn first. action "wake" resumes a dormant or slept teammate without starting a turn (an already-live teammate is a no-op). Returns the member\'s state after the action.',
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
          description: 'Lifecycle action to apply: "stop" (interrupt current turn), "sleep" (idle only) or "wake" (resume dormant/slept).',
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
      return invoke(async () => {
        const updated = await port.updateMember(sessionId, { member, action })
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
      'List the team lead and every teammate with their session id, role, current status (idle, working, dormant or terminated, plus pending permission count), any worktree branch and their effective configuration (model, effort, permissionMode, agent). Use it to see who is available, still working, or how a teammate was composed.',
    guidance: TEAM_LIST_AGENTS_GUIDANCE,
    promptOrder: TEAM_PROMPT_ORDER,
    readOnlyHint: true,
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
      'Create a task on the shared team task board. The task gets a task-N id, starts pending, and carries an owner, dependencies (blockedBy), writeScopes and a CAS revision. When owner is a teammate, a team message is sent to them by default so they wake and act (pass notify:false to skip); other task changes do not wake anyone.',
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
      },
      required: ['subject'],
      additionalProperties: false,
    },
    async run(input) {
      const subject = asString(input.subject, 'subject')
      const description = asOptionalString(input.description, 'description')
      const owner = asOptionalString(input.owner, 'owner')
      const notify = asOptionalBoolean(input.notify, 'notify')
      const blockedBy = asStringArray(input.blockedBy, 'blockedBy')
      const writeScopes = asStringArray(input.writeScopes, 'writeScopes')
      const request: TeamTaskCreateInput = {
        subject,
        ...(description !== undefined ? { description } : {}),
        ...(owner !== undefined ? { owner } : {}),
        ...(blockedBy !== undefined ? { blockedBy } : {}),
        ...(writeScopes !== undefined ? { writeScopes } : {}),
      }
      return invoke(async () => {
        const task = await port.createTask(sessionId, request)
        if (notify === false || task.owner === undefined || task.owner === TEAM_LEAD_NAME) return { task }
        return notifyAssignee(sessionId, port, task, task.owner)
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
      'Update a task on the shared team task board. Actions: claim (take ownership, status -> in_progress; refused while dependencies are incomplete), release (clear owner, status -> pending), edit (subject/description/writeScopes; owner or lead), set_dependencies (replace blockedBy; acyclic; owner or lead), complete (blocked until dependencies complete; owner or lead), cancel (status -> cancelled; owner or lead), reopen (completed/cancelled -> pending; owner or lead), reassign (set owner, or owner:null to clear; lead only; assigning a teammate sends them a team message and wakes them by default unless notify:false), delete (tombstone; refused while other tasks depend on it; owner or lead). Pass expectedRevision to enable compare-and-set; a stale revision returns TEAM_TASK_STALE_REVISION.',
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
        blockedBy: {
          type: 'array',
          items: { type: 'string' },
          description: 'set_dependencies: replacement dependency task ids.',
        },
        owner: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'reassign: new owner name, or null to clear.',
        },
        notify: {
          type: 'boolean',
          description: 'reassign only: when the new owner is a teammate, send them a team message that wakes them (default true).',
        },
      },
      required: ['taskId', 'action'],
      additionalProperties: false,
    },
    async run(input) {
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
      const blockedBy = asStringArray(input.blockedBy, 'blockedBy')
      let owner: string | null | undefined
      if (input.owner === null) owner = null
      else if (input.owner !== undefined) owner = asString(input.owner, 'owner')
      const notify = asOptionalBoolean(input.notify, 'notify')
      const request: TeamTaskUpdateInput = {
        taskId,
        action,
        ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
        ...(subject !== undefined ? { subject } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(writeScopes !== undefined ? { writeScopes } : {}),
        ...(blockedBy !== undefined ? { blockedBy } : {}),
        ...(owner !== undefined ? { owner } : {}),
      }
      return invoke(async () => {
        const task = await port.updateTask(sessionId, request)
        if (action !== 'reassign' || notify === false || task.owner === undefined || task.owner === TEAM_LEAD_NAME) return { task }
        return notifyAssignee(sessionId, port, task, task.owner)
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
        '- Per-member composition: `team_spawn` optionally overrides `model` (a model from this profile\'s list), `effort` (a level the effective model offers; `null` clears your inherited level — changing the model also drops it), `agent` (an enabled personal agent preset; `null` clears your inherited persona) and `permissionMode` (`default` = Ask, `auto`, `bypassPermissions`; never broader than your own). Unspecified fields inherit your session. An agent preset\'s own model/effort/permissionMode pins win and conflict with an explicit override of the same field — use a preset without the pin instead. Use personal agent presets for custom prompts, tools, skills, MCP, hooks or maxTurns; there are no raw per-spawn tool overrides.',
        '- You alone can manage teammates with `team_member_update`: `stop` interrupts a teammate\'s current turn or queued input (queued team messages stay pending for a later idle boundary instead of starting a new turn; no turn in flight — idle, dormant, or only background work — is a no-op), `sleep` unloads an idle teammate to release its resources (refused while working — wait for its work to finish, or stop an in-flight turn first), and `wake` restores a dormant/slept teammate without starting a turn. An idle/dormant stop or sleep and a live wake are no-ops.',
        '- `team_remove_member` permanently deletes a teammate and its session and releases its open tasks to the unowned pending pool. It is destructive and requires user permission unless permissions are bypassed, so use it only when the user agrees or the teammate is done.',
      ]
    : [
        `- You were spawned by the lead as a durable teammate session named "${ctx.name}". You cannot spawn more teammates and you cannot manage members (stop, sleep, wake, remove) — only the lead can; report blockers or ask for a split via \`team_send_message\` to "lead".`,
        '- Work on tasks from the shared team task board: claim a task before editing, keep its status current, and complete it when done.',
      ]
  return [
    '# Agent Team',
    identity,
    '',
    workspaceLine,
    '',
    ...roleRules,
    '- Shared task board: use `team_task_create`, `team_task_list`, `team_task_get`, and `team_task_update`. Claim before working; respect `blockedBy` dependencies; pass `expectedRevision` on updates to avoid overwriting concurrent changes; only the lead can reassign owners; tasks marked `deleted` are tombstones. `writeScopes` are relative glob patterns (`*` one segment, `**` any segments, `?` one character); invalid/absolute/`..` patterns are rejected.',
    `- \`team_list_agents\` shows each teammate's live status (idle, working, dormant, terminated, pending permissions), any worktree branch and effective configuration (model, effort, permissionMode, agent). \`team_send_message\` delivers a user message to "lead" or a teammate: busy targets queue it unless \`steer\` is requested, idle targets start a turn, and the lead receives a completion notice when a teammate's turn settles — do not poll.`,
    '- Assigning a task to a teammate (`team_task_create` with a teammate owner, or `team_task_update` action `reassign`) sends them a team message and wakes them by default; pass `notify:false` to skip that. Other task changes (edits, status, dependencies) do not wake anyone — send an explicit `team_send_message` when a teammate needs to act.',
    '- Approvals: a teammate\'s tool-permission, question and plan-review requests are answered by the user from the Team page. You cannot approve or deny them. When a teammate starts waiting for approval, the lead receives a Team notice — do not poll, approve, or retry on its behalf.',
    '- Nested `Agent`/`Task` runs have no Team tools and no Team policy. Do not try to delegate `team_*` operations to a nested subagent.',
  ].join('\n')
}