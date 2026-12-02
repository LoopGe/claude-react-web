// server/providers/native/e2e-plan-mode.test.ts
//
// End-to-end proof of SOFT plan mode through SessionManager: plan mode is a
// per-session workflow flag (`SessionInfo.planMode`), fully orthogonal to the
// permission mode. It adds guidance and a review gate, but never restricts
// tools.
//
// Pinned behaviour:
//   - both plan tools ride the MAIN tool surface; the nested (subagent)
//     surface deliberately omits them (a subagent cannot review a plan);
//   - guidance is appended per round from the LIVE plan flag, so mid-turn entry
//     adds it and a mid-turn approval removes it;
//   - EnterPlanMode engages the flag through the host callback;
//   - ExitPlanMode parks a `plan-review` pending (not a permission) that
//     `resolvePlanReview` settles;
//   - the flag survives sleep/resume and in-place respawn;
//   - approving a plan changes no permission mode, and the next tool call runs
//     under the session's existing permissions in the SAME turn.
//
// Fixture shape copied from e2e-tools.test.ts (temp-dir SessionStore + custom
// ProviderRegistry + scripted `_testStream`). Network is never touched.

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
import { PLAN_MODE_GUIDANCE } from './tools/plan-mode.js'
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
type ToolPermission = NonNullable<CreateOptions['canUseTool']>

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

function allowingCanUseTool(): ToolPermission {
  const handler = async (
    _name: string,
    input: Record<string, unknown>,
  ) => ({ behavior: 'allow' as const, updatedInput: input })
  return handler as unknown as ToolPermission
}

const managers: SessionManager[] = []
const sessionIds: Array<{ sm: SessionManager; id: string }> = []
const dirs: string[] = []

let root: string
let configDir: string
let previousConfigDir: string | undefined
const origConfig = { ...config }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sm-native-plan-e2e-'))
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
  store: SessionStore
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
  return { sm, store, requests, scripts }
}

async function createAllowedSession(
  fx: Fixture,
  cwd: string,
  extra: Partial<CreateOptions> = {},
): Promise<string> {
  const info = await fx.sm.create({
    cwd,
    model: 'test-model',
    provider: 'native',
    title: 'plan-e2e',
    canUseTool: allowingCanUseTool(),
    ...extra,
  })
  sessionIds.push({ sm: fx.sm, id: info.id })
  return info.id
}

async function createRawSession(
  fx: Fixture,
  cwd: string,
  extra: Partial<CreateOptions> = {},
): Promise<string> {
  const info = await fx.sm.create({
    cwd,
    model: 'test-model',
    provider: 'native',
    title: 'plan-e2e',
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

async function sendAndWait(
  fx: Fixture,
  id: string,
  frames: Frame[],
  text: string,
  expectedResults: number,
): Promise<void> {
  await fx.sm.send(id, text)
  await vi.waitFor(() => {
    expect(frames.filter((f) => f.type === 'result')).toHaveLength(expectedResults)
  }, { timeout: 5000 })
}

function livePlan(fx: Fixture, id: string): boolean {
  return fx.sm.list().find((s) => s.id === id)?.planMode === true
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

describe('native soft plan mode end to end through SessionManager', () => {
  it('registers EnterPlanMode and ExitPlanMode in the main tool surface', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createAllowedSession(fx, project)
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(textTurn('hello'))
    await sendAndWait(fx, id, frames, 'hi', 1)
    const names = fx.requests[0].tools.map((t) => t.name)
    expect(names).toContain('EnterPlanMode')
    expect(names).toContain('ExitPlanMode')
    unsubscribe()
  })

  it('omits both plan tools from the nested (subagent) surface', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createAllowedSession(fx, project)
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(
      toolUseTurn('a1', 'Agent', JSON.stringify({ description: 'd', prompt: 'p', subagent_type: 'general-purpose' })),
      textTurn('nested report'),
      textTurn('parent done'),
    )
    await sendAndWait(fx, id, frames, 'delegate', 1)
    expect(fx.requests.length).toBeGreaterThanOrEqual(3)
    const nestedNames = fx.requests[1].tools.map((t) => t.name)
    expect(nestedNames).not.toContain('EnterPlanMode')
    expect(nestedNames).not.toContain('ExitPlanMode')
    unsubscribe()
  })

  it('appends plan guidance only while planMode is on', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createAllowedSession(fx, project)
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(textTurn('one'))
    await sendAndWait(fx, id, frames, 'hi', 1)
    expect(fx.requests.at(-1)!.system).not.toContain(PLAN_MODE_GUIDANCE)

    await fx.sm.setPlanMode(id, true)
    fx.scripts.push(textTurn('two'))
    await sendAndWait(fx, id, frames, 'hi again', 2)
    expect(fx.requests.at(-1)!.system).toContain(PLAN_MODE_GUIDANCE)
    unsubscribe()
  })

  it('EnterPlanMode engages planMode through the host callback and refreshes guidance mid-turn', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createRawSession(fx, project)
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    expect(livePlan(fx, id)).toBe(false)
    fx.scripts.push(toolUseTurn('e1', 'EnterPlanMode', '{}'), textTurn('planning'))
    await sendAndWait(fx, id, frames, 'go plan', 1)

    expect(livePlan(fx, id)).toBe(true)
    expect(fx.requests[0].system).not.toContain(PLAN_MODE_GUIDANCE)
    expect(fx.requests[1].system).toContain(PLAN_MODE_GUIDANCE)
    unsubscribe()
  })

  it('ExitPlanMode parks a plan review; approving clears planMode and drops guidance', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createRawSession(fx, project)
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await fx.sm.setPlanMode(id, true)
    fx.scripts.push(
      toolUseTurn('x1', 'ExitPlanMode', JSON.stringify({ plan: '# Plan\n\n1. Do the thing' })),
      textTurn('executing'),
    )
    await fx.sm.send(id, 'present the plan')
    await vi.waitFor(() => {
      expect(fx.sm.listPending(id)).toHaveLength(1)
    }, { timeout: 5000 })
    const pending = fx.sm.listPending(id)[0]
    expect(pending.kind).toBe('plan-review')
    expect(pending.toolName).toBe('ExitPlanMode')
    expect(fx.requests[0].system).toContain(PLAN_MODE_GUIDANCE)

    await fx.sm.resolvePlanReview(id, pending.id, { action: 'approve' })
    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })

    expect(livePlan(fx, id)).toBe(false)
    expect(fx.requests[1].system).not.toContain(PLAN_MODE_GUIDANCE)
    unsubscribe()
  })

  it('persists planMode across sleep/resume and restores guidance on the first turn', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createAllowedSession(fx, project)
    let { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(textTurn('before'))
    await sendAndWait(fx, id, frames, 'hi', 1)
    expect(fx.requests.at(-1)!.system).not.toContain(PLAN_MODE_GUIDANCE)

    await fx.sm.setPlanMode(id, true)
    await waitIdle(fx, id)
    unsubscribe()
    await fx.sm.sleep(id)
    await fx.sm.resume(id)
    expect(livePlan(fx, id)).toBe(true)

    ;({ frames, unsubscribe } = collectFrames(fx.sm, id))
    fx.scripts.push(textTurn('after'))
    await sendAndWait(fx, id, frames, 'hi after resume', 1)
    expect(fx.requests.at(-1)!.system).toContain(PLAN_MODE_GUIDANCE)

    await fx.sm.setPlanMode(id, false)
    await waitIdle(fx, id)
    unsubscribe()
    await fx.sm.sleep(id)
    await fx.sm.resume(id)
    expect(livePlan(fx, id)).toBe(false)
    ;({ frames, unsubscribe } = collectFrames(fx.sm, id))
    fx.scripts.push(textTurn('plain'))
    await sendAndWait(fx, id, frames, 'hi plain', 1)
    expect(fx.requests.at(-1)!.system).not.toContain(PLAN_MODE_GUIDANCE)
    unsubscribe()
  })

  it('restores planMode after an in-place respawn (recovery)', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createAllowedSession(fx, project)
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(textTurn('first'))
    await sendAndWait(fx, id, frames, 'first', 1)
    await fx.sm.setPlanMode(id, true)

    const internals = fx.sm as unknown as {
      sessions: Map<string, { handle: { destroy(reason: string): Promise<void> } }>
    }
    const session = internals.sessions.get(id)!
    const oldHandle = session.handle
    await oldHandle.destroy('test clean exit')
    await vi.waitFor(() => {
      expect(session.handle).not.toBe(oldHandle)
    }, { timeout: 5000 })

    expect(livePlan(fx, id)).toBe(true)
    fx.scripts.push(textTurn('after recovery'))
    await sendAndWait(fx, id, frames, 'hi after recovery', 2)
    expect(fx.requests.at(-1)!.system).toContain(PLAN_MODE_GUIDANCE)
    unsubscribe()
  })

  it('approving a plan runs the next write in the SAME turn under existing permissions', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createRawSession(fx, project, { permissionMode: 'acceptEdits' })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await fx.sm.setPlanMode(id, true)
    fx.scripts.push(
      toolUseTurn('x1', 'ExitPlanMode', JSON.stringify({ plan: '# Plan\n\n1. Create the file' })),
      toolUseTurn('w1', 'Write', JSON.stringify({ file_path: 'planned.txt', content: 'done\n' })),
      textTurn('executed'),
    )
    await fx.sm.send(id, 'plan then write')
    await vi.waitFor(() => {
      expect(fx.sm.listPending(id)).toHaveLength(1)
    }, { timeout: 5000 })
    const planPending = fx.sm.listPending(id)[0]
    expect(planPending.kind).toBe('plan-review')
    expect(fx.requests.at(-1)!.system).toContain(PLAN_MODE_GUIDANCE)

    await fx.sm.resolvePlanReview(id, planPending.id, { action: 'approve' })
    expect(livePlan(fx, id)).toBe(false)

    await vi.waitFor(() => {
      expect(frames.filter((f) => f.type === 'result')).toHaveLength(1)
    }, { timeout: 5000 })

    const writeResult = toolResultAcross(fx.requests, 'w1')
    expect(writeResult.is_error).toBe(false)
    expect(await readFile(join(project, 'planned.txt'), 'utf8')).toBe('done\n')
    expect(fx.sm.listPending(id)).toEqual([])
    expect(fx.requests.at(-2)!.system).not.toContain(PLAN_MODE_GUIDANCE)
    unsubscribe()
  })

  it('model EnterPlanMode mid-turn does NOT deny a following write', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createRawSession(fx, project, { permissionMode: 'acceptEdits' })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    expect(livePlan(fx, id)).toBe(false)
    fx.scripts.push(
      toolUseTurn('e1', 'EnterPlanMode', '{}'),
      toolUseTurn('w1', 'Write', JSON.stringify({ file_path: 'soft.txt', content: 'written\n' })),
      textTurn('still working'),
    )
    await sendAndWait(fx, id, frames, 'enter plan then write', 1)

    expect(livePlan(fx, id)).toBe(true)
    const writeResult = toolResultAcross(fx.requests, 'w1')
    expect(writeResult.is_error).toBe(false)
    expect(await readFile(join(project, 'soft.txt'), 'utf8')).toBe('written\n')
    expect(fx.requests[1].system).toContain(PLAN_MODE_GUIDANCE)
    unsubscribe()
  })

  it('user entry to plan does not restrict tools', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createRawSession(fx, project, { permissionMode: 'acceptEdits' })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await fx.sm.setPlanMode(id, true)
    expect(livePlan(fx, id)).toBe(true)
    fx.scripts.push(
      toolUseTurn('w1', 'Write', JSON.stringify({ file_path: 'chip.txt', content: 'chip\n' })),
      textTurn('done'),
    )
    await sendAndWait(fx, id, frames, 'write something', 1)

    const writeResult = toolResultAcross(fx.requests, 'w1')
    expect(writeResult.is_error).toBe(false)
    expect(await readFile(join(project, 'chip.txt'), 'utf8')).toBe('chip\n')
    expect(fx.requests[0].system).toContain(PLAN_MODE_GUIDANCE)
    expect(fx.sm.listPending(id)).toEqual([])
    unsubscribe()
  })

  it('/plan <message> turns planning on and runs the message as the prompt', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createRawSession(fx, project, { permissionMode: 'acceptEdits' })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    fx.scripts.push(textTurn('proposed'))
    await sendAndWait(fx, id, frames, '/plan design a cache layer', 1)

    expect(livePlan(fx, id)).toBe(true)
    expect(fx.requests).toHaveLength(1)
    const prompt = JSON.stringify(fx.requests[0].messages)
    expect(prompt).toContain('design a cache layer')
    expect(prompt).not.toContain('/plan')
    expect(fx.requests[0].system).toContain(PLAN_MODE_GUIDANCE)
    unsubscribe()
  })

  it('/plan off clears the flag with a control turn and no model round', async () => {
    const { project, stateDir } = await makeEnv()
    const fx = await makeFixture(stateDir)
    const id = await createRawSession(fx, project, { permissionMode: 'acceptEdits' })
    const { frames, unsubscribe } = collectFrames(fx.sm, id)

    await fx.sm.setPlanMode(id, true)
    await sendAndWait(fx, id, frames, '/plan off', 1)

    expect(livePlan(fx, id)).toBe(false)
    expect(fx.requests).toHaveLength(0)
    const result = frames.find((f) => f.type === 'result')!
    expect(result.local_command).toBe('plan')
    unsubscribe()
  })
})
