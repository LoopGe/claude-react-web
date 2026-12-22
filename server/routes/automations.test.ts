import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AutomationStore } from '../automation-store.js'
import { AutomationService, AUTOMATIONS_DISABLED_MESSAGE } from '../automation-service.js'
import { buildAutomationRouter } from './automations.js'
import { createErrorHandler } from '../errors.js'
import { HttpError } from '../errors.js'
import { __resetAutomationHubForTests } from '../automation-hub.js'

const T0 = Date.UTC(2026, 11, 21, 1, 0)

const fakeHost = (cwd: string) => {
  const sessions = new Map<string, { id: string; cwd?: string }>()
  sessions.set('ses_1', { id: 'ses_1', cwd })
  const live = new Set(['ses_1'])
  const sends: string[] = []
  return {
    sends,
    get(sessionId: string) {
      const s = sessions.get(sessionId)
      if (!s) throw new HttpError(404, 'not found')
      return s
    },
    isSessionLive: (id: string) => live.has(id),
    isSessionHeldElsewhere: () => false,
    isPromptPending: () => false,
    async resume() {},
    async send(sessionId: string) {
      if (!live.has(sessionId)) throw new HttpError(409, 'dormant')
      sends.push(sessionId)
      return { uuid: `msg-${sends.length}` }
    },
  }
}

const jsonReq = (method: string, body?: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})

describe('automation routes', () => {
  let dir: string
  let clock = T0
  let enabled = true
  let host: ReturnType<typeof fakeHost>
  let service: AutomationService
  let app: Hono

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'crw-automation-routes-'))
    clock = T0
    enabled = true
    __resetAutomationHubForTests()
    host = fakeHost(dir)
    const store = new AutomationStore({ stateDir: dir })
    await store.load()
    service = new AutomationService({
      store,
      sm: host as never,
      owner: 'host-a',
      now: () => clock,
      enabled: () => enabled,
    })
    app = new Hono()
    app.onError(createErrorHandler('test'))
    app.route('/', buildAutomationRouter(service))
  })

  afterEach(async () => {
    __resetAutomationHubForTests()
    await rm(dir, { recursive: true, force: true })
  })

  const createBody = () => ({
    name: 'Morning',
    cwd: dir,
    creatorSessionId: 'ses_1',
    trigger: { type: 'every', every: '10 minutes' },
    action: { type: 'prompt', prompt: 'Check tests' },
  })

  async function createOne(): Promise<Record<string, unknown>> {
    const res = await app.request('/automations', jsonReq('POST', createBody()))
    expect(res.status).toBe(201)
    return ((await res.json()) as { automation: Record<string, unknown> }).automation
  }

  it('creates, lists, gets, patches, pauses, resumes, runs and deletes', async () => {
    const created = await createOne()
    const id = created.id as string
    expect(created).toMatchObject({ name: 'Morning', status: 'active', nextDueAt: T0 + 600_000 })

    const list = await app.request('/automations?creatorSessionId=ses_1')
    expect(list.status).toBe(200)
    expect(((await list.json()) as { automations: unknown[] }).automations).toHaveLength(1)

    const filtered = await app.request(`/automations?sessionId=ses_1&cwd=${encodeURIComponent(dir)}`)
    expect(((await filtered.json()) as { automations: unknown[] }).automations).toHaveLength(1)
    const none = await app.request('/automations?sessionId=other')
    expect(((await none.json()) as { automations: unknown[] }).automations).toHaveLength(0)

    const got = await app.request(`/automations/${id}`)
    expect(got.status).toBe(200)
    expect(((await got.json()) as { automation: { id: string } }).automation.id).toBe(id)

    const patched = await app.request(`/automations/${id}`, jsonReq('PATCH', { name: 'Renamed' }))
    expect(patched.status).toBe(200)
    const patchedBody = (await patched.json()) as { automation: Record<string, unknown> }
    expect(patchedBody.automation.name).toBe('Renamed')
    expect(patchedBody.automation.nextDueAt).toBe(created.nextDueAt)

    const paused = await app.request(`/automations/${id}/pause`, { method: 'POST' })
    expect(paused.status).toBe(200)
    expect(((await paused.json()) as { automation: { status: string } }).automation.status).toBe('paused')

    const runPaused = await app.request(`/automations/${id}/run`, { method: 'POST' })
    expect(runPaused.status).toBe(400)

    const resumed = await app.request(`/automations/${id}/resume`, { method: 'POST' })
    expect(((await resumed.json()) as { automation: { status: string } }).automation.status).toBe('active')

    const ran = await app.request(`/automations/${id}/run`, { method: 'POST' })
    expect(ran.status).toBe(200)
    const ranBody = (await ran.json()) as { automation: { runCount: number } }
    expect(ranBody.automation.runCount).toBe(1)
    expect(host.sends).toEqual(['ses_1'])

    const removed = await app.request(`/automations/${id}`, { method: 'DELETE' })
    expect(removed.status).toBe(204)
    const missing = await app.request(`/automations/${id}`)
    expect(missing.status).toBe(404)
  })

  it('creates and patches a new-session target through REST', async () => {
    const res = await app.request(
      '/automations',
      jsonReq('POST', {
        ...createBody(),
        action: {
          type: 'prompt',
          prompt: 'Fresh run',
          target: {
            kind: 'new-session',
            title: 'Fresh',
            composition: { cwd: dir, model: 'claude-test', permissionMode: 'auto' },
          },
        },
      }),
    )
    expect(res.status).toBe(201)
    const created = ((await res.json()) as { automation: Record<string, unknown> }).automation
    expect(created.action).toEqual({
      type: 'prompt',
      prompt: 'Fresh run',
      target: {
        kind: 'new-session',
        title: 'Fresh',
        composition: { cwd: dir, model: 'claude-test', permissionMode: 'auto' },
      },
    })

    const patched = await app.request(
      `/automations/${created.id as string}`,
      jsonReq('PATCH', { action: { type: 'prompt', prompt: 'Updated' } }),
    )
    expect(patched.status).toBe(200)
    const patchedBody = (await patched.json()) as { automation: { action: unknown } }
    expect(patchedBody.automation.action).toMatchObject({
      prompt: 'Updated',
      target: { kind: 'new-session', title: 'Fresh' },
    })
  })

  it('enforces the JSON Content-Type gate and malformed JSON', async () => {
    const noType = await app.request('/automations', {
      method: 'POST',
      body: JSON.stringify(createBody()),
    })
    expect(noType.status).toBe(415)
    const malformed = await app.request('/automations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ nope',
    })
    expect(malformed.status).toBe(400)
    const arrayBody = await app.request('/automations', jsonReq('POST', [1, 2]))
    expect(arrayBody.status).toBe(400)
  })

  it('maps validation, not-found, conflict and disabled errors', async () => {
    const bad = await app.request('/automations', jsonReq('POST', { ...createBody(), name: '' }))
    expect(bad.status).toBe(400)

    const unknown = await app.request('/automations/aut_missing')
    expect(unknown.status).toBe(404)

    const id = (await createOne()).id as string
    // A live claim turns run-now into 409.
    await service['store'].mutate((records) => {
      const cur = records.get(id)!
      records.set(id, { ...cur, claim: { owner: 'other', run: 1, startedAt: clock, expiresAt: clock + 60_000 } })
    })
    const conflict = await app.request(`/automations/${id}/run`, { method: 'POST' })
    expect(conflict.status).toBe(409)

    enabled = false
    const disabled = await app.request('/automations', jsonReq('POST', createBody()))
    expect(disabled.status).toBe(403)
    expect(((await disabled.json()) as { error: string }).error).toBe(AUTOMATIONS_DISABLED_MESSAGE)
  })
})
