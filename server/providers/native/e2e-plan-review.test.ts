// server/providers/native/e2e-plan-review.test.ts
//
// End-to-end proof of the plan REVIEW workflow through SessionManager: there
// is no planning mode or session flag. The model submits a plan with
// SubmitPlan; the host broker parks a `plan-review` pending that
// `resolvePlanReview` settles with one of three outcomes:
//   - approve: allow the call, which returns the approved marker;
//   - revise:  deny with the feedback and keep the turn alive so the model can
//              submit a revised plan in the same turn;
//   - dismiss: deny and interrupt the turn.
// A plan review always reaches the user (bypass-immune), changes no permission
// mode, and is main-thread-only (subagent runs omit the tool).
//
// Fixture shape copied from the retired e2e-plan-mode test (temp-dir
// SessionStore + custom ProviderRegistry + scripted `_testStream`). Network is
// never touched.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { __setConfigForTest, config } from '../../config.js'
import { SessionStore } from '../../persistence.js'
import { SessionManager } from '../../session-manager.js'
import { ProviderRegistry } from '../registry.js'
import { NativeProvider } from './native-provider.js'
import { makeNativePorts } from '../native-host-adapters.js'
import type { CanonicalEvent } from './canonical.js'

const TEST_PROFILE = {
  id: 'e2e-plan',
  name: 'E2E Plan',
  authToken: 'profile-token',
  baseUrl: 'https://api.example.test',
  modelList: ['test-model'],
  recapModel: '',
  commitMessageModel: '',
}

type Frame = Record<string, any>

interface StreamRequest {
  system: string
  tools: Array<{ name: string }>
  messages: Array<{ role: string; content: unknown }>
}

type CreateOptions = Parameters<SessionManager['create']>[0]

function allowingCanUseTool(): NonNullable<CreateOptions['canUseTool']> {
  const handler = async (
    _name: string,
    input: Record<string, unknown>,
  ) => ({ behavior: 'allow' as const, updatedInput: input })
  return handler as unknown as NonNullable<CreateOptions['canUseTool']>
}

function textTurn(text: string): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'text' } },
    { kind: 'block_delta', index: 0, delta: { type: 'text', text } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } },
  ]
}

function toolUseTurn(id: string, name: string, inputJson = '{}'): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'tool_use', id, name } },
    { kind: 'block_delta', index: 0, delta: { type: 'tool_input', json: inputJson } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'tool_use', usage: { output_tokens: 5 } },
  ]
}

const managers: SessionManager[] = []
const sessionIds: Array<{ sm: SessionManager; id: string }> = []
const dirs: string[] = []

let root: string
let configDir: string
let previousConfigDir: string | undefined
const origConfig = { ...config }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sm-native-plan-review-'))
  configDir = join(root, 'config')
  await mkdir(join(configDir, 'skills'), { recursive: true })
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
  __setConfigForTest({
    profiles: [TEST_PROFILE],
    activeProfileId: TEST_PROFILE.id,
    authToken: 'plan-global-token',
    baseUrl: TEST_PROFILE.baseUrl,
  })
})

afterEach(async () => {
  for (const { sm, id } of sessionIds) {
    try { await sm.delete(id) } catch { /* already gone */ }
  }
  sessionIds.length = 0
  for (const sm of managers) await sm.shutdown()
  managers.length = 0
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  __setConfigForTest(origConfig)
  await new Promise((r) => setTimeout(r, 80))
  for (const d of dirs) await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  dirs.length = 0
})

interface Fixture {
  sm: SessionManager
  requests: StreamRequest[]
  scripts: CanonicalEvent[][]
}

async function makeEnv(): Promise<{ project: string; stateDir: string }> {
  const project = join(root, 'project')
  const stateDir = join(root, 'state')
  await mkdir(project, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  dirs.push(root)
  return { project, stateDir }
}

async function makeFixture(stateDir: string): Promise<Fixture> {
  const store = new SessionStore({ stateDir })
  await store.load()
  const provider = new NativeProvider({ stateDir, ports: makeNativePorts({ stateDir }) })
  const requests: StreamRequest[] = []
  const scripts: CanonicalEvent[][] = []
  ;(provider as unknown as { _testStream: unknown })._testStream = async function* (req: StreamRequest) {
    requests.push({ system: req.system, tools: req.tools, messages: structuredClone(req.messages) })
    for (const ev of scripts.shift() ?? []) yield ev
  }
  const registry = new ProviderRegistry()
  registry.register(provider)
  const sm = new SessionManager({ store, providers: registry, autoResume: true })
  managers.push(sm)
  return { sm, requests, scripts }
}

async function createSession(
  fx: Fixture,
  cwd: string,
  extra: Partial<CreateOptions> = {},
): Promise<string> {
  const info = await fx.sm.create({
    cwd,
    model: 'test-model',
    provider: 'native',
    title: 'plan-review-e2e',
    ...extra,
  })
  sessionIds.push({ sm: fx.sm, id: info.id })
  return info.id
}

function collectFrames(sm: SessionManager, id: string): { frames: Frame[]; unsubscribe: () => void } {
  const sub = sm.subscribe(id)
  const frames: Frame[] = []
  void (async () => {
    for await (const f of sub.iterable) frames.push(f as Frame)
  })()
  return { frames, unsubscribe: () => sub.unsubscribe() }
}

async function waitIdle(fx: Fixture, id: string): Promise<void> {
  await vi.waitFor(() => {
    expect(fx.sm.get(id).phase).toBe('idle')
  }, { timeout: 5000 })
}

interface CapturedToolResult {
  tool_use_id: string
  text: string
  is_error: boolean
}

function toolResultsOf(request: StreamRequest): CapturedToolResult[] {
  const out: CapturedToolResult[] = []
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content as Array<Record<string, unknown>>) {
      if (block.type !== 'tool_result') continue
      const content = Array.isArray(block.content)
        ? (block.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n')
        : ''
      out.push({
        tool_use_id: String(block.tool_use_id),
        text: content,
        is_error: block.is_error === true,
      })
    }
  }
  return out
}

function toolResultAcross(requests: StreamRequest[], id: string): CapturedToolResult {
  for (const req of requests) {
    const found = toolResultsOf(req).find((r) => r.tool_use_id === id)
    if (found) return found
  }
  throw new Error(`no tool_result for ${id}`)
}

describe('native plan review end to end through SessionManager', () => {
  it('registers SubmitPlan and retires the old planning tools', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, project)
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(textTurn('hello'))
    await fx.sm.send(id, 'hi')
    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })

    const names = fx.requests[0].tools.map((t) => t.name)
    expect(names).toContain('SubmitPlan')
    expect(names).not.toContain('EnterPlanMode')
    expect(names).not.toContain('ExitPlanMode')
    unsubscribe()
  })

  it('omits SubmitPlan from the nested (subagent) surface', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, project, { canUseTool: allowingCanUseTool() })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(
      toolUseTurn('a1', 'Agent', JSON.stringify({ description: 'd', prompt: 'p', subagent_type: 'general-purpose' })),
      textTurn('nested report'),
      textTurn('parent done'),
    )
    await fx.sm.send(id, 'delegate')
    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })
    expect(fx.requests.length).toBeGreaterThanOrEqual(3)
    expect(fx.requests[1].tools.map((t) => t.name)).not.toContain('SubmitPlan')
    unsubscribe()
  })

  it('parks a review with no session state; approving returns the marker and keeps permissions', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, project, { permissionMode: 'acceptEdits' })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(
      toolUseTurn('x1', 'SubmitPlan', JSON.stringify({ plan: '# Plan\n\n1. Create the file' })),
      toolUseTurn('w1', 'Write', JSON.stringify({ file_path: 'planned.txt', content: 'done\n' })),
      textTurn('executed'),
    )
    await fx.sm.send(id, 'plan then write')
    await vi.waitFor(() => {
      expect(fx.sm.listPending(id)).toHaveLength(1)
    }, { timeout: 5000 })
    const pending = fx.sm.listPending(id)[0]
    expect(pending.kind).toBe('plan-review')
    expect(pending.toolName).toBe('SubmitPlan')

    await fx.sm.resolvePlanReview(id, pending.id, { action: 'approve' })
    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })
    await waitIdle(fx, id)

    const planResult = toolResultAcross(fx.requests, 'x1')
    expect(planResult.is_error).toBe(false)
    expect(planResult.text).toBe('{"approved":true}')
    const writeResult = toolResultAcross(fx.requests, 'w1')
    expect(writeResult.is_error).toBe(false)
    expect(await readFile(join(project, 'planned.txt'), 'utf8')).toBe('done\n')
    expect(fx.sm.get(id).permissionMode).toBe('acceptEdits')
    unsubscribe()
  })

  it('revise keeps the turn alive; the revised plan can be approved in the same turn', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, project)
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(
      toolUseTurn('x1', 'SubmitPlan', JSON.stringify({ plan: '# Plan A\n\n1. First cut' })),
      toolUseTurn('x2', 'SubmitPlan', JSON.stringify({ plan: '# Plan B\n\n1. Revised' })),
      textTurn('executing'),
    )
    await fx.sm.send(id, 'present the plan')
    await vi.waitFor(() => {
      expect(fx.sm.listPending(id)).toHaveLength(1)
    }, { timeout: 5000 })
    const first = fx.sm.listPending(id)[0]
    expect(first.kind).toBe('plan-review')

    await fx.sm.resolvePlanReview(id, first.id, { action: 'revise', feedback: 'add tests' })

    // Same turn: the model reads the feedback and submits the revised plan.
    await vi.waitFor(() => {
      expect(fx.sm.listPending(id)).toHaveLength(1)
    }, { timeout: 5000 })
    const second = fx.sm.listPending(id)[0]
    expect(second.kind).toBe('plan-review')
    expect(second.id).not.toBe(first.id)
    expect(toolResultAcross(fx.requests, 'x1').text).toContain('Plan revision requested: add tests')

    await fx.sm.resolvePlanReview(id, second.id, { action: 'approve' })
    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })

    const revised = toolResultAcross(fx.requests, 'x2')
    expect(revised.is_error).toBe(false)
    expect(revised.text).toBe('{"approved":true}')
    unsubscribe()
  })

  it('dismiss interrupts the turn and hands the composer back', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, project)
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(
      toolUseTurn('x1', 'SubmitPlan', JSON.stringify({ plan: '# Plan' })),
      textTurn('should not run'),
    )
    await fx.sm.send(id, 'present')
    await vi.waitFor(() => {
      expect(fx.sm.listPending(id)).toHaveLength(1)
    }, { timeout: 5000 })
    const pending = fx.sm.listPending(id)[0]

    await fx.sm.resolvePlanReview(id, pending.id, { action: 'dismiss' })
    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })
    await waitIdle(fx, id)

    expect(fx.sm.listPending(id)).toEqual([])
    // The interrupt ends the turn before the model's next round: the scripted
    // follow-up turn was never requested, and no tool_result was appended.
    expect(fx.requests).toHaveLength(1)
    expect(fx.scripts).toHaveLength(1)
    expect(frames.some((f) => f.type === 'result')).toBe(true)
    unsubscribe()
  })

  it('rejects a plan without a heading before parking a review', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, project)
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(
      toolUseTurn('x1', 'SubmitPlan', JSON.stringify({ plan: 'no heading here' })),
      textTurn('retrying'),
    )
    await fx.sm.send(id, 'submit a bad plan')
    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })

    expect(fx.sm.listPending(id)).toEqual([])
    const denied = toolResultAcross(fx.requests, 'x1')
    expect(denied.is_error).toBe(true)
    expect(denied.text).toContain('heading')
    unsubscribe()
  })

  it('still raises the review under bypassPermissions', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createSession(fx, project, { permissionMode: 'bypassPermissions' })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(
      toolUseTurn('x1', 'SubmitPlan', JSON.stringify({ plan: '# Plan' })),
      textTurn('executing'),
    )
    await fx.sm.send(id, 'present')
    await vi.waitFor(() => {
      expect(fx.sm.listPending(id)).toHaveLength(1)
    }, { timeout: 5000 })
    const pending = fx.sm.listPending(id)[0]
    expect(pending.kind).toBe('plan-review')

    await fx.sm.resolvePlanReview(id, pending.id, { action: 'approve' })
    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })
    expect(toolResultAcross(fx.requests, 'x1').text).toBe('{"approved":true}')
    unsubscribe()
  })
})