import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { buildSessionRouter } from './sessions.js'
import { createErrorHandler } from '../errors.js'
import { TeamError } from '../team-error.js'
import type { SessionManager } from '../session-manager.js'

function makeApp() {
  const sm = {
    createTeamTaskAsUser: vi.fn(async (_id: string, input: Record<string, unknown>) => ({ id: 'task-1', ...input })),
    updateTeamTaskAsUser: vi.fn(async (_id: string, input: Record<string, unknown>) => ({ id: 'task-1', ...input })),
    setTeamSettingsAsUser: vi.fn(async (_id: string, patch: Record<string, unknown>) => ({
      rootId: 'lead', rev: 2, enabled: true, writeScopesMode: 'advisory',
      autoClaim: patch.autoClaim === true, staleReminders: patch.staleReminders === true,
      tasks: [], messages: [],
    })),
    getTeamSnapshot: vi.fn(async () => ({
      rootId: 'lead', rev: 1, enabled: true, writeScopesMode: 'advisory',
      autoClaim: false, staleReminders: false, tasks: [], messages: [],
    })),
    setTeamMemberPermissionModeAsUser: vi.fn(async (_id: string, memberId: string, mode: unknown) => ({
      session: { id: memberId, permissionMode: mode },
      team: { rootId: 'lead', rev: 2, enabled: true, writeScopesMode: 'advisory', autoClaim: false, staleReminders: false, tasks: [], messages: [] },
    })),
    approveTeamPermissionRequestAsUser: vi.fn(async (_id: string, requestId: string) => ({
      request: { id: requestId, state: 'approved' },
      team: { rootId: 'lead', rev: 2, enabled: true, writeScopesMode: 'advisory', autoClaim: false, staleReminders: false, tasks: [], messages: [] },
    })),
    rejectTeamPermissionRequestAsUser: vi.fn(async (_id: string, requestId: string, input: { reason?: string }) => ({
      request: { id: requestId, state: 'rejected', ...(input.reason !== undefined ? { responseReason: input.reason } : {}) },
      team: { rootId: 'lead', rev: 2, enabled: true, writeScopesMode: 'advisory', autoClaim: false, staleReminders: false, tasks: [], messages: [] },
    })),
    setTeamMemberConfigAsUser: vi.fn(async (_id: string, memberId: string, patch: Record<string, unknown>) => ({
      session: { id: memberId, ...patch },
      team: { rootId: 'lead', rev: 2, enabled: true, writeScopesMode: 'advisory', autoClaim: false, staleReminders: false, tasks: [], messages: [] },
    })),
  }
  const app = new Hono()
  app.onError(createErrorHandler('[team-tasks-test]'))
  app.route('/', buildSessionRouter(sm as unknown as SessionManager))
  return { app, sm }
}

const post = (app: Hono, path: string, body: unknown) => app.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})
const patch = (app: Hono, path: string, body: unknown) => app.request(path, {
  method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})

describe('team task route body parsers', () => {
  it('forwards acceptanceCriteria on create and rejects a non-array', async () => {
    const { app, sm } = makeApp()
    const ok = await post(app, '/sessions/lead/team/tasks', { subject: 'S', acceptanceCriteria: ['a', 'b'] })
    expect(ok.status).toBe(200)
    expect(sm.createTeamTaskAsUser).toHaveBeenCalledWith('lead', { subject: 'S', acceptanceCriteria: ['a', 'b'] })

    const bad = await post(app, '/sessions/lead/team/tasks', { subject: 'S', acceptanceCriteria: 'a' })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ code: 'TEAM_TASK_INVALID' })
    expect(sm.createTeamTaskAsUser).toHaveBeenCalledTimes(1)
  })

  it('forwards acceptanceCriteria and feedback on update and validates their types', async () => {
    const { app, sm } = makeApp()
    const edit = await patch(app, '/sessions/lead/team/tasks/task-1', {
      action: 'edit', acceptanceCriteria: ['x'], expectedRevision: 2,
    })
    expect(edit.status).toBe(200)
    expect(sm.updateTeamTaskAsUser).toHaveBeenCalledWith('lead', {
      taskId: 'task-1', action: 'edit', acceptanceCriteria: ['x'], expectedRevision: 2,
    })

    const requestChanges = await patch(app, '/sessions/lead/team/tasks/task-1', {
      action: 'request_changes', feedback: 'add tests',
    })
    expect(requestChanges.status).toBe(200)
    expect(sm.updateTeamTaskAsUser).toHaveBeenLastCalledWith('lead', {
      taskId: 'task-1', action: 'request_changes', feedback: 'add tests',
    })

    const accept = await patch(app, '/sessions/lead/team/tasks/task-1', { action: 'accept', feedback: 'lgtm' })
    expect(accept.status).toBe(200)
    expect(sm.updateTeamTaskAsUser).toHaveBeenLastCalledWith('lead', {
      taskId: 'task-1', action: 'accept', feedback: 'lgtm',
    })

    for (const body of [
      { action: 'request_changes', feedback: 5 },
      { action: 'request_changes', feedback: null },
      { action: 'edit', acceptanceCriteria: 'x' },
      { action: 'edit', acceptanceCriteria: [1] },
      { action: 'accept', feedback: null },
    ]) {
      const res = await patch(app, '/sessions/lead/team/tasks/task-1', body)
      expect(res.status).toBe(400)
    }
    expect(sm.updateTeamTaskAsUser).toHaveBeenCalledTimes(3)
  })

  it('forwards blockedBy and owner on edit and rejects removed actions', async () => {
    const { app, sm } = makeApp()
    const edit = await patch(app, '/sessions/lead/team/tasks/task-1', {
      action: 'edit', blockedBy: ['task-2'], owner: 'worker', expectedRevision: 3,
    })
    expect(edit.status).toBe(200)
    expect(sm.updateTeamTaskAsUser).toHaveBeenCalledWith('lead', {
      taskId: 'task-1', action: 'edit', blockedBy: ['task-2'], owner: 'worker', expectedRevision: 3,
    })
    const cleared = await patch(app, '/sessions/lead/team/tasks/task-1', { action: 'edit', owner: null })
    expect(cleared.status).toBe(200)
    expect(sm.updateTeamTaskAsUser).toHaveBeenLastCalledWith('lead', { taskId: 'task-1', action: 'edit', owner: null })

    for (const action of ['set_dependencies', 'reassign']) {
      const res = await patch(app, '/sessions/lead/team/tasks/task-1', { action, blockedBy: [], owner: 'worker' })
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ code: 'TEAM_TASK_INVALID' })
    }
    expect(sm.updateTeamTaskAsUser).toHaveBeenCalledTimes(2)
  })
})

describe('team settings route partial patch', () => {
  it('forwards a single field, multiple fields and the legacy writeScopes-only body', async () => {
    const { app, sm } = makeApp()
    const auto = await patch(app, '/sessions/lead/team/settings', { autoClaim: true })
    expect(auto.status).toBe(200)
    expect(sm.setTeamSettingsAsUser).toHaveBeenLastCalledWith('lead', { autoClaim: true })
    expect(await auto.json()).toMatchObject({ team: { autoClaim: true } })

    const both = await patch(app, '/sessions/member-1/team/settings', { autoClaim: false, staleReminders: true })
    expect(both.status).toBe(200)
    expect(sm.setTeamSettingsAsUser).toHaveBeenLastCalledWith('member-1', {
      autoClaim: false, staleReminders: true,
    })
    expect(await both.json()).toMatchObject({ team: { autoClaim: false, staleReminders: true } })

    const legacy = await patch(app, '/sessions/lead/team/settings', { writeScopesMode: 'enforced' })
    expect(legacy.status).toBe(200)
    expect(sm.setTeamSettingsAsUser).toHaveBeenLastCalledWith('lead', { writeScopesMode: 'enforced' })
    expect(sm.setTeamSettingsAsUser).toHaveBeenCalledTimes(3)
  })

  it('forwards the parsed body verbatim so TeamService owns settings validation', async () => {
    const { app, sm } = makeApp()
    for (const body of [{}, { writeScopesMode: 'sometimes' }, { autoClaim: 'yes' }, { unknownSetting: true }]) {
      await patch(app, '/sessions/lead/team/settings', body)
      expect(sm.setTeamSettingsAsUser).toHaveBeenLastCalledWith('lead', body)
    }
    sm.setTeamSettingsAsUser.mockRejectedValueOnce(
      new TeamError('TEAM_SETTINGS_INVALID', 'autoClaim must be a boolean', 400),
    )
    const res = await patch(app, '/sessions/lead/team/settings', { autoClaim: 'yes' })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({
      code: 'TEAM_SETTINGS_INVALID',
      error: 'autoClaim must be a boolean',
    })
  })
})

describe('team permission collaboration routes', () => {
  it('forwards direct permission-mode switches and rejects invalid modes', async () => {
    const { app, sm } = makeApp()
    const ok = await post(app, '/sessions/lead/team/members/member-1/permission-mode', { mode: 'auto' })
    expect(ok.status).toBe(200)
    expect(sm.setTeamMemberPermissionModeAsUser).toHaveBeenCalledWith('lead', 'member-1', 'auto')
    expect(await ok.json()).toMatchObject({
      session: { id: 'member-1', permissionMode: 'auto' }, team: { rootId: 'lead' },
    })
    for (const body of [{}, { mode: 'bogus' }, { mode: 'acceptEdits' }, { mode: 5 }]) {
      const res = await post(app, '/sessions/lead/team/members/member-1/permission-mode', body)
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ code: 'TEAM_PERMISSION_INVALID' })
    }
    expect(sm.setTeamMemberPermissionModeAsUser).toHaveBeenCalledTimes(1)
  })

  it('approves a permission request without a body and surfaces service errors', async () => {
    const { app, sm } = makeApp()
    const ok = await app.request('/sessions/lead/team/permission-requests/perm-aa11bb22/approve', { method: 'POST' })
    expect(ok.status).toBe(200)
    expect(sm.approveTeamPermissionRequestAsUser).toHaveBeenCalledWith('lead', 'perm-aa11bb22')
    expect(await ok.json()).toMatchObject({
      request: { id: 'perm-aa11bb22', state: 'approved' }, team: { rootId: 'lead' },
    })

    sm.approveTeamPermissionRequestAsUser.mockRejectedValueOnce(
      new TeamError('TEAM_PERMISSION_NOT_FOUND', 'not found', 409),
    )
    const missing = await app.request('/sessions/lead/team/permission-requests/perm-missing/approve', { method: 'POST' })
    expect(missing.status).toBe(409)
    expect(await missing.json()).toMatchObject({ code: 'TEAM_PERMISSION_NOT_FOUND' })
  })

  it('rejects a permission request with an optional bounded reason', async () => {
    const { app, sm } = makeApp()
    const withReason = await post(app, '/sessions/lead/team/permission-requests/perm-aa11bb22/reject', { reason: ' not now ' })
    expect(withReason.status).toBe(200)
    expect(sm.rejectTeamPermissionRequestAsUser).toHaveBeenCalledWith('lead', 'perm-aa11bb22', { reason: ' not now ' })
    expect(await withReason.json()).toMatchObject({
      request: { id: 'perm-aa11bb22', state: 'rejected', responseReason: ' not now ' },
    })

    const noReason = await post(app, '/sessions/lead/team/permission-requests/perm-aa11bb22/reject', {})
    expect(noReason.status).toBe(200)
    expect(sm.rejectTeamPermissionRequestAsUser).toHaveBeenLastCalledWith('lead', 'perm-aa11bb22', {})

    for (const body of [{ reason: 5 }, { reason: 'x'.repeat(501) }]) {
      const bad = await post(app, '/sessions/lead/team/permission-requests/perm-aa11bb22/reject', body)
      expect(bad.status).toBe(400)
      expect(await bad.json()).toMatchObject({ code: 'TEAM_PERMISSION_INVALID' })
    }
    expect(sm.rejectTeamPermissionRequestAsUser).toHaveBeenCalledTimes(2)
  })
})

describe('team member config route', () => {
  it('forwards a model/effort/agent patch and rejects malformed bodies', async () => {
    const { app, sm } = makeApp()
    const ok = await patch(app, '/sessions/lead/team/members/member-1/config', {
      model: 'm-strong', effort: null, agent: 'reviewer',
    })
    expect(ok.status).toBe(200)
    expect(sm.setTeamMemberConfigAsUser).toHaveBeenCalledWith('lead', 'member-1', {
      model: 'm-strong', effort: null, agent: 'reviewer',
    })
    expect(await ok.json()).toMatchObject({ session: { id: 'member-1' }, team: { rootId: 'lead' } })

    const inherit = await patch(app, '/sessions/lead/team/members/member-1/config', { model: null })
    expect(inherit.status).toBe(200)
    expect(sm.setTeamMemberConfigAsUser).toHaveBeenLastCalledWith('lead', 'member-1', { model: null })

    for (const body of [
      {},
      { model: '' },
      { model: '   ' },
      { model: 5 },
      { effort: 5 },
      { effort: 'low', unknown: true },
      { agent: '' },
      { agent: 5 },
    ]) {
      const res = await patch(app, '/sessions/lead/team/members/member-1/config', body)
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ code: 'TEAM_MEMBER_CONFIG_INVALID' })
    }
    expect(sm.setTeamMemberConfigAsUser).toHaveBeenCalledTimes(2)
  })

  it('trims string fields and surfaces service validation errors', async () => {
    const { app, sm } = makeApp()
    const trimmed = await patch(app, '/sessions/lead/team/members/member-1/config', {
      model: ' m-strong ', agent: ' reviewer ',
    })
    expect(trimmed.status).toBe(200)
    expect(sm.setTeamMemberConfigAsUser).toHaveBeenLastCalledWith('lead', 'member-1', {
      model: 'm-strong', agent: 'reviewer',
    })
    sm.setTeamMemberConfigAsUser.mockRejectedValueOnce(
      new TeamError('TEAM_MEMBER_CONFIG_INVALID', 'model override "bad" is not one of this session\'s available models', 400),
    )
    const bad = await patch(app, '/sessions/lead/team/members/member-1/config', { model: 'bad' })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ code: 'TEAM_MEMBER_CONFIG_INVALID' })
  })
})
