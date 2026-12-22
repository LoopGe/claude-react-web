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

  it('serves bounded run history and one run by number', async () => {
    const created = await createOne()
    const id = created.id as string
    const ran = await app.request(`/automations/${id}/run`, { method: 'POST' })
    expect(ran.status).toBe(200)
    await service.recordTurnReport({
      automationId: id,
      run: 1,
      sessionId: 'ses_1',
      status: 'completed',
      finishedAt: clock + 500,
      summary: 'ok',
      denials: [],
      denialCount: 0,
    })

    const list = await app.request(`/automations/${id}/runs?limit=5`)
    expect(list.status).toBe(200)
    const listBody = (await list.json()) as {
      runs: Array<{ run: number; startedAt: number; outcome?: string; execution: string; turnSummary?: string }>
    }
    expect(listBody.runs).toHaveLength(1)
    expect(listBody.runs[0]).toMatchObject({
      run: 1,
      outcome: 'fired',
      execution: 'completed',
      turnSummary: 'ok',
    })
    const cursor = `${listBody.runs[0].startedAt}:${listBody.runs[0].run}`

    const beforeEarlier = await app.request(`/automations/${id}/runs?before=0:1`)
    expect(beforeEarlier.status).toBe(200)
    expect(((await beforeEarlier.json()) as { runs: unknown[] }).runs).toEqual([])

    const beforeSame = await app.request(
      `/automations/${id}/runs?before=${encodeURIComponent(cursor)}`,
    )
    expect(beforeSame.status).toBe(200)
    expect(((await beforeSame.json()) as { runs: unknown[] }).runs).toEqual([])

    const one = await app.request(`/automations/${id}/runs/1`)
    expect(one.status).toBe(200)
    expect(((await one.json()) as { run: { run: number } }).run.run).toBe(1)

    const oneByStartedAt = await app.request(
      `/automations/${id}/runs/1?startedAt=${listBody.runs[0].startedAt}`,
    )
    expect(oneByStartedAt.status).toBe(200)

    const missingRun = await app.request(`/automations/${id}/runs/99`)
    expect(missingRun.status).toBe(404)
    const missingAutomation = await app.request('/automations/aut_missing/runs')
    expect(missingAutomation.status).toBe(404)

    expect((await app.request(`/automations/${id}/runs?limit=0`)).status).toBe(400)
    expect((await app.request(`/automations/${id}/runs?limit=21`)).status).toBe(400)
    expect((await app.request(`/automations/${id}/runs?limit=abc`)).status).toBe(400)
    expect((await app.request(`/automations/${id}/runs?before=1`)).status).toBe(400)
    expect((await app.request(`/automations/${id}/runs?before=abc`)).status).toBe(400)
    expect((await app.request(`/automations/${id}/runs?before=abc:1`)).status).toBe(400)
    expect((await app.request(`/automations/${id}/runs/abc`)).status).toBe(400)
    expect((await app.request(`/automations/${id}/runs/1?startedAt=abc`)).status).toBe(400)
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
