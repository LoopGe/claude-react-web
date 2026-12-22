import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AutomationPreconditionError,
  executePromptRun,
  type AutomationCreateSessionInput,
  type AutomationRunnerHost,
} from './automation-runner.js'
import type { AutomationPromptTarget, AutomationRecord } from '../shared/automation.js'
import type { AutomationRun } from './automation-lifecycle.js'
import { HttpError } from './errors.js'

const T0 = Date.UTC(2026, 11, 21, 1, 0)

class FakeRunnerHost implements AutomationRunnerHost {
  sessions = new Map<string, { id: string; cwd?: string; terminated?: boolean; canRetryResume?: boolean }>()
  live = new Set<string>()
  heldElsewhere = new Set<string>()
  events: string[] = []
  sends: Array<{ sessionId: string; text: string; clientOperationId?: string; origin?: unknown }> = []
  created: Array<{ id: string; input: AutomationCreateSessionInput }> = []
  createdCount = 0
  createError: (() => never) | null = null
  sendError: (() => never) | null = null
  resumeError: (() => never) | null = null

  addSession(session: { id: string; cwd?: string; terminated?: boolean; canRetryResume?: boolean }, live = false): void {
    this.sessions.set(session.id, session)
    if (live) this.live.add(session.id)
  }
  get(sessionId: string) {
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
  isPromptPending(): boolean {
    return false
  }
  async resume(sessionId: string): Promise<void> {
    this.events.push(`resume:${sessionId}`)
    if (this.resumeError) this.resumeError()
    this.get(sessionId)
    this.live.add(sessionId)
  }
  async send(
    sessionId: string,
    text: string,
    clientOperationId?: string,
    _skillMentions?: undefined,
    origin?: { kind: 'automation'; automationId: string; name: string; run: number },
  ): Promise<{ uuid?: string }> {
    if (this.sendError) this.sendError()
    this.get(sessionId)
    this.events.push(`send:${sessionId}`)
    this.sends.push({ sessionId, text, clientOperationId, origin })
    return { uuid: `msg-${this.sends.length}` }
  }
  async createSession(input: AutomationCreateSessionInput): Promise<{ id: string }> {
    if (this.createError) this.createError()
    const id = `ses_new_${++this.createdCount}`
    this.created.push({ id, input })
    this.addSession({ id, cwd: input.composition.cwd }, true)
    return { id }
  }
}

let dir = ''
let host: FakeRunnerHost

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'crw-automation-runner-'))
  host = new FakeRunnerHost()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const trigger = { type: 'every' as const, every: '10 minutes' }

function makeRecord(target: AutomationPromptTarget, overrides: Partial<AutomationRecord> = {}): AutomationRecord {
  return {
    id: 'aut_1',
    name: 'Daily check',
    createdAt: T0,
    updatedAt: T0,
    cwd: dir,
    trigger,
    tz: 'UTC',
    action: { type: 'prompt', prompt: 'Run the checks', target },
    status: 'active',
    runCount: 0,
    ...overrides,
  }
}

function makeRun(overrides: Partial<AutomationRun> = {}): AutomationRun {
  return {
    run: 1,
    scheduled: true,
    due: T0,
    trigger,
    startedAt: T0,
    ...overrides,
  }
}

describe('automation runner new-session target', () => {
  it('creates a session, checkpoints it before sending, and uses the automation name as default title', async () => {
    const record = makeRecord({
      kind: 'new-session',
      composition: { cwd: dir, model: 'claude-test', permissionMode: 'bypassPermissions' },
    })
    const result = await executePromptRun(host, record, makeRun(), T0, {
      checkpointSession: async (sessionId) => {
        host.events.push(`checkpoint:${sessionId}`)
        return true
      },
    })
    expect(host.created).toHaveLength(1)
    expect(host.created[0].input).toEqual({
      composition: { cwd: dir, model: 'claude-test', permissionMode: 'bypassPermissions' },
      title: 'Daily check',
    })
    expect(host.events).toEqual(['checkpoint:ses_new_1', 'send:ses_new_1'])
    expect(host.sends[0]).toMatchObject({
      sessionId: 'ses_new_1',
      text: 'Run the checks',
      clientOperationId: 'automation:aut_1:1',
      origin: { kind: 'automation', automationId: 'aut_1', name: 'Daily check', run: 1 },
    })
    expect(result).toMatchObject({
      outcome: 'fired',
      output: 'Started new session ses_new_1',
      ran: true,
      messageUuid: 'msg-1',
      sessionId: 'ses_new_1',
    })
  })

  it('prefers an explicit target title', async () => {
    const record = makeRecord({
      kind: 'new-session',
      title: 'Fresh check',
      composition: { cwd: dir },
    })
    await executePromptRun(host, record, makeRun(), T0)
    expect(host.created[0].input.title).toBe('Fresh check')
  })

  it('adopts a checkpointed session for the same run (resuming it when dormant) instead of spawning again', async () => {
    host.addSession({ id: 'ses_previous', cwd: dir }, false)
    const record = makeRecord(
      { kind: 'new-session', composition: { cwd: dir } },
      { lastSessionId: 'ses_previous', lastSessionRun: 1 },
    )
    const result = await executePromptRun(host, record, makeRun(), T0)
    expect(host.created).toHaveLength(0)
    expect(host.events).toEqual(['resume:ses_previous', 'send:ses_previous'])
    expect(result.sessionId).toBe('ses_previous')
  })

  it('ignores a session checkpoint from an earlier run', async () => {
    host.addSession({ id: 'ses_old', cwd: dir }, true)
    const record = makeRecord(
      { kind: 'new-session', composition: { cwd: dir } },
      { lastSessionId: 'ses_old', lastSessionRun: 1 },
    )
    const result = await executePromptRun(host, record, makeRun({ run: 2 }), T0)
    expect(host.created).toHaveLength(1)
    expect(result.sessionId).toBe('ses_new_1')
    expect(host.sends[0].sessionId).toBe('ses_new_1')
  })

  it('aborts before dispatch when the claim was lost during the checkpoint', async () => {
    const record = makeRecord({ kind: 'new-session', composition: { cwd: dir } })
    await expect(
      executePromptRun(host, record, makeRun(), T0, { checkpointSession: async () => false }),
    ).rejects.toThrow(/claim was lost/i)
    expect(host.sends).toHaveLength(0)
  })

  it('throws a precondition error when the workspace directory is missing', async () => {
    const missing = join(dir, 'missing')
    const record = makeRecord({ kind: 'new-session', composition: { cwd: missing } })
    await expect(executePromptRun(host, record, makeRun(), T0)).rejects.toBeInstanceOf(AutomationPreconditionError)
    expect(host.created).toHaveLength(0)
  })

  it('maps a 400 session-creation failure to a precondition error', async () => {
    host.createError = () => {
      throw new HttpError(400, 'unknown profile')
    }
    const record = makeRecord({ kind: 'new-session', composition: { cwd: dir } })
    await expect(executePromptRun(host, record, makeRun(), T0)).rejects.toMatchObject({
      name: 'AutomationPreconditionError',
      message: expect.stringContaining('unknown profile'),
    })
  })

  it('keeps target-session semantics unchanged for existing-session targets', async () => {
    host.addSession({ id: 'ses_1', cwd: dir }, true)
    const record = makeRecord({ kind: 'session', sessionId: 'ses_1' })
    const result = await executePromptRun(host, record, makeRun(), T0)
    expect(host.created).toHaveLength(0)
    expect(result).toMatchObject({
      outcome: 'fired',
      output: 'Prompted session ses_1',
      ran: true,
      messageUuid: 'msg-1',
    })
    expect('sessionId' in result).toBe(false)
  })
})
