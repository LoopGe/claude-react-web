import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmRf } from './__test-utils__/index.js'
import { ProviderRegistry } from './providers/registry.js'
import {
  FakeTestProvider,
  mockHandles,
  resetFakeSdkMocks,
} from './__test-utils__/fake-test-provider.js'

const { mockInjectAll } = vi.hoisted(() => ({ mockInjectAll: vi.fn(() => undefined) }))
vi.mock('./tool-servers/registry.js', () => ({
  toolServerRegistry: {
    injectAll: mockInjectAll,
    readOnlyToolFqns: () => new Set<string>(),
    mutatingToolFqns: () => new Set<string>(),
    get: () => undefined,
    list: () => [],
    listToolDefs: () => [],
  },
}))
vi.mock('./sdk-tools/app-tools.js', () => ({
  APP_TOOLS_SERVER_NAME: 'git-tools',
  buildAppToolsServer: vi.fn((cwd: string) => ({ type: 'sdk', name: 'git-tools', instance: { cwd } })),
}))

import { SessionManager } from './session-manager.js'
import { SessionStore } from './persistence.js'
import { McpConfigStore } from './mcp-config.js'
import { buildSessionRouter } from './routes/sessions.js'
import { createErrorHandler } from './errors.js'
import { TeamError } from './team-service.js'

function routerApp(manager: SessionManager) {
  const app = buildSessionRouter(manager)
  app.onError(createErrorHandler('[team-test]'))
  return app
}

const tick = () => new Promise((r) => setImmediate(r))
const waitFor = async (cond: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 5))
  }
}

function historyText(sm: SessionManager, id: string): string {
  return (sm.getHistory(id) ?? []).map((m) => JSON.stringify(m)).join('\n')
}

describe('SessionManager Agent Team lifecycle', () => {
  let dir: string
  let store: SessionStore
  let sm: SessionManager
  let registry: ProviderRegistry

  beforeEach(async () => {
    mockHandles.length = 0
    resetFakeSdkMocks()
    mockInjectAll.mockClear()
    dir = mkdtempSync(join(tmpdir(), 'crw-sm-team-'))
    store = new SessionStore({ stateDir: dir })
    await store.load()
    const mcpStore = new McpConfigStore({ stateDir: dir })
    await mcpStore.load()
    registry = new ProviderRegistry()
    registry.register(new FakeTestProvider())
    sm = new SessionManager({ store, providers: registry, defaultProvider: 'test', mcpConfigStore: mcpStore })
  })

  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  it('toggles Team mode on a live session, persists the binding, and survives reload', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    expect(lead.team).toBeUndefined()
    expect(await sm.getTeamSnapshot(lead.id)).toEqual({
      rootId: lead.id, rev: 0, enabled: false, tasks: [], messages: [],
    })

    const enabled = await sm.setTeamMode(lead.id, true)
    expect(enabled.team).toEqual({ rootId: lead.id, name: 'lead', role: 'lead', enabled: true })
    expect(store.get(lead.id)).toMatchObject({
      teamRootId: lead.id, teamName: 'lead', teamMode: true,
    })
    expect(await sm.getTeamSnapshot(lead.id)).toMatchObject({ rootId: lead.id, enabled: true, rev: 1 })
    expect(existsSync(join(dir, 'teams', `${lead.id}.json`))).toBe(true)

    await store.flush()
    const reloaded = new SessionStore({ stateDir: dir })
    await reloaded.load()
    expect(reloaded.get(lead.id)).toMatchObject({
      teamRootId: lead.id, teamName: 'lead', teamMode: true,
    })

    const disabled = await sm.setTeamMode(lead.id, false)
    expect(disabled.team).toEqual({ rootId: lead.id, name: 'lead', role: 'lead', enabled: false })
    // Disabling keeps the binding and the team file.
    expect(store.get(lead.id)?.teamRootId).toBe(lead.id)
    expect(existsSync(join(dir, 'teams', `${lead.id}.json`))).toBe(true)
    expect(await sm.getTeamSnapshot(lead.id)).toMatchObject({ enabled: false, rev: 2 })
  })

  it('blocks enabling but still allows disabling when the team store file is corrupt', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    await store.flush()
    const teamFile = join(dir, 'teams', `${lead.id}.json`)
    writeFileSync(teamFile, '{not json', 'utf8')

    const reloadedStore = new SessionStore({ stateDir: dir })
    await reloadedStore.load()
    const mcpStore = new McpConfigStore({ stateDir: dir })
    await mcpStore.load()
    const reloadedRegistry = new ProviderRegistry()
    reloadedRegistry.register(new FakeTestProvider())
    const sm2 = new SessionManager({
      store: reloadedStore,
      providers: reloadedRegistry,
      defaultProvider: 'test',
      mcpConfigStore: mcpStore,
    })
    try {
      const before = await sm2.getTeamSnapshot(lead.id)
      expect(before.enabled).toBe(true)
      expect(before.failure).toBeTruthy()

      await expect(sm2.setTeamMode(lead.id, true)).rejects.toMatchObject({ code: 'TEAM_STORE_CORRUPT' })
      expect(reloadedStore.get(lead.id)?.teamMode).toBe(true)

      const disabled = await sm2.setTeamMode(lead.id, false)
      expect(disabled.team).toEqual({ rootId: lead.id, name: 'lead', role: 'lead', enabled: false })
      expect(reloadedStore.get(lead.id)?.teamMode).toBe(false)
      const after = await sm2.getTeamSnapshot(lead.id)
      expect(after.enabled).toBe(false)
      expect(after.failure).toBeTruthy()
      expect(readFileSync(teamFile, 'utf8')).toBe('{not json')
    } finally {
      await sm2.shutdown()
    }
  })

  it('treats disabling a non-team session as an idempotent no-op and rejects members/side chats', async () => {
    const plain = await sm.create({ cwd: dir, model: 'test-model' })
    const same = await sm.setTeamMode(plain.id, false)
    expect(same.team).toBeUndefined()
    expect(store.get(plain.id)?.teamRootId).toBeUndefined()

    await sm.setTeamMode(plain.id, true)
    const member = await sm.spawnTeamMember(plain.id, { name: 'worker' })
    await expect(sm.setTeamMode(member.sessionId, true)).rejects.toMatchObject({
      status: 400, code: 'TEAM_ROOT_REQUIRED',
    })

    const side = await sm.createSideChat(plain.id)
    await expect(sm.setTeamMode(side.id, true)).rejects.toMatchObject({
      status: 400, code: 'TEAM_ROOT_REQUIRED',
    })
  })

  it('spawns an independent teammate session inheriting composition and delivers the initial task', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model', permissionMode: 'default' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker', prompt: 'Audit the repo' })

    expect(sessionId).not.toBe(lead.id)
    expect(mockHandles).toHaveLength(2)
    expect(mockHandles[1].options.sessionId).toBe(sessionId)
    expect(mockHandles[1].options.cwd).toBe(dir)
    expect(mockHandles[1].options.model).toBe('test-model')
    expect(mockHandles[1].options.permissionMode).toBe('default')

    const member = sm.get(sessionId)
    expect(member).toMatchObject({
      id: sessionId,
      title: 'worker',
      team: { rootId: lead.id, name: 'worker', parentId: lead.id, role: 'member', enabled: true },
    })
    expect(member.running).toBe(true)
    expect(store.get(sessionId)).toMatchObject({
      teamRootId: lead.id, teamName: 'worker', teamParentId: lead.id,
    })

    // Initial task is delivered to the member as a prefixed user message and
    // recorded in the team log.
    expect(historyText(sm, sessionId)).toContain('Team message from lead:\\nAudit the repo')
    expect((sm.getHistory(sessionId) ?? []).find(
      (m) => (m as { origin?: { kind?: string } }).origin?.kind === 'team-message',
    )).toMatchObject({ origin: { kind: 'team-message', from: 'lead' } })
    const snapshot = await sm.getTeamSnapshot(lead.id)
    expect(snapshot.messages.at(-1)).toMatchObject({
      kind: 'message', from: 'lead', to: 'worker', text: 'Audit the repo', delivered: true,
    })
    expect((await sm.getTeamSnapshot(sessionId)).rootId).toBe(lead.id)
    const agents = await sm.teamListAgents(lead.id)
    expect(agents.map((a) => [a.name, a.role])).toEqual([['lead', 'lead'], ['worker', 'member']])
  })

  it('mirrors enabled state onto member projections and blocks spawn while disabled', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    expect(sm.get(sessionId).team?.enabled).toBe(true)

    await sm.setTeamMode(lead.id, false)
    expect(sm.get(sessionId).team?.enabled).toBe(false)
    await expect(sm.spawnTeamMember(lead.id, { name: 'worker2' })).rejects.toMatchObject({
      status: 409, code: 'TEAM_DISABLED',
    })

    await sm.setTeamMode(lead.id, true)
    expect(sm.get(sessionId).team?.enabled).toBe(true)
  })

  it('delivers member messages to the lead and injects a completion notice after a settled member turn', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker', prompt: 'Start' })

    await sm.teamSendMessage(memberId, { to: 'lead', text: 'progress report' })
    expect(historyText(sm, lead.id)).toContain('Team message from worker:\\nprogress report')
    expect((sm.getHistory(lead.id) ?? []).find(
      (m) => (m as { origin?: { kind?: string } }).origin?.kind === 'team-message',
    )).toMatchObject({ origin: { kind: 'team-message', from: 'worker' } })

    // Settle the member's turn with a successful, non-empty result.
    mockHandles[1].emit({
      type: 'result', subtype: 'success', uuid: 'res-member', session_id: memberId,
      num_turns: 1, result: 'member finished task', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(async () => {
      const snap = await sm.getTeamSnapshot(lead.id)
      return snap.messages.some((m) => m.kind === 'notice' && m.from === 'worker' && m.delivered === true)
    })).toBe(true)
    // The lead was busy with the member's message, so the notice queued. Its
    // turn settling materializes the queued prompt into the lead transcript.
    mockHandles[0].emit({
      type: 'result', subtype: 'success', uuid: 'res-lead', session_id: lead.id,
      num_turns: 1, result: 'lead reply', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(() => historyText(sm, lead.id).includes('Team notice: teammate \\"worker\\" finished a turn.'))).toBe(true)
    expect((sm.getHistory(lead.id) ?? []).find(
      (m) => (m as { origin?: { kind?: string } }).origin?.kind === 'team-notice',
    )).toMatchObject({ origin: { kind: 'team-notice', from: 'worker' } })
  })

  it('notifies the lead once when a teammate waits for approval and stays quiet for a second request', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })

    const first = sm.requestPluginApproval(memberId, { title: 'Install helper' }, { pluginId: 'test-plugin' })
    const second = sm.requestPluginApproval(memberId, { title: 'Install second' }, { pluginId: 'test-plugin' })
    expect(await waitFor(() => historyText(sm, lead.id).includes(
      'Team notice: teammate \\"worker\\" is waiting for the user to approve: Install helper.',
    ))).toBe(true)
    const noticeText = (sm.getHistory(lead.id) ?? []).find(
      (m) => (m as { origin?: { kind?: string } }).origin?.kind === 'team-notice',
    ) as { origin?: unknown } | undefined
    expect(noticeText?.origin).toEqual({ kind: 'team-notice', from: 'worker' })
    const snapshot = await sm.getTeamSnapshot(lead.id)
    expect(snapshot.messages.filter((m) => m.kind === 'notice')).toHaveLength(1)
    void first.catch(() => {})
    void second.catch(() => {})
  })

  it('forbids /clear on team sessions', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    await expect(sm.clear(lead.id)).rejects.toMatchObject({ status: 400, message: 'team_session_not_clearable' })
    await expect(sm.clear(sessionId)).rejects.toMatchObject({ status: 400, message: 'team_session_not_clearable' })
  })

  it('a fork becomes an ordinary session with no team binding', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    mockHandles[0].emit({
      type: 'result', subtype: 'success', uuid: 'res-lead', session_id: lead.id,
      num_turns: 1, result: 'lead done', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    await tick()
    expect(await waitFor(() => store.get(lead.id)?.lastTurnAt !== undefined)).toBe(true)
    await store.flush()

    const fork = await sm.fork(lead.id)
    expect(fork.id).not.toBe(lead.id)
    expect(fork.team).toBeUndefined()
    expect(store.get(fork.id)?.teamRootId).toBeUndefined()
    expect(store.get(fork.id)?.teamMode).toBeUndefined()
    // Source remains a team lead.
    expect(sm.get(lead.id).team).toMatchObject({ role: 'lead', enabled: true })
  })

  it('preserves member binding across unload and resume', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    await sm.unload(sessionId)
    expect(sm.get(sessionId).phase).toBe('dormant')
    expect(sm.get(sessionId).team).toMatchObject({
      rootId: lead.id, name: 'worker', parentId: lead.id, role: 'member', enabled: true,
    })

    const resumed = await sm.resume(sessionId)
    expect(resumed.team).toMatchObject({
      rootId: lead.id, name: 'worker', parentId: lead.id, role: 'member', enabled: true,
    })
    expect(store.get(sessionId)).toMatchObject({
      teamRootId: lead.id, teamName: 'worker', teamParentId: lead.id,
    })
  })

  it('releases owned tasks when a member is deleted', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    const task = await sm.teamCreateTask(lead.id, { subject: 'owned', owner: 'worker' })
    await sm.teamUpdateTask(sessionId, { taskId: task.id, action: 'claim' })

    await sm.delete(sessionId)
    expect(sm.list().some((s) => s.id === sessionId)).toBe(false)
    const after = await sm.getTeamSnapshot(lead.id)
    expect(after.tasks).toEqual([
      expect.objectContaining({ id: task.id, status: 'pending', owner: undefined }),
    ])
  })

  it('deleting the lead cascades teammates and removes the team store', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const a = await sm.spawnTeamMember(lead.id, { name: 'alpha' })
    const b = await sm.spawnTeamMember(lead.id, { name: 'beta' })
    const teamFile = join(dir, 'teams', `${lead.id}.json`)
    expect(existsSync(teamFile)).toBe(true)

    await sm.delete(lead.id)
    expect(sm.list().some((s) => s.id === lead.id)).toBe(false)
    expect(sm.list().some((s) => s.id === a.sessionId || s.id === b.sessionId)).toBe(false)
    expect(store.get(a.sessionId)).toBeUndefined()
    expect(store.get(b.sessionId)).toBeUndefined()
    expect(existsSync(teamFile)).toBe(false)
  })

  it('exposes team snapshot and team-mode through the session router', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })

    const before = await app.request(`/sessions/${lead.id}/team`)
    expect(before.status).toBe(200)
    expect(await before.json()).toMatchObject({ rootId: lead.id, enabled: false, tasks: [], messages: [] })

    const bad = await app.request(`/sessions/${lead.id}/team-mode`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: 'yes' }),
    })
    expect(bad.status).toBe(400)

    const enabled = await app.request(`/sessions/${lead.id}/team-mode`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
    })
    expect(enabled.status).toBe(200)
    const body = await enabled.json() as { session: { team?: unknown }; team: { enabled: boolean } }
    expect(body.session.team).toEqual({ rootId: lead.id, name: 'lead', role: 'lead', enabled: true })
    expect(body.team.enabled).toBe(true)

    const after = await app.request(`/sessions/${lead.id}/team`)
    expect(await after.json()).toMatchObject({ rootId: lead.id, enabled: true })
  })

  it('exposes Team task and message write routes acting as the lead', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })

    const created = await app.request(`/sessions/${lead.id}/team/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        subject: 'Audit parser', description: 'Read the parser', owner: 'worker', writeScopes: ['src/a.ts'],
      }),
    })
    expect(created.status).toBe(200)
    const createdBody = await created.json() as {
      task: { id: string; owner?: string; createdBy: string; writeScopes: string[] }
      team: { rootId: string; tasks: unknown[] }
    }
    expect(createdBody.task).toMatchObject({
      id: 'task-1', owner: 'worker', createdBy: 'lead', writeScopes: ['src/a.ts'],
    })
    expect(createdBody.team.rootId).toBe(lead.id)
    expect(createdBody.team.tasks).toHaveLength(1)

    const completed = await app.request(`/sessions/${memberId}/team/tasks/task-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'complete', expectedRevision: 1 }),
    })
    expect(completed.status).toBe(200)
    expect((await completed.json() as { task: { status: string; revision: number } }).task).toMatchObject({
      status: 'completed', revision: 2,
    })

    const stale = await app.request(`/sessions/${lead.id}/team/tasks/task-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reopen', expectedRevision: 1 }),
    })
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ code: 'TEAM_TASK_STALE_REVISION' })

    const reopened = await app.request(`/sessions/${lead.id}/team/tasks/task-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reopen', expectedRevision: 2 }),
    })
    expect(reopened.status).toBe(200)
    expect((await reopened.json() as { task: { status: string } }).task.status).toBe('pending')

    const sent = await app.request(`/sessions/${lead.id}/team/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'worker', text: 'Please start' }),
    })
    expect(sent.status).toBe(200)
    const sentBody = await sent.json() as {
      message: { from: string; to: string; text: string }
      team: { messages: unknown[] }
    }
    expect(sentBody.message).toMatchObject({ from: 'lead', to: 'worker', text: 'Please start' })
    expect(sentBody.team.messages.some((m) => (m as { kind: string }).kind === 'message')).toBe(true)

    const badCreate = await app.request(`/sessions/${lead.id}/team/tasks`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subject: 42 }),
    })
    expect(badCreate.status).toBe(400)
    const badUpdate = await app.request(`/sessions/${lead.id}/team/tasks/task-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'bogus' }),
    })
    expect(badUpdate.status).toBe(400)
    const badMessage = await app.request(`/sessions/${lead.id}/team/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: 'worker' }),
    })
    expect(badMessage.status).toBe(400)

    const plain = await sm.create({ cwd: dir, model: 'test-model' })
    const disabled = await app.request(`/sessions/${plain.id}/team/tasks`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subject: 'x' }),
    })
    expect(disabled.status).toBe(409)
    expect(await disabled.json()).toMatchObject({ code: 'TEAM_DISABLED' })
  })

  it('maps TeamError codes to HTTP statuses through the router', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    await expect(sm.spawnTeamMember(lead.id, { name: 'worker' })).rejects.toBeInstanceOf(TeamError)
    const res = await app.request(`/sessions/${sessionId}/team-mode`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ code: 'TEAM_ROOT_REQUIRED' })
  })
})