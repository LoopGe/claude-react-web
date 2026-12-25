import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AutomationStore } from './automation-store.js'
import {
  AutomationService,
  AUTOMATIONS_DISABLED_MESSAGE,
  UNKNOWN_EXECUTION_GRACE_MS,
} from './automation-service.js'
import type { AutomationCreateSessionInput } from './automation-runner.js'
import {
  CLAIM_LEASE_MS,
  DISABLED_RETRY_MS,
  FAILED_RETRY_MS,
  claimScheduled,
} from './automation-lifecycle.js'
import { __resetAutomationHubForTests, subscribeAutomations } from './automation-hub.js'
import { HttpError } from './errors.js'
import { sameCwd } from './cwd-equality.js'
import { automationRunCursor } from '../shared/automation.js'

const T0 = Date.UTC(2026, 11, 21, 1, 0)

interface FakeSession {
  id: string
  cwd?: string
  terminated?: boolean
  canRetryResume?: boolean
}

class FakeHost {
  sessions = new Map<string, FakeSession>()
  live = new Set<string>()
  heldElsewhere = new Set<string>()
  pending = new Set<string>()
  sends: Array<{
    sessionId: string
    text: string
    clientOperationId?: string
    origin?: { kind: 'automation'; automationId: string; name: string; run: number }
  }> = []
  resumes: string[] = []
  sendError: (() => never) | null = null
  created: Array<{ id: string; input: AutomationCreateSessionInput }> = []
  createError: (() => never) | null = null

  addSession(s: FakeSession): void {
    this.sessions.set(s.id, s)
  }
  async createSession(input: AutomationCreateSessionInput): Promise<{ id: string }> {
    if (this.createError) this.createError()
    const id = `ses_new_${this.created.length + 1}`
    this.created.push({ id, input })
    this.addSession({ id, cwd: input.composition.cwd })
    this.live.add(id)
    return { id }
  }
  get(sessionId: string): FakeSession {
    const s = this.sessions.get(sessionId)
    if (!s) throw new HttpError(404, `session ${sessionId} not found`)
    return s
  }
  isSessionLive(sessionId: string): boolean {
    return this.live.has(sessionId)
  }
  isSessionHeldElsewhere(sessionId: string): boolean {
    return this.heldElsewhere.has(sessionId)
  }
  isPromptPending(sessionId: string, uuid: string): boolean {
    return this.live.has(sessionId) && this.pending.has(`${sessionId}:${uuid}`)
  }
  async resume(sessionId: string): Promise<void> {
    this.resumes.push(sessionId)
    this.get(sessionId)
    this.live.add(sessionId)
  }
  async send(
    sessionId: string,
    text: string,
    clientOperationId?: string,
    _skillMentions?: undefined,
    origin?: { kind: 'automation'; automationId: string; name: string; run: number },
  ): Promise<{ uuid: string }> {
    if (this.sendError) this.sendError()
    this.get(sessionId)
    if (!this.live.has(sessionId)) throw new HttpError(409, 'session is dormant')
    const uuid = `msg-${this.sends.length + 1}`
    this.sends.push({ sessionId, text, clientOperationId, origin })
    return { uuid }
  }
}

let dir = ''
let clock = T0
let enabled = true
let host: FakeHost
let store: AutomationStore
let service: AutomationService

const baseInput = () => ({
  name: 'Daily check',
  cwd: '/repo',
  creatorSessionId: undefined as string | undefined,
  trigger: { type: 'every' as const, every: '10 minutes' },
  action: { type: 'prompt' as const, prompt: 'Run the checks' },
})

async function makeService(opts: {
  owner?: string
  store?: AutomationStore
  retryEnabled?: () => boolean
  agentStore?: ConstructorParameters<typeof AutomationService>[0]['agentStore']
  presetResolver?: ConstructorParameters<typeof AutomationService>[0]['presetResolver']
  presetStore?: ConstructorParameters<typeof AutomationService>[0]['presetStore']
} = {}) {
  const st = opts.store ?? store
  await st.load()
  return new AutomationService({
    store: st,
    sm: host as unknown as ConstructorParameters<typeof AutomationService>[0]['sm'],
    owner: opts.owner ?? 'host-a',
    now: () => clock,
    enabled: opts.retryEnabled ?? (() => enabled),
    ...(opts.agentStore !== undefined ? { agentStore: opts.agentStore } : {}),
    ...(opts.presetResolver !== undefined ? { presetResolver: opts.presetResolver } : {}),
    ...(opts.presetStore !== undefined ? { presetStore: opts.presetStore } : {}),
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'crw-automation-'))
  clock = T0
  enabled = true
  host = new FakeHost()
  host.addSession({ id: 'ses_1', cwd: dir })
  host.live.add('ses_1')
  store = new AutomationStore({ stateDir: dir })
  await store.load()
  service = await makeService()
  __resetAutomationHubForTests()
})

afterEach(async () => {
  __resetAutomationHubForTests()
  await rm(dir, { recursive: true, force: true })
})

const createInput = (overrides: Record<string, unknown> = {}) => ({
  ...baseInput(),
  cwd: dir,
  creatorSessionId: 'ses_1',
  ...overrides,
})

describe('create validation', () => {
  it('defaults cwd and target from the creating session and persists', async () => {
    const view = await service.create({
      name: '  Morning ',
      trigger: { type: 'every', every: '10 minutes' },
      action: { type: 'prompt', prompt: 'Check tests' },
      creatorSessionId: 'ses_1',
    })
    expect(view.name).toBe('Morning')
    expect(view.cwd).toBe(dir)
    expect(view.tz.length).toBeGreaterThan(0)
    expect(view.status).toBe('active')
    expect(view.nextDueAt).toBe(T0 + 600_000)
    expect(view.action.target).toEqual({ kind: 'session', sessionId: 'ses_1' })
    expect((await service.list()).map((a) => a.id)).toEqual([view.id])
    const raw = JSON.parse(await readFile(join(dir, 'automations.json'), 'utf8'))
    expect(raw.version).toBe(1)
    expect(raw.automations).toHaveLength(1)
  })

  it('rejects invalid inputs with 400', async () => {
    await expect(service.create(createInput({ name: '   ' }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(createInput({ trigger: { type: 'every', every: '30 seconds' } }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(createInput({ trigger: { type: 'cron', cron: 'bad' } }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(createInput({ trigger: { type: 'at', at: '2000-01-01T00:00', tz: 'UTC' } }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(createInput({ trigger: { type: 'every', every: '5 minutes', tz: 'Mars/Phobos' } }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(createInput({ action: { type: 'prompt', prompt: 'x'.repeat(33 * 1024) } }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(createInput({ action: { type: 'prompt', prompt: '' } }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(createInput({ expires: 'in 1 minute' }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(createInput({ maxRuns: 0 }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(createInput({ cwd: 'relative/path' }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(createInput({ cwd: join(dir, 'missing') }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(createInput({ creatorSessionId: 'ses_missing' }))).rejects.toMatchObject({ status: 400 })
    expect(await service.list()).toHaveLength(0)
  })

  it('rejects a target session from another workspace', async () => {
    host.addSession({ id: 'ses_2', cwd: dir + '-other' })
    await expect(
      service.create(createInput({ action: { type: 'prompt', prompt: 'x', target: { kind: 'session', sessionId: 'ses_2' } } })),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('requires cwd when there is no creating session', async () => {
    await expect(service.create({ ...baseInput(), cwd: undefined } as never)).rejects.toMatchObject({ status: 400 })
  })

  it('refuses mutations while disabled', async () => {
    enabled = false
    await expect(service.create(createInput())).rejects.toMatchObject({
      status: 403,
      message: AUTOMATIONS_DISABLED_MESSAGE,
    })
  })
})

describe('new-session targets', () => {
  it('validates and normalizes a composition snapshot, defaulting cwd from it without a creator', async () => {
    const view = await service.create({
      name: 'Fresh',
      trigger: { type: 'every', every: '10 minutes' },
      action: {
        type: 'prompt',
        prompt: 'Run',
        target: {
          kind: 'new-session',
          title: '  Nightly  ',
          composition: {
            cwd: dir,
            model: 'claude-test',
            permissionMode: 'bypassPermissions',
            effortLevel: 'high',
            thinking: { type: 'adaptive' },
            betas: ['beta-x'],
            fastMode: true,
            taskBudget: { total: 1000.4 },
            additionalDirectories: ['.'],
            pluginSettings: { 'memory.claude-react-web': { autoMemoryEnabled: true } },
            mcpServerNames: ['github'],
            enabledPlugins: [],
            firstPartyTools: { apptools: true, 'skills-tools': false },
          },
        },
      },
    })
    expect(view.cwd).toBe(dir)
    expect(view.action.target).toEqual({
      kind: 'new-session',
      title: 'Nightly',
      composition: {
        cwd: dir,
        model: 'claude-test',
        permissionMode: 'bypassPermissions',
        effortLevel: 'high',
        thinking: { type: 'adaptive' },
        betas: ['beta-x'],
        fastMode: true,
        taskBudget: { total: 1000 },
        additionalDirectories: [dir],
        pluginSettings: { 'memory.claude-react-web': { autoMemoryEnabled: true } },
        mcpServerNames: ['github'],
        enabledPlugins: [],
        firstPartyTools: { 'git-tools': true, 'skills-tools': false },
      },
    })
  })

  it('rejects malformed compositions with 400', async () => {
    const target = (composition: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      createInput({
        action: {
          type: 'prompt',
          prompt: 'x',
          target: { kind: 'new-session', composition, ...extra },
        },
      })
    await expect(service.create(target({ cwd: 'relative' }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(target({ cwd: join(dir, 'missing') }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(target({ cwd: dir, extraField: 1 }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(target({ cwd: dir, permissionMode: 'plan' }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(target({ cwd: dir, effortLevel: 'bad/id' }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(target({ cwd: dir, thinking: { type: 'weird' } }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(target({ cwd: dir, taskBudget: { total: 0 } }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(target({ cwd: dir, pluginSettings: { bogus: true } }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(target({ cwd: dir, pluginSettings: { p: { flag: 1 } } }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(target({ cwd: dir, firstPartyTools: { a: 'yes' } }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(target({ cwd: dir, betas: 'x' }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(target({ cwd: dir }, { title: 'x'.repeat(201) }))).rejects.toMatchObject({ status: 400 })
    await expect(service.create(target({ cwd: dir, agent: 'ghost' }))).rejects.toMatchObject({ status: 400 })

    const other = await mkdtemp(join(tmpdir(), 'crw-automation-other-'))
    try {
      await expect(service.create(target({ cwd: other }))).rejects.toMatchObject({ status: 400 })
    } finally {
      await rm(other, { recursive: true, force: true })
    }
    expect(await service.list()).toHaveLength(0)
  })

  it('resolves a preset into a stored snapshot and keeps it when only the title/prompt changes later', async () => {
    let resolverAvailable = true
    const agentStore = {
      get: (name: string) => (name === 'reviewer' ? { enabled: true } : undefined),
      has: (name: string) => name === 'reviewer',
    }
    const presetResolver = {
      resolve: (name: string) => {
        if (!resolverAvailable || name !== 'reviewer') {
          return { ok: false as const, reason: 'not-found' as const, diagnostics: [] }
        }
        return {
          ok: true as const,
          preset: {
            name: 'reviewer',
            definition: { name: 'reviewer' } as never,
            session: {
              enabledMcpServers: ['github'],
              firstPartyTools: { 'git-tools': true },
              thinking: { type: 'adaptive' },
            },
            diagnostics: [],
          },
        }
      },
    }
    const presetStore = { getPreset: (name: string) => (name === 'reviewer' ? { hash: 'rev-1' } : undefined) }
    const svc = await makeService({
      agentStore,
      presetResolver: presetResolver as never,
      presetStore: presetStore as never,
    })
    const view = await svc.create(
      createInput({
        action: {
          type: 'prompt',
          prompt: 'x',
          target: { kind: 'new-session', composition: { cwd: dir, preset: 'reviewer' } },
        },
      }),
    )
    if (view.action.target.kind !== 'new-session') throw new Error('expected a new-session target')
    expect(view.action.target).toMatchObject({
      kind: 'new-session',
      composition: {
        cwd: dir,
        preset: 'reviewer',
        presetRevision: 'rev-1',
        agent: 'reviewer',
        mcpServerNames: ['github'],
        thinking: { type: 'adaptive' },
        firstPartyTools: { 'git-tools': true },
      },
    })

    // Even if the preset disappears later, a title/prompt edit that resends
    // the stored composition keeps the snapshot without re-resolving.
    resolverAvailable = false
    const retitled = await svc.update(view.id, {
      name: 'Renamed',
      action: {
        type: 'prompt',
        prompt: 'y',
        target: { kind: 'new-session', title: 'Slice', composition: view.action.target.composition },
      },
    })
    expect(retitled.action.target).toEqual({
      kind: 'new-session',
      title: 'Slice',
      composition: view.action.target.composition,
    })

    await expect(
      svc.update(view.id, {
        action: {
          type: 'prompt',
          prompt: 'z',
          target: { kind: 'new-session', composition: { cwd: dir, preset: 'reviewer', model: 'other' } },
        },
      }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('update without an action target keeps the stored new-session target', async () => {
    const view = await service.create(
      createInput({
        action: { type: 'prompt', prompt: 'first', target: { kind: 'new-session', composition: { cwd: dir } } },
      }),
    )
    const updated = await service.update(view.id, { action: { type: 'prompt', prompt: 'second' } })
    expect(updated.action).toEqual({
      type: 'prompt',
      prompt: 'second',
      target: { kind: 'new-session', composition: { cwd: dir } },
    })
  })
})

describe('lifecycle operations', () => {
  it('pause / resume keep the due slot and refuse runNow while paused', async () => {
    const view = await service.create(createInput())
    const paused = await service.pause(view.id)
    expect(paused.status).toBe('paused')
    await expect(service.runNow(view.id)).rejects.toMatchObject({ status: 400 })
    const resumed = await service.resume(view.id)
    expect(resumed.status).toBe('active')
    expect(resumed.nextDueAt).toBe(T0 + 600_000)
  })

  it('update omits fields, replaces triggers, keeps paused and reactivates done', async () => {
    const view = await service.create(createInput())
    const renamed = await service.update(view.id, { name: 'Renamed' })
    expect(renamed.name).toBe('Renamed')
    expect(renamed.nextDueAt).toBe(view.nextDueAt)
    expect(renamed.trigger).toEqual(view.trigger)

    const retriggered = await service.update(view.id, { trigger: { type: 'every', every: '1 hour' } })
    expect(retriggered.nextDueAt).toBe(T0 + 3_600_000)
    expect(retriggered.status).toBe('active')

    await service.pause(view.id)
    const retriggeredPaused = await service.update(view.id, { trigger: { type: 'every', every: '2 hours' } })
    expect(retriggeredPaused.status).toBe('paused')
    expect(retriggeredPaused.nextDueAt).toBe(T0 + 7_200_000)
    await service.resume(view.id)

    const withExpiry = await service.update(view.id, { expires: 'in 3 hours' })
    expect(withExpiry.expiresAt).toBe(T0 + 3 * 3_600_000)
    const removedExpiry = await service.update(view.id, { expires: false })
    expect(removedExpiry.expiresAt).toBeUndefined()

    // Done record reactivates on a new trigger.
    clock = T0 + 10 * 3_600_000
    await service.update(view.id, { trigger: { type: 'at', at: 'in 5 minutes' } })
    await service.runNow(view.id)
    expect(service.get(view.id).status).toBe('active') // manual run does not consume the at slot
    // Simulate a completed scheduled at run.
    await store.mutate((records) => {
      const r = records.get(view.id)!
      records.set(view.id, { ...r, status: 'done', nextDueAt: undefined, runCount: r.runCount + 1 })
    })
    const reactivated = await service.update(view.id, { trigger: { type: 'every', every: '5 minutes' } })
    expect(reactivated.status).toBe('active')
    expect(reactivated.nextDueAt).toBe(clock + 300_000)
  })

  it('update keeps the current target when the action omits one', async () => {
    host.addSession({ id: 'ses_2', cwd: dir })
    const view = await service.create(
      createInput({ action: { type: 'prompt', prompt: 'first', target: { kind: 'session', sessionId: 'ses_2' } } }),
    )
    const updated = await service.update(view.id, { action: { type: 'prompt', prompt: 'second' } })
    expect(updated.action).toEqual({
      type: 'prompt',
      prompt: 'second',
      target: { kind: 'session', sessionId: 'ses_2' },
    })
  })

  it('rejects an expiry that lands before the next run', async () => {
    const view = await service.create(createInput())
    await expect(service.update(view.id, { expires: 'in 5 minutes' })).rejects.toMatchObject({ status: 400 })
  })

  it('remove deletes and 404s afterwards', async () => {
    const view = await service.create(createInput())
    await service.remove(view.id)
    expect(() => service.get(view.id)).toThrow(/not found/)
    await expect(service.remove(view.id)).rejects.toMatchObject({ status: 404 })
  })
})

describe('tick execution', () => {
  it('fires a due prompt run with the automation origin and idempotency key', async () => {
    const view = await service.create(createInput())
    const events: string[] = []
    const sub = subscribeAutomations()
    sub.snapshot?.automations.forEach(() => {})
    void (async () => {
      for await (const ev of sub.iterable) events.push(ev.kind === 'changed' ? ev.action : ev.kind)
    })()
    clock = T0 + 600_000
    await service.tick(clock)
    await new Promise((r) => setTimeout(r, 0))
    expect(host.sends).toHaveLength(1)
    expect(host.sends[0]).toMatchObject({
      sessionId: 'ses_1',
      text: 'Run the checks',
      clientOperationId: `automation:${view.id}:1`,
      origin: { kind: 'automation', automationId: view.id, name: 'Daily check', run: 1 },
    })
    const after = service.get(view.id)
    expect(after.runCount).toBe(1)
    expect(after.lastOutcome).toBe('fired')
    expect(after.lastOutput).toBe('Prompted session ses_1')
    expect(after.lastMessageUuid).toBe('msg-1')
    expect(after.nextDueAt).toBe(T0 + 1_200_000)
    expect(after.running).toBeUndefined()
    expect(events).toContain('upsert')
    sub.unsubscribe()
  })

  it('marks a late run and skips missed slots', async () => {
    const view = await service.create(createInput())
    clock = T0 + 600_000 + 5 * 60_000 // 5 minutes late
    await service.tick(clock)
    const after = service.get(view.id)
    expect(after.lastOutcome).toBe('late')
    expect(after.nextDueAt).toBe(T0 + 1_200_000)
    expect(host.sends).toHaveLength(1)
  })

  it('resumes a dormant session before sending', async () => {
    host.live.delete('ses_1')
    const view = await service.create(createInput())
    clock = T0 + 600_000
    await service.tick(clock)
    expect(host.resumes).toEqual(['ses_1'])
    expect(host.sends).toHaveLength(1)
    expect(service.get(view.id).lastOutcome).toBe('fired')
  })

  it('skips a slot whose target session is hosted elsewhere without burning it', async () => {
    host.live.delete('ses_1')
    host.heldElsewhere.add('ses_1')
    const view = await service.create(createInput())
    clock = T0 + 600_000
    await service.tick(clock)
    expect(host.sends).toHaveLength(0)
    expect(host.resumes).toEqual([])
    const after = service.get(view.id)
    expect(after.nextDueAt).toBe(T0 + 600_000)
    expect(after.runCount).toBe(0)
    expect(after.lastOutcome).toBeUndefined()
  })

  it('coalesces while the previous automation prompt is still pending', async () => {
    const viewed = await service.create(createInput())
    clock = T0 + 600_000
    await service.tick(clock)
    host.pending.add('ses_1:msg-1')
    clock = T0 + 1_200_000
    await service.tick(clock)
    expect(host.sends).toHaveLength(1)
    const after = service.get(viewed.id)
    expect(after.lastOutcome).toBe('skipped')
    expect(after.runCount).toBe(1)
    expect(after.nextDueAt).toBe(T0 + 1_800_000)
  })

  it('pauses when the target session is missing or terminated', async () => {
    host.addSession({ id: 'ses_t', cwd: dir, terminated: true })
    host.live.add('ses_t')
    const b = await service.create(
      createInput({ action: { type: 'prompt', prompt: 'x', target: { kind: 'session', sessionId: 'ses_t' } } }),
    )
    const a = await service.create(createInput())
    host.sessions.delete('ses_1')
    clock = T0 + 600_000
    await service.tick(clock)
    const afterA = service.get(a.id)
    expect(afterA.status).toBe('paused')
    expect(afterA.lastOutcome).toBe('failed')
    expect(afterA.lastOutput).toMatch(/no longer exists/)

    const afterB = service.get(b.id)
    expect(afterB.status).toBe('paused')
    expect(afterB.lastOutput).toMatch(/terminated/)
  })

  it('backs off a transient failure, keeps the slot, and retries with the same run id', async () => {
    const view = await service.create(createInput())
    host.sendError = () => {
      throw new Error('temporary network problem')
    }
    clock = T0 + 600_000
    await service.tick(clock)
    let after = service.get(view.id)
    expect(after.status).toBe('active')
    expect(after.retryAt).toBe(clock + FAILED_RETRY_MS)
    expect(after.nextDueAt).toBe(T0 + 600_000)
    expect(after.runCount).toBe(0)
    expect(after.lastOutcome).toBe('failed')
    expect(after.lastOutput).toContain('temporary network problem')

    host.sendError = null
    clock += 1000
    await service.tick(clock)
    expect(host.sends).toHaveLength(0) // still inside backoff

    clock = T0 + 600_000 + FAILED_RETRY_MS
    await service.tick(clock)
    expect(host.sends).toHaveLength(1)
    expect(host.sends[0].clientOperationId).toBe(`automation:${view.id}:1`)
    after = service.get(view.id)
    expect(after.runCount).toBe(1)
    expect(after.lastOutcome).toBe('late')
    expect(after.retryAt).toBeUndefined()
  })

  it('pauses when send fails with an unrecoverable 404', async () => {
    const view = await service.create(createInput())
    host.sendError = () => {
      throw new HttpError(404, 'gone')
    }
    clock = T0 + 600_000
    await service.tick(clock)
    const after = service.get(view.id)
    expect(after.status).toBe('paused')
    expect(after.lastOutput).toMatch(/unavailable/)
  })

  it('recovers an expired claim from a crashed host with the same run id', async () => {
    const view = await service.create(createInput())
    // Simulate a prior host claiming and crashing before settling.
    await store.mutate((records) => {
      const cur = records.get(view.id)!
      const claimed = claimScheduled(cur, 'dead-host', T0 + 600_000, CLAIM_LEASE_MS)!
      records.set(view.id, claimed.record)
    })
    clock = T0 + 600_000 + 1000
    await service.tick(clock)
    expect(host.sends).toHaveLength(0) // claim still live
    clock = T0 + 600_000 + CLAIM_LEASE_MS + 1
    await service.tick(clock)
    expect(host.sends).toHaveLength(1)
    expect(host.sends[0].clientOperationId).toBe(`automation:${view.id}:1`)
    expect(service.get(view.id).runCount).toBe(1)
    const history = store.get(view.id)!.history!
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      run: 1,
      attemptCount: 2,
      outcome: 'late',
      execution: 'dispatched',
    })
  })

  it('defers due records while disabled and catches up once re-enabled', async () => {
    const view = await service.create(createInput())
    enabled = false
    clock = T0 + 600_000
    await service.tick(clock)
    let after = service.get(view.id)
    expect(host.sends).toHaveLength(0)
    expect(after.retryAt).toBe(clock + DISABLED_RETRY_MS)
    expect(after.lastOutcome).toBe('disabled')
    expect(after.nextDueAt).toBe(T0 + 600_000)
    expect(after.runCount).toBe(0)

    enabled = true
    clock = T0 + 600_000 + DISABLED_RETRY_MS
    await service.tick(clock)
    expect(host.sends).toHaveLength(1)
    after = service.get(view.id)
    expect(after.lastOutcome).toBe('late')
    expect(after.runCount).toBe(1)
  })

  it('creates a new session per run and records it on the automation', async () => {
    const view = await service.create(
      createInput({
        action: {
          type: 'prompt',
          prompt: 'Hello fresh',
          target: { kind: 'new-session', title: 'Fresh', composition: { cwd: dir, model: 'claude-test' } },
        },
      }),
    )
    clock = T0 + 600_000
    await service.tick(clock)
    expect(host.created).toHaveLength(1)
    const created = host.created[0]
    expect(created.input).toEqual({ composition: { cwd: dir, model: 'claude-test' }, title: 'Fresh' })
    expect(host.sends).toHaveLength(1)
    expect(host.sends[0]).toMatchObject({
      sessionId: created.id,
      text: 'Hello fresh',
      clientOperationId: `automation:${view.id}:1`,
      origin: { kind: 'automation', automationId: view.id, name: 'Daily check', run: 1 },
    })
    const after = service.get(view.id)
    expect(after.runCount).toBe(1)
    expect(after.lastOutcome).toBe('fired')
    expect(after.lastSessionId).toBe(created.id)
    expect(after.lastSessionRun).toBe(1)
    expect(after.lastOutput).toContain(created.id)
  })

  it('checkpoints the created session before dispatch and a retry reuses it', async () => {
    const view = await service.create(
      createInput({
        action: { type: 'prompt', prompt: 'Hello', target: { kind: 'new-session', composition: { cwd: dir } } },
      }),
    )
    host.sendError = () => {
      throw new Error('temporary network problem')
    }
    clock = T0 + 600_000
    await service.tick(clock)
    expect(host.created).toHaveLength(1)
    let after = service.get(view.id)
    expect(after.status).toBe('active')
    expect(after.lastOutcome).toBe('failed')
    expect(after.lastSessionId).toBe(host.created[0].id)
    expect(after.lastSessionRun).toBe(1)
    expect(after.runCount).toBe(0)

    host.sendError = null
    clock = T0 + 600_000 + FAILED_RETRY_MS
    await service.tick(clock)
    expect(host.created).toHaveLength(1)
    expect(host.sends).toHaveLength(1)
    expect(host.sends[0].sessionId).toBe(host.created[0].id)
    after = service.get(view.id)
    expect(after.runCount).toBe(1)
    expect(after.lastOutcome).toBe('late')
    expect(after.lastSessionId).toBe(host.created[0].id)
  })

  it('pauses a new-session run when session creation is rejected as a precondition', async () => {
    const view = await service.create(
      createInput({
        action: { type: 'prompt', prompt: 'x', target: { kind: 'new-session', composition: { cwd: dir } } },
      }),
    )
    host.createError = () => {
      throw new HttpError(400, 'bad composition')
    }
    clock = T0 + 600_000
    await service.tick(clock)
    const after = service.get(view.id)
    expect(after.status).toBe('paused')
    expect(after.lastOutcome).toBe('failed')
    expect(after.lastOutput).toContain('Cannot start session')
  })

  it('pauses a new-session run when its workspace directory disappears', async () => {
    const work = await mkdtemp(join(dir, 'work-'))
    const view = await service.create(
      createInput({
        cwd: work,
        action: { type: 'prompt', prompt: 'x', target: { kind: 'new-session', composition: { cwd: work } } },
      }),
    )
    await rm(work, { recursive: true, force: true })
    clock = T0 + 600_000
    await service.tick(clock)
    const after = service.get(view.id)
    expect(after.status).toBe('paused')
    expect(after.lastOutput).toMatch(/workspace directory does not exist/i)
  })

  it('pauses a new-session run when the captured persona is no longer usable', async () => {
    let enabledNow = true
    const agentStore = {
      get: () => ({ enabled: enabledNow }),
      has: () => true,
    }
    const svc = await makeService({ agentStore })
    const view = await svc.create(
      createInput({
        action: {
          type: 'prompt',
          prompt: 'x',
          target: { kind: 'new-session', composition: { cwd: dir, agent: 'reviewer' } },
        },
      }),
    )
    enabledNow = false
    clock = T0 + 600_000
    await svc.tick(clock)
    expect(host.created).toHaveLength(0)
    const after = svc.get(view.id)
    expect(after.status).toBe('paused')
    expect(after.lastOutput).toMatch(/disabled/)
  })

  it('runs a slot that fell due before expiry inside the late grace, then ends done', async () => {
    const view = await service.create(createInput({ expires: new Date(T0 + 600_000 + 30_000).toISOString() }))
    clock = T0 + 600_000 + 31_000
    await service.tick(clock)
    expect(host.sends).toHaveLength(1)
    const after = service.get(view.id)
    expect(after.status).toBe('done')
    expect(after.lastOutcome).toBe('fired')
    expect(after.nextDueAt).toBeUndefined()
  })

  it('ends a record as expired once the grace passes', async () => {
    const view = await service.create(createInput({ expires: new Date(T0 + 600_000 + 30_000).toISOString() }))
    clock = T0 + 600_000 + 61_000
    await service.tick(clock)
    expect(host.sends).toHaveLength(0)
    const after = service.get(view.id)
    expect(after.status).toBe('done')
    expect(after.lastOutcome).toBe('expired')
    expect(after.nextDueAt).toBeUndefined()
  })

  it('runNow fires without consuming the slot and enforces state guards', async () => {
    const view = await service.create(createInput())
    const ran = await service.runNow(view.id)
    expect(host.sends).toHaveLength(1)
    expect(host.sends[0].clientOperationId).toBe(`automation:${view.id}:1`)
    expect(ran.runCount).toBe(1)
    expect(ran.nextDueAt).toBe(view.nextDueAt)
    expect(ran.status).toBe('active')

    await service.pause(view.id)
    await expect(service.runNow(view.id)).rejects.toMatchObject({ status: 400 })

    // A live claim blocks runNow with 409.
    await service.resume(view.id)
    await store.mutate((records) => {
      const cur = records.get(view.id)!
      records.set(view.id, {
        ...cur,
        claim: { owner: 'other', run: cur.runCount + 1, startedAt: clock, expiresAt: clock + 60_000 },
      })
    })
    await expect(service.runNow(view.id)).rejects.toMatchObject({ status: 409 })
  })

  it('maxRuns ends the automation after the configured number of runs', async () => {
    const view = await service.create(createInput({ maxRuns: 1 }))
    clock = T0 + 600_000
    await service.tick(clock)
    const after = service.get(view.id)
    expect(after.status).toBe('done')
    expect(after.nextDueAt).toBeUndefined()
    expect(after.runCount).toBe(1)
  })

  it('two hosts sharing the state dir claim a due slot only once', async () => {
    const view = await service.create(createInput())
    const storeB = new AutomationStore({ stateDir: dir })
    const hostB = new FakeHost()
    hostB.addSession({ id: 'ses_1', cwd: dir })
    hostB.live.add('ses_1')
    const serviceB = new AutomationService({
      store: storeB,
      sm: hostB as unknown as ConstructorParameters<typeof AutomationService>[0]['sm'],
      owner: 'host-b',
      now: () => clock,
      enabled: () => true,
    })
    await storeB.load()
    // Both stores must observe the created record from disk.
    await store.syncFromDisk()
    clock = T0 + 600_000
    await Promise.all([service.tick(clock), serviceB.tick(clock)])
    const total = host.sends.length + hostB.sends.length
    expect(total).toBe(1)
    await service.refreshFromDisk()
    expect(service.get(view.id).runCount).toBe(1)
  })
})

describe('run history telemetry', () => {
  it('records delivery metadata for scheduled and manual runs', async () => {
    const view = await service.create(
      createInput({ action: { type: 'prompt', prompt: 'Run   the checks' } }),
    )
    clock = T0 + 600_000
    await service.tick(clock)
    let history = store.get(view.id)!.history!
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      run: 1,
      trigger: 'scheduled',
      startedAt: T0 + 600_000,
      finishedAt: T0 + 600_000,
      attemptCount: 1,
      outcome: 'fired',
      execution: 'dispatched',
      sessionId: 'ses_1',
      messageUuid: 'msg-1',
      messagePreview: 'Run the checks',
      output: 'Prompted session ses_1',
      denialCount: 0,
    })

    await service.runNow(view.id)
    history = store.get(view.id)!.history!
    expect(history).toHaveLength(2)
    expect(history[1]).toMatchObject({
      run: 2,
      trigger: 'manual',
      outcome: 'fired',
      execution: 'dispatched',
    })
  })

  it('keeps a coalesced skip separate from the next delivered run', async () => {
    const view = await service.create(createInput())
    clock = T0 + 600_000
    await service.tick(clock)
    host.pending.add('ses_1:msg-1')
    clock = T0 + 1_200_000
    await service.tick(clock)
    let history = store.get(view.id)!.history!
    expect(history).toHaveLength(2)
    expect(history[1]).toMatchObject({
      run: 2,
      outcome: 'skipped',
      execution: 'not-started',
      reasonCode: 'coalesced',
      reason: 'Previous automation prompt is still pending in the session',
      denialCount: 0,
    })

    host.pending.clear()
    clock = T0 + 1_800_000
    await service.tick(clock)
    history = store.get(view.id)!.history!
    expect(history).toHaveLength(3)
    expect(history[2]).toMatchObject({
      run: 2,
      outcome: 'fired',
      execution: 'dispatched',
    })
  })

  it('increments attemptCount on retry and clears the transient failure once delivered', async () => {
    const view = await service.create(createInput())
    host.sendError = () => {
      throw new Error('temporary network problem')
    }
    clock = T0 + 600_000
    await service.tick(clock)
    let history = store.get(view.id)!.history!
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      run: 1,
      attemptCount: 1,
      outcome: 'failed',
      execution: 'not-started',
      reasonCode: 'transient-error',
      reason: expect.stringContaining('temporary network problem'),
    })

    host.sendError = null
    clock = T0 + 600_000 + FAILED_RETRY_MS
    await service.tick(clock)
    history = store.get(view.id)!.history!
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      run: 1,
      attemptCount: 2,
      outcome: 'late',
      execution: 'dispatched',
      messageUuid: 'msg-1',
    })
    expect(history[0].reasonCode).toBeUndefined()
  })

  it('records structured reasons for pre-claim pauses and expired runs', async () => {
    const missing = await service.create(createInput())
    host.sessions.delete('ses_1')
    clock = T0 + 600_000
    await service.tick(clock)
    expect(store.get(missing.id)!.history![0]).toMatchObject({
      outcome: 'failed',
      execution: 'not-started',
      reasonCode: 'target-missing',
    })

    host.addSession({ id: 'ses_exp', cwd: dir })
    const expiring = await service.create(
      createInput({
        creatorSessionId: undefined,
        action: { type: 'prompt', prompt: 'x', target: { kind: 'session', sessionId: 'ses_exp' } },
        expires: new Date(clock + 15 * 60_000).toISOString(),
      }),
    )
    // Jump past the 10-minute due slot and the 15-minute expiry plus the
    // 60-second late grace: no claim is taken, the slot expires as done.
    clock += 16 * 60_000
    await service.tick(clock)
    expect(store.get(expiring.id)!.history!.at(-1)).toMatchObject({
      run: 1,
      outcome: 'expired',
      execution: 'not-started',
      reasonCode: 'expired',
    })
  })

  it('records created session ids in history for new-session runs', async () => {
    const view = await service.create(
      createInput({
        action: { type: 'prompt', prompt: 'Fresh', target: { kind: 'new-session', composition: { cwd: dir } } },
      }),
    )
    clock = T0 + 600_000
    await service.tick(clock)
    const created = host.created[0]
    expect(store.get(view.id)!.history![0]).toMatchObject({
      run: 1,
      outcome: 'fired',
      execution: 'dispatched',
      sessionId: created.id,
      messageUuid: 'msg-1',
    })
  })

  it('merges a completed turn report with denials and ignores duplicate/stale reports', async () => {
    const view = await service.create(createInput())
    clock = T0 + 600_000
    await service.tick(clock)
    const denial = { kind: 'permission' as const, toolName: 'Bash', detail: 'denied', at: clock + 10 }
    await service.recordTurnReport({
      automationId: view.id,
      run: 1,
      sessionId: 'ses_1',
      status: 'completed',
      finishedAt: clock + 500,
      summary: 'Finished with warnings',
      denials: [denial],
      denialCount: 3,
    })
    let entry = store.get(view.id)!.history![0]
    expect(entry).toMatchObject({
      outcome: 'fired',
      execution: 'completed',
      finishedAt: clock + 500,
      turnSummary: 'Finished with warnings',
      denialCount: 3,
    })
    expect(entry.denials).toEqual([denial])

    // A duplicate/stale report for the same terminal turn must not downgrade it
    // or wipe its denials, and a report for another session must not match.
    await service.recordTurnReport({
      automationId: view.id,
      run: 1,
      sessionId: 'ses_1',
      status: 'failed',
      finishedAt: clock + 900,
      error: 'model failed',
      denials: [],
      denialCount: 0,
    })
    await service.recordTurnReport({
      automationId: view.id,
      run: 1,
      sessionId: 'ses_other',
      status: 'failed',
      finishedAt: clock + 950,
      error: 'wrong session',
      denials: [],
      denialCount: 0,
    })
    entry = store.get(view.id)!.history![0]
    expect(entry).toMatchObject({
      execution: 'completed',
      finishedAt: clock + 500,
      turnSummary: 'Finished with warnings',
      denialCount: 3,
    })
    expect(entry.errorCode).toBeUndefined()
    expect(entry.errorMessage).toBeUndefined()
  })

  it('merges a failed turn report into an open entry', async () => {
    const view = await service.create(createInput())
    clock = T0 + 600_000
    await service.tick(clock)
    await service.recordTurnReport({
      automationId: view.id,
      run: 1,
      sessionId: 'ses_1',
      status: 'failed',
      finishedAt: clock + 900,
      error: 'model failed',
      denials: [],
      denialCount: 0,
    })
    const entry = store.get(view.id)!.history![0]
    expect(entry).toMatchObject({
      execution: 'failed',
      errorCode: 'turn-failed',
      errorMessage: 'model failed',
      finishedAt: clock + 900,
    })
  })

  it('marks dispatched executions unknown after the grace period when not live/held, never when held elsewhere', async () => {
    const view = await service.create(createInput())
    clock = T0 + 600_000
    await service.tick(clock)
    host.live.delete('ses_1')
    host.heldElsewhere.add('ses_1')
    await service.tick(clock + UNKNOWN_EXECUTION_GRACE_MS + 1)
    expect(store.get(view.id)!.history![0].execution).toBe('dispatched')

    // A tick inside the grace window leaves it alone even though the local
    // session index no longer sees it (cross-host sync lag).
    host.heldElsewhere.delete('ses_1')
    await service.tick(clock + 2)
    expect(store.get(view.id)!.history![0].execution).toBe('dispatched')

    clock = T0 + 600_000 + UNKNOWN_EXECUTION_GRACE_MS + 2
    await service.tick(clock)
    expect(store.get(view.id)!.history![0]).toMatchObject({
      execution: 'unknown',
      errorCode: 'unknown',
      finishedAt: clock,
    })
  })

  it('exposes execution summary on the view and serves run history newest-first with cursor/limit', async () => {
    const view = await service.create(createInput())
    clock = T0 + 600_000
    await service.tick(clock)
    expect(service.get(view.id)).toMatchObject({
      lastExecutionStatus: 'dispatched',
      lastDenialCount: 0,
    })
    expect('history' in service.get(view.id)).toBe(false)

    clock += 1000
    await service.recordTurnReport({
      automationId: view.id,
      run: 1,
      sessionId: 'ses_1',
      status: 'completed',
      finishedAt: clock,
      denials: [{ kind: 'permission', toolName: 'Bash', at: clock }],
      denialCount: 2,
    })
    expect(service.get(view.id)).toMatchObject({
      lastExecutionStatus: 'completed',
      lastDenialCount: 2,
    })

    await service.runNow(view.id)
    const runs = service.listRuns(view.id)
    expect(runs.map((r) => r.run)).toEqual([2, 1])
    expect(runs[0]).toMatchObject({ trigger: 'manual', run: 2 })
    expect(runs[1]).toMatchObject({ run: 1, execution: 'completed', denialCount: 2 })

    const limited = service.listRuns(view.id, { limit: 1 })
    expect(limited.map((r) => r.run)).toEqual([2])
    const older = service.listRuns(view.id, { before: automationRunCursor(runs[0]) })
    expect(older.map((r) => r.run)).toEqual([1])
    expect(() => service.listRuns(view.id, { before: '2' })).toThrow(/cursor/)

    const one = service.getRun(view.id, 1)
    expect(one).toMatchObject({ run: 1, outcome: 'fired', execution: 'completed' })
    expect(service.getRun(view.id, 99)).toBeUndefined()
    // Returned records are defensive copies.
    one!.denials.push({ kind: 'question', at: 1 })
    expect(store.get(view.id)!.history!.find((r) => r.run === 1)!.denials).toHaveLength(1)
    expect(() => service.listRuns('aut_missing')).toThrow(/not found/)
  })

  it('paginates duplicate run numbers without gaps and disambiguates detail by startedAt', async () => {
    const view = await service.create(createInput())
    const skippedAt = T0 + 600_000 - 1000
    const actualAt = T0 + 600_000
    await store.mutate((records) => {
      const rec = records.get(view.id)!
      records.set(view.id, {
        ...rec,
        history: [
          {
            run: 1,
            trigger: 'scheduled',
            startedAt: skippedAt,
            finishedAt: skippedAt,
            attemptCount: 1,
            outcome: 'skipped',
            execution: 'not-started',
            reasonCode: 'coalesced',
            denials: [],
            denialCount: 0,
          },
          {
            run: 1,
            trigger: 'scheduled',
            startedAt: actualAt,
            finishedAt: actualAt,
            attemptCount: 1,
            outcome: 'fired',
            execution: 'dispatched',
            sessionId: 'ses_1',
            denials: [],
            denialCount: 0,
          },
        ],
      })
    })
    const page1 = service.listRuns(view.id, { limit: 1 })
    expect(page1.map((r) => r.startedAt)).toEqual([actualAt])
    const page2 = service.listRuns(view.id, { limit: 1, before: automationRunCursor(page1[0]) })
    expect(page2.map((r) => r.startedAt)).toEqual([skippedAt])
    expect(service.getRun(view.id, 1)?.startedAt).toBe(actualAt)
    expect(service.getRun(view.id, 1, skippedAt)?.outcome).toBe('skipped')
  })

  it('emits run-updated only when history changes and names the changed run', async () => {
    const events: Array<{ automationId: string; run: number; now: number }> = []
    const sub = subscribeAutomations()
    void (async () => {
      for await (const ev of sub.iterable) {
        if (ev.kind === 'run-updated') {
          events.push({ automationId: ev.automationId, run: ev.run, now: ev.now })
        }
      }
    })()
    const view = await service.create(createInput())
    await service.update(view.id, { name: 'Renamed' })
    await service.pause(view.id)
    await service.resume(view.id)
    await new Promise((r) => setTimeout(r, 0))
    expect(events).toEqual([])

    clock = T0 + 600_000
    await service.tick(clock)
    await new Promise((r) => setTimeout(r, 0))
    expect(events.length).toBeGreaterThan(0)
    expect(events.every((e) => e.automationId === view.id && e.run === 1 && e.now === clock)).toBe(true)

    // A late report updating an older entry names that entry's run, not the last.
    clock += 1000
    await service.runNow(view.id)
    await new Promise((r) => setTimeout(r, 0))
    events.length = 0
    clock += 1000
    await service.recordTurnReport({
      automationId: view.id,
      run: 1,
      sessionId: 'ses_1',
      status: 'completed',
      finishedAt: clock,
      denials: [],
      denialCount: 0,
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(events).toEqual([{ automationId: view.id, run: 1, now: clock }])
    sub.unsubscribe()
  })

  it('publishes run-updated when a peer host writes history', async () => {
    const view = await service.create(createInput())
    const peer = new AutomationStore({ stateDir: dir })
    await peer.load()
    await peer.mutate((records) => {
      const rec = records.get(view.id)!
      records.set(view.id, {
        ...rec,
        history: [
          {
            run: 1,
            trigger: 'scheduled',
            startedAt: T0,
            finishedAt: T0,
            attemptCount: 1,
            outcome: 'failed',
            execution: 'not-started',
            reasonCode: 'transient-error',
            denials: [],
            denialCount: 0,
          },
        ],
      })
    })
    const events: Array<{ automationId: string; run: number }> = []
    const sub = subscribeAutomations()
    void (async () => {
      for await (const ev of sub.iterable) {
        if (ev.kind === 'run-updated') events.push({ automationId: ev.automationId, run: ev.run })
      }
    })()
    expect(await service.refreshFromDisk()).toBe(true)
    await new Promise((r) => setTimeout(r, 0))
    expect(events).toEqual([{ automationId: view.id, run: 1 }])
    sub.unsubscribe()
  })
})

describe('store resilience', () => {
  it('skips a malformed record instead of failing the whole store', async () => {
    const good = await service.create(createInput())
    const raw = JSON.parse(await readFile(join(dir, 'automations.json'), 'utf8'))
    raw.automations.push({ id: 'aut_bad', name: 'broken' })
    await writeFile(join(dir, 'automations.json'), JSON.stringify(raw), 'utf8')
    const fresh = new AutomationStore({ stateDir: dir })
    const loaded = await fresh.load()
    expect(loaded.map((r) => r.id)).toEqual([good.id])
  })

  it('recovers an unreadable file as empty without throwing', async () => {
    await writeFile(join(dir, 'automations.json'), '{ not json', 'utf8')
    const fresh = new AutomationStore({ stateDir: dir })
    expect(await fresh.load()).toEqual([])
  })

  it('sameCwd treats the exact path as equal', async () => {
    expect(await sameCwd(dir, dir)).toBe(true)
  })
})
