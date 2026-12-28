// Agent Team REST routes for a session (snapshot, mode, board settings/tasks, members, messages,
// worktrees, permission requests). Extracted from routes/sessions.ts.

import type { Hono } from 'hono'
import { safeJson } from './index.js'
import type { SessionManager } from '../session-manager.js'
import type { ReasoningEffortId } from '../../shared/model-capability.js'
import {
  TEAM_PERMISSION_REASON_MAX,
  TEAM_SHUTDOWN_REASON_MAX,
  TEAM_TASK_UPDATE_ACTIONS,
  isTeamMemberPermissionMode,
  type TeamMemberConfigPatch,
  type TeamTaskCreateInput,
  type TeamTaskUpdateAction,
  type TeamTaskUpdateInput,
} from '../../shared/team.js'

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function parseTeamTaskCreateBody(body: Record<string, unknown>): TeamTaskCreateInput | string {
  if (typeof body.subject !== 'string') return 'subject must be a string'
  if (body.description !== undefined && typeof body.description !== 'string') return 'description must be a string'
  if (body.owner !== undefined && typeof body.owner !== 'string') return 'owner must be a string'
  if (body.blockedBy !== undefined && !isStringArray(body.blockedBy)) return 'blockedBy must be an array of strings'
  if (body.writeScopes !== undefined && !isStringArray(body.writeScopes)) return 'writeScopes must be an array of strings'
  if (body.acceptanceCriteria !== undefined && !isStringArray(body.acceptanceCriteria)) {
    return 'acceptanceCriteria must be an array of strings'
  }
  return {
    subject: body.subject,
    ...(body.description !== undefined ? { description: body.description as string } : {}),
    ...(body.owner !== undefined ? { owner: body.owner as string } : {}),
    ...(body.blockedBy !== undefined ? { blockedBy: body.blockedBy as string[] } : {}),
    ...(body.writeScopes !== undefined ? { writeScopes: body.writeScopes as string[] } : {}),
    ...(body.acceptanceCriteria !== undefined ? { acceptanceCriteria: body.acceptanceCriteria as string[] } : {}),
  }
}

function parseTeamTaskUpdateBody(taskId: string, body: Record<string, unknown>): TeamTaskUpdateInput | string {
  if (typeof body.action !== 'string') return 'action must be a string'
  if (!(TEAM_TASK_UPDATE_ACTIONS as readonly string[]).includes(body.action)) {
    return `action must be one of ${TEAM_TASK_UPDATE_ACTIONS.join(', ')}`
  }
  if (body.expectedRevision !== undefined
    && (typeof body.expectedRevision !== 'number' || !Number.isFinite(body.expectedRevision))) {
    return 'expectedRevision must be a number'
  }
  if (body.subject !== undefined && typeof body.subject !== 'string') return 'subject must be a string'
  if (body.description !== undefined && typeof body.description !== 'string') return 'description must be a string'
  if (body.writeScopes !== undefined && !isStringArray(body.writeScopes)) return 'writeScopes must be an array of strings'
  if (body.acceptanceCriteria !== undefined && !isStringArray(body.acceptanceCriteria)) {
    return 'acceptanceCriteria must be an array of strings'
  }
  if (body.feedback !== undefined && typeof body.feedback !== 'string') return 'feedback must be a string'
  if (body.blockedBy !== undefined && !isStringArray(body.blockedBy)) return 'blockedBy must be an array of strings'
  if (body.owner !== undefined && body.owner !== null && typeof body.owner !== 'string') {
    return 'owner must be a string or null'
  }
  return {
    taskId,
    action: body.action as TeamTaskUpdateAction,
    ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision as number } : {}),
    ...(body.subject !== undefined ? { subject: body.subject as string } : {}),
    ...(body.description !== undefined ? { description: body.description as string } : {}),
    ...(body.writeScopes !== undefined ? { writeScopes: body.writeScopes as string[] } : {}),
    ...(body.acceptanceCriteria !== undefined ? { acceptanceCriteria: body.acceptanceCriteria as string[] } : {}),
    ...(body.feedback !== undefined ? { feedback: body.feedback as string } : {}),
    ...(body.blockedBy !== undefined ? { blockedBy: body.blockedBy as string[] } : {}),
    ...(body.owner !== undefined ? { owner: body.owner as string | null } : {}),
  }
}

export function registerSessionTeamRoutes(app: Hono, sm: SessionManager): void {
// Agent Team snapshot (task board + bounded message log + enabled flag).
// Any team member id resolves to its lead; a plain session answers an
// empty disabled snapshot so the Team page can offer the toggle.
app.get('/sessions/:id/team', async (c) => {
  return c.json(await sm.getTeamSnapshot(c.req.param('id')))
})

// Enable/disable Team mode on a lead or ordinary session. Disabling keeps
// members/tasks/messages; it only flips the switch.
app.post('/sessions/:id/team-mode', async (c) => {
  const id = c.req.param('id')
  const body = await safeJson<{ enabled?: unknown }>(c.req)
  if (typeof body.enabled !== 'boolean') {
    return c.json({ error: 'enabled must be a boolean' }, 400)
  }
  const session = await sm.setTeamMode(id, body.enabled)
  return c.json({ session, team: await sm.getTeamSnapshot(id) })
})

// Team settings: partial patch over writeScopesMode / autoClaim /
// staleReminders (the legacy writeScopes-only body still works). Validation
// (known keys, at least one field, value types) is owned by
// TeamService.updateSettings (TeamError -> 400 TEAM_SETTINGS_INVALID) and it
// enforces lead-only access.
app.patch('/sessions/:id/team/settings', async (c) => {
  const id = c.req.param('id')
  const body = await safeJson<unknown>(c.req)
  const team = await sm.setTeamSettingsAsUser(id, body)
  return c.json({ team })
})

// Agent Team user writes. The user acts as the team lead, so `:id` may be
// the lead or any member (resolved to the root). TeamService owns limits,
// CAS revisions, dependencies and ownership rules; malformed bodies are 400.
app.post('/sessions/:id/team/tasks', async (c) => {
  const id = c.req.param('id')
  const body = await safeJson<Record<string, unknown>>(c.req)
  const input = parseTeamTaskCreateBody(body)
  if (typeof input === 'string') return c.json({ error: input, code: 'TEAM_TASK_INVALID' }, 400)
  const task = await sm.createTeamTaskAsUser(id, input)
  return c.json({ task, team: await sm.getTeamSnapshot(id) })
})

app.patch('/sessions/:id/team/tasks/:taskId', async (c) => {
  const id = c.req.param('id')
  const taskId = c.req.param('taskId')
  const body = await safeJson<Record<string, unknown>>(c.req)
  const input = parseTeamTaskUpdateBody(taskId, body)
  if (typeof input === 'string') return c.json({ error: input, code: 'TEAM_TASK_INVALID' }, 400)
  const task = await sm.updateTeamTaskAsUser(id, input)
  return c.json({ task, team: await sm.getTeamSnapshot(id) })
})

// Rename a teammate as the lead. `:id` may be the lead or any member
// (resolved to the root); the member id names the teammate to rename.
app.patch('/sessions/:id/team/members/:memberId', async (c) => {
  const id = c.req.param('id')
  const memberId = c.req.param('memberId')
  const body = await safeJson<{ name?: unknown }>(c.req)
  if (typeof body.name !== 'string' || body.name.trim() === '') {
    return c.json({ error: 'name must be a non-empty string', code: 'TEAM_NAME_INVALID' }, 400)
  }
  const res = await sm.renameTeamMemberAsUser(id, memberId, body.name)
  return c.json(res)
})

app.post('/sessions/:id/team/messages', async (c) => {
  const id = c.req.param('id')
  const body = await safeJson<Record<string, unknown>>(c.req)
  if (typeof body.to !== 'string' || body.to.trim() === '') {
    return c.json({ error: 'to must be a non-empty string', code: 'TEAM_MESSAGE_INVALID' }, 400)
  }
  if (typeof body.text !== 'string') {
    return c.json({ error: 'text must be a string', code: 'TEAM_MESSAGE_INVALID' }, 400)
  }
  if (body.steer !== undefined && typeof body.steer !== 'boolean') {
    return c.json({ error: 'steer must be a boolean', code: 'TEAM_MESSAGE_INVALID' }, 400)
  }
  const message = await sm.sendTeamMessageAsUser(id, {
    to: body.to,
    text: body.text,
    ...(body.steer === true ? { steer: true } : {}),
  })
  return c.json({ message, team: await sm.getTeamSnapshot(id) })
})

// Worktree delivery loop for worktree-isolated teammates: derived status
// (ahead/behind, dirty, diff summary, merged, conflict preview), lead-side
// merge into the lead's current workspace, and discard/cleanup of the
// worktree + branch. Read-only status answers the empty shape for a plain
// session or a disabled team; `:id` resolves to the team root via
// teamRootOfSession inside SessionManager.
app.get('/sessions/:id/team/worktrees', async (c) => {
  return c.json(await sm.teamWorktreeStatusAsUser(c.req.param('id')))
})

app.post('/sessions/:id/team/worktrees/:memberId/merge', async (c) => {
  const id = c.req.param('id')
  const memberId = c.req.param('memberId')
  const body = await safeJson<{ commitUncommitted?: unknown; message?: unknown }>(c.req)
  if (body.commitUncommitted !== undefined && typeof body.commitUncommitted !== 'boolean') {
    return c.json({ error: 'commitUncommitted must be a boolean', code: 'TEAM_WORKTREE_INVALID' }, 400)
  }
  if (body.message !== undefined && typeof body.message !== 'string') {
    return c.json({ error: 'message must be a string', code: 'TEAM_WORKTREE_INVALID' }, 400)
  }
  return c.json(await sm.mergeTeamWorktreeAsUser(id, memberId, {
    ...(body.commitUncommitted !== undefined ? { commitUncommitted: body.commitUncommitted } : {}),
    ...(body.message !== undefined ? { message: body.message } : {}),
  }))
})

app.post('/sessions/:id/team/worktrees/:memberId/discard', async (c) => {
  const id = c.req.param('id')
  const memberId = c.req.param('memberId')
  const body = await safeJson<{ confirm?: unknown }>(c.req)
  if (body.confirm !== true) {
    return c.json(
      { error: 'confirm must be true to discard a teammate worktree', code: 'TEAM_WORKTREE_CONFIRM_REQUIRED' },
      400,
    )
  }
  return c.json(await sm.discardTeamWorktreeAsUser(id, memberId, { confirm: true }))
})

// Lead-side team lifecycle: request a graceful shutdown of one teammate, or
// disband the whole team (removes every member + the team store, keeps the
// lead session). `:id` resolves to the team root; `:memberId` must be a
// current member of that team. TeamService owns the state machine, confirm
// semantics and reason bounds; malformed bodies are 400.
app.post('/sessions/:id/team/members/:memberId/shutdown-request', async (c) => {
  const id = c.req.param('id')
  const memberId = c.req.param('memberId')
  const body = await safeJson<{ reason?: unknown }>(c.req)
  if (body.reason !== undefined) {
    if (typeof body.reason !== 'string' || body.reason.trim().length > TEAM_SHUTDOWN_REASON_MAX) {
      return c.json(
        {
          error: `reason must be a string of at most ${TEAM_SHUTDOWN_REASON_MAX} characters`,
          code: 'TEAM_SHUTDOWN_INVALID',
        },
        400,
      )
    }
  }
  return c.json(await sm.requestTeamShutdownAsUser(id, memberId, {
    ...(body.reason !== undefined ? { reason: body.reason as string } : {}),
  }))
})

app.post('/sessions/:id/team/disband', async (c) => {
  const id = c.req.param('id')
  const body = await safeJson<{ confirm?: unknown }>(c.req)
  if (body.confirm !== true) {
    return c.json(
      { error: 'confirm must be true to disband the team', code: 'TEAM_DISBAND_CONFIRM_REQUIRED' },
      400,
    )
  }
  return c.json(await sm.disbandTeamAsUser(id))
})

// Phase C-2 permission collaboration: the user is the only decider. Direct
// mode switch for one teammate (not capped by the lead's mode), plus
// approve/reject for a lead proposal. No model tool can approve or reject.
app.post('/sessions/:id/team/members/:memberId/permission-mode', async (c) => {
  const id = c.req.param('id')
  const memberId = c.req.param('memberId')
  const body = await safeJson<{ mode?: unknown }>(c.req)
  if (!isTeamMemberPermissionMode(body.mode)) {
    return c.json(
      { error: 'mode must be "default", "auto" or "bypassPermissions"', code: 'TEAM_PERMISSION_INVALID' },
      400,
    )
  }
  return c.json(await sm.setTeamMemberPermissionModeAsUser(id, memberId, body.mode))
})

// Phase C-4 member configuration edit (Team page config panel): partial
// model/effort/agent patch. Shape errors are 400 TEAM_MEMBER_CONFIG_INVALID;
// the service/host resolver validates model list, effort support and agent
// pins using the same rules as spawn.
app.patch('/sessions/:id/team/members/:memberId/config', async (c) => {
  const id = c.req.param('id')
  const memberId = c.req.param('memberId')
  const body = await safeJson<Record<string, unknown>>(c.req)
  const invalidConfig = (error: string) =>
    c.json({ error, code: 'TEAM_MEMBER_CONFIG_INVALID' }, 400)
  const allowed = new Set(['model', 'effort', 'agent'])
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) return invalidConfig(`unknown member config field: ${key}`)
  }
  const patch: TeamMemberConfigPatch = {}
  if (body.model !== undefined) {
    if (body.model === null) patch.model = null
    else if (typeof body.model === 'string' && body.model.trim() !== '') patch.model = body.model.trim()
    else return invalidConfig('model must be a non-empty string or null')
  }
  if (body.effort !== undefined) {
    if (body.effort === null) patch.effort = null
    else if (typeof body.effort === 'string') patch.effort = body.effort as ReasoningEffortId
    else return invalidConfig('effort must be a string or null')
  }
  if (body.agent !== undefined) {
    if (body.agent === null) patch.agent = null
    else if (typeof body.agent === 'string' && body.agent.trim() !== '') patch.agent = body.agent.trim()
    else return invalidConfig('agent must be a non-empty string or null')
  }
  if (body.model === undefined && body.effort === undefined && body.agent === undefined) {
    return invalidConfig('config patch must include at least one of model, effort, or agent')
  }
  return c.json(await sm.setTeamMemberConfigAsUser(id, memberId, patch))
})

app.post('/sessions/:id/team/permission-requests/:requestId/approve', async (c) => {
  const id = c.req.param('id')
  const requestId = c.req.param('requestId')
  return c.json(await sm.approveTeamPermissionRequestAsUser(id, requestId))
})

app.post('/sessions/:id/team/permission-requests/:requestId/reject', async (c) => {
  const id = c.req.param('id')
  const requestId = c.req.param('requestId')
  const body = await safeJson<{ reason?: unknown }>(c.req)
  if (body.reason !== undefined) {
    if (typeof body.reason !== 'string' || body.reason.trim().length > TEAM_PERMISSION_REASON_MAX) {
      return c.json(
        {
          error: `reason must be a string of at most ${TEAM_PERMISSION_REASON_MAX} characters`,
          code: 'TEAM_PERMISSION_INVALID',
        },
        400,
      )
    }
  }
  return c.json(await sm.rejectTeamPermissionRequestAsUser(id, requestId, {
    ...(body.reason !== undefined ? { reason: body.reason as string } : {}),
  }))
})
}
