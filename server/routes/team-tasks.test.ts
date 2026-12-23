import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { buildSessionRouter } from './sessions.js'
import { createErrorHandler } from '../errors.js'
import type { SessionManager } from '../session-manager.js'

function makeApp() {
  const sm = {
    createTeamTaskAsUser: vi.fn(async (_id: string, input: Record<string, unknown>) => ({ id: 'task-1', ...input })),
    updateTeamTaskAsUser: vi.fn(async (_id: string, input: Record<string, unknown>) => ({ id: 'task-1', ...input })),
    getTeamSnapshot: vi.fn(async () => ({
      rootId: 'lead', rev: 1, enabled: true, writeScopesMode: 'advisory', tasks: [], messages: [],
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
})
