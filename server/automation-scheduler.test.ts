import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AutomationStore } from './automation-store.js'
import { AutomationService } from './automation-service.js'
import { AutomationScheduler } from './automation-scheduler.js'
import { __resetAutomationHubForTests, subscribeAutomations } from './automation-hub.js'
import { HttpError } from './errors.js'

const T0 = Date.UTC(2026, 11, 21, 1, 0)
const tick = () => new Promise((r) => setTimeout(r, 20))

async function waitUntil(fn: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('AutomationScheduler', () => {
  let dir: string
  let clock: number

  beforeEach(async () => {
    clock = T0
    dir = await mkdtemp(join(tmpdir(), 'crw-auto-sched-'))
    __resetAutomationHubForTests()
  })

  afterEach(async () => {
    __resetAutomationHubForTests()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  it('publishes the snapshot on start and fires a due automation on its tick', async () => {
    const sends: string[] = []
    const host = {
      get: () => ({ id: 'ses_1', cwd: dir }),
      isSessionLive: () => true,
      isSessionHeldElsewhere: () => false,
      isPromptPending: () => false,
      async resume() {},
      async send(_id: string, text: string) {
        sends.push(text)
        return { uuid: 'msg-1' }
      },
    }
    const store = new AutomationStore({ stateDir: dir })
    await store.load()
    const service = new AutomationService({
      store,
      sm: host as never,
      owner: 'host-a',
      now: () => clock,
    })
    const view = await service.create({
      name: 'Tick',
      cwd: dir,
      creatorSessionId: 'ses_1',
      trigger: { type: 'every', every: '10 minutes' },
      action: { type: 'prompt', prompt: 'ping' },
    })
    const scheduler = new AutomationScheduler({ service, tickMs: 15, syncMs: 50, now: () => clock })
    const sub = subscribeAutomations()
    scheduler.start()
    expect(sub.snapshot?.automations.map((a) => a.id)).toEqual([view.id])

    await tick()
    expect(sends).toEqual([])

    clock = T0 + 600_000
    await waitUntil(() => sends.length > 0)
    await waitUntil(() => service.get(view.id).runCount === 1)
    expect(sends).toEqual(['ping'])
    expect(service.get(view.id).runCount).toBe(1)

    scheduler.stop()
    sub.unsubscribe()
  })

  it('adopts a peer host write on the sync cadence', async () => {
    const hostA = {
      get: () => ({ id: 'ses_1', cwd: dir }),
      isSessionLive: () => true,
      isSessionHeldElsewhere: () => false,
      isPromptPending: () => false,
      async resume() {},
      async send() {
        return { uuid: 'msg' }
      },
    }
    const storeA = new AutomationStore({ stateDir: dir })
    await storeA.load()
    const serviceA = new AutomationService({ store: storeA, sm: hostA as never, owner: 'host-a', now: () => clock })
    const storeB = new AutomationStore({ stateDir: dir })
    await storeB.load()
    const serviceB = new AutomationService({ store: storeB, sm: hostA as never, owner: 'host-b', now: () => clock })
    await serviceB.create({
      name: 'From B',
      cwd: dir,
      creatorSessionId: 'ses_1',
      trigger: { type: 'every', every: '10 minutes' },
      action: { type: 'prompt', prompt: 'from-b' },
    })
    expect(serviceA.snapshot().automations).toEqual([])

    const scheduler = new AutomationScheduler({ service: serviceA, tickMs: 15, syncMs: 30, now: () => clock })
    scheduler.start()
    clock = T0 + 1_000
    await waitUntil(() => serviceA.snapshot().automations.length === 1)
    expect(serviceA.snapshot().automations.map((a) => a.name)).toEqual(['From B'])
    scheduler.stop()
  })

  it('a missing session precondition still surfaces through the store pause path (sanity)', async () => {
    // Guard against accidental behavior drift: HttpError 404 from the host is
    // classified as a missing target by the service, not a scheduler crash.
    const host = {
      get: () => {
        throw new HttpError(404, 'nope')
      },
      isSessionLive: () => false,
      isSessionHeldElsewhere: () => false,
      isPromptPending: () => false,
      async resume() {},
      async send() {
        return { uuid: 'x' }
      },
    }
    const store = new AutomationStore({ stateDir: dir })
    await store.load()
    const service = new AutomationService({ store, sm: host as never, owner: 'a', now: () => clock })
    // Create validates the target, so seed the record directly.
    await store.mutate((records) => {
      records.set('aut_x', {
        id: 'aut_x',
        name: 'Missing target',
        createdAt: T0,
        updatedAt: T0,
        cwd: dir,
        trigger: { type: 'every', every: '10 minutes' },
        tz: 'UTC',
        action: { type: 'prompt', prompt: 'p', target: { kind: 'session', sessionId: 'ses_gone' } },
        status: 'active',
        nextDueAt: T0,
        runCount: 0,
      })
    })
    await service.refreshFromDisk()
    await service.tick(T0)
    expect(service.get('aut_x').status).toBe('paused')
  })
})
