// End-to-end Agent Team wiring through SessionManager + NativeProvider:
// Team mode mounts team_* tools and the dynamic Team policy on the next turn,
// a scripted model call to team_task_create executes through the real
// TeamService, teammates get every team tool except team_spawn, and nested
// Agent/Task runs never receive Team tools or policy.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionStore } from '../../persistence.js'
import { SessionManager } from '../../session-manager.js'
import { ProviderRegistry } from '../registry.js'
import { NativeProvider } from './native-provider.js'
import { makeNativePorts } from '../native-host-adapters.js'
import { nativeCoreOf } from '../native-host-frame-adapter.js'
import type { CanonicalEvent } from './canonical.js'
import type { ToolDef } from './tools/types.js'
import { liveSessionOf } from '../../__test-utils__/session.js'

type CaptureRequest = {
  system: string
  tools: Array<{ name: string }>
  messages: unknown[]
  signal: AbortSignal
}

type StreamHandler = (req: CaptureRequest, round: number) => CanonicalEvent[] | Promise<CanonicalEvent[]>

function textTurn(text: string): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'text' } },
    { kind: 'block_delta', index: 0, delta: { type: 'text', text } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'end_turn', usage: { output_tokens: 5 } },
  ]
}

function toolUseTurn(id: string, name: string, input: Record<string, unknown>): CanonicalEvent[] {
  return [
    { kind: 'message_start', usage: { input_tokens: 10, output_tokens: 1 } },
    { kind: 'block_start', index: 0, block: { type: 'tool_use', id, name } },
    { kind: 'block_delta', index: 0, delta: { type: 'tool_input', json: JSON.stringify(input) } },
    { kind: 'block_end', index: 0 },
    { kind: 'message_end', stopReason: 'tool_use', usage: { output_tokens: 5 } },
  ]
}

const TEAM_TOOL_NAMES = [
  'team_spawn', 'team_member_update', 'team_remove_member', 'team_list_agents', 'team_send_message',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'team_report',
  'team_worktree_status', 'team_worktree_merge', 'team_worktree_discard',
  'team_shutdown_response', 'team_disband', 'team_wait', 'team_permission_request',
]
const TEAM_LEAD_ONLY_TOOL_NAMES = [
  'team_spawn', 'team_member_update', 'team_remove_member',
  'team_worktree_status', 'team_worktree_merge', 'team_worktree_discard',
  'team_disband', 'team_wait', 'team_permission_request',
]

const managers: SessionManager[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const sm of managers) await sm.shutdown()
  managers.length = 0
  await new Promise((r) => setTimeout(r, 80))
  for (const dir of dirs) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  dirs.length = 0
})

async function makeFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'native-team-e2e-'))
  dirs.push(dir)
  const store = new SessionStore({ stateDir: dir })
  await store.load()
  const provider = new NativeProvider({ stateDir: dir, ports: makeNativePorts({ stateDir: dir }) })
  const requests: CaptureRequest[] = []
  let handler: StreamHandler = () => textTurn('ok')
  provider._testStream = (async function* (req: CaptureRequest) {
    requests.push({
      system: req.system,
      tools: req.tools.map((tool) => ({ name: tool.name })),
      messages: structuredClone(req.messages),
      signal: req.signal,
    })
    for (const event of await handler(req, requests.length)) yield event
  }) as unknown as NativeProvider['_testStream']
  const registry = new ProviderRegistry()
  registry.register(provider)
  const sm = new SessionManager({ store, providers: registry })
  managers.push(sm)
  return { dir, sm, requests, setStream: (next: StreamHandler) => { handler = next } }
}

const toolNames = (req: CaptureRequest): string[] => req.tools.map((tool) => tool.name)

describe('native Agent Team e2e', () => {
  it('mounts Team tools + policy after enabling Team mode, executes team_task_create, and removes them after disabling', async () => {
    const fx = await makeFixture()
    const lead = await fx.sm.create({ cwd: fx.dir, model: 'test-model', provider: 'native', title: 'team lead', promptSuggestions: false })

    // Before Team mode: no team tools and no Team policy.
    fx.setStream(() => textTurn('plain'))
    await fx.sm.send(lead.id, 'before team')
    await vi.waitFor(() => expect(fx.requests).toHaveLength(1))
    expect(toolNames(fx.requests[0]).filter((n) => n.startsWith('team_'))).toEqual([])
    expect(fx.requests[0].system).not.toContain('# Agent Team')
    await vi.waitFor(() => expect(fx.sm.get(lead.id).phase).toBe('idle'))

    // Enable Team mode, then script a tool call that creates a shared task.
    await fx.sm.setTeamMode(lead.id, true)
    let toolRound = 0
    fx.setStream(() => {
      if (toolRound++ === 0) {
        return toolUseTurn('call-task-create', 'team_task_create', {
          subject: 'shared task', description: 'created by the lead', writeScopes: ['src/team.ts'],
        })
      }
      return textTurn('task created')
    })
    await fx.sm.send(lead.id, 'create a task')
    await vi.waitFor(async () => {
      const snap = await fx.sm.getTeamSnapshot(lead.id)
      expect(snap.tasks).toHaveLength(1)
    })
    await vi.waitFor(() => expect(fx.sm.get(lead.id).phase).toBe('idle'))

    // First request of the turn: full team tool set + role-aware policy.
    const withTeam = fx.requests[1]
    expect(toolNames(withTeam)).toEqual(expect.arrayContaining(TEAM_TOOL_NAMES))
    expect(withTeam.system).toContain('# Agent Team')
    expect(withTeam.system).toContain('You are the team lead')
    expect(withTeam.system).toContain('team_spawn')

    // The tool ran through the real TeamService and its JSON result reached
    // the next model round.
    const snapshot = await fx.sm.getTeamSnapshot(lead.id)
    expect(snapshot.tasks[0]).toMatchObject({
      id: 'task-1', subject: 'shared task', description: 'created by the lead',
      writeScopes: ['src/team.ts'], status: 'pending', createdBy: 'lead',
    })
    expect(fx.requests.length).toBeGreaterThanOrEqual(3)
    expect(JSON.stringify(fx.requests[2].messages)).toContain('task-1')

    // Disabling Team mode removes tools + policy on the next turn.
    await fx.sm.setTeamMode(lead.id, false)
    fx.setStream(() => textTurn('team off'))
    const beforeRequests = fx.requests.length
    await fx.sm.send(lead.id, 'after team')
    await vi.waitFor(() => expect(fx.requests.length).toBeGreaterThan(beforeRequests))
    const withoutTeam = fx.requests[fx.requests.length - 1]
    expect(toolNames(withoutTeam).filter((n) => n.startsWith('team_'))).toEqual([])
    expect(withoutTeam.system).not.toContain('# Agent Team')
  })

  it('gives a teammate every team tool except the lead-only ones, with a teammate policy and nested stripping', async () => {
    const fx = await makeFixture()
    const lead = await fx.sm.create({ cwd: fx.dir, model: 'test-model', provider: 'native', title: 'team lead', promptSuggestions: false })
    await fx.sm.setTeamMode(lead.id, true)
    const { sessionId } = await fx.sm.spawnTeamMember(lead.id, { name: 'worker' })

    fx.setStream(() => textTurn('member done'))
    await fx.sm.send(sessionId, 'work on something')
    // The teammate's own turn is followed by a Team notice delivered to the
    // lead, which starts a second (lead) request in the shared fixture.
    await vi.waitFor(() => expect(fx.requests.some((r) => r.system.includes('You are teammate "worker"'))).toBe(true))
    const req = fx.requests.find((r) => r.system.includes('You are teammate "worker"'))!
    const names = toolNames(req)
    expect(names).toEqual(expect.arrayContaining(
      TEAM_TOOL_NAMES.filter((n) => !TEAM_LEAD_ONLY_TOOL_NAMES.includes(n)),
    ))
    expect(names).toContain('team_shutdown_response')
    for (const leadOnly of TEAM_LEAD_ONLY_TOOL_NAMES) expect(names).not.toContain(leadOnly)
    expect(req.system).toContain('# Agent Team')
    expect(req.system).toContain('You are teammate "worker"')
    expect(req.system).toContain('cannot manage members')
    expect(req.system).toContain('team_shutdown_response')
    expect(req.system).not.toContain('team_member_update')
    expect(req.system).not.toContain('team_remove_member')
    expect(req.system).not.toContain('team_disband')
    expect(req.system).not.toContain('team_worktree_status')
    expect(req.system).not.toContain('team_worktree_merge')
    expect(req.system).not.toContain('team_worktree_discard')
    expect(req.system).not.toContain('team_wait')
    expect(req.system).not.toContain('team_permission_request')
    expect(req.system).toContain('members cannot request permissions themselves')
    expect(req.system).not.toContain('Auto-claim is ON')
    expect(req.system).not.toContain('Stale reminders are ON')
    await vi.waitFor(() => expect(fx.sm.get(sessionId).phase).toBe('idle'))

    // Nested Agent/Task runs and the subagent prompt never see Team surfaces.
    const live = liveSessionOf(fx.sm, sessionId)
    const core = nativeCoreOf(live.services.handle) as unknown as {
      nestedTools: ToolDef[]
      subagentSystem: () => string
    }
    expect(core.nestedTools.filter((t) => t.name.startsWith('team_'))).toEqual([])
    expect(core.subagentSystem()).not.toContain('# Agent Team')
  })

  it('mounts Team tools even when a session tool allowlist excludes them', async () => {
    const fx = await makeFixture()
    const lead = await fx.sm.create({
      cwd: fx.dir, model: 'test-model', provider: 'native', title: 'restricted',
      promptSuggestions: false, tools: ['Read'],
    } as Parameters<SessionManager['create']>[0])
    await fx.sm.setTeamMode(lead.id, true)
    fx.setStream(() => textTurn('ok'))
    await fx.sm.send(lead.id, 'hi')
    await vi.waitFor(() => expect(fx.requests).toHaveLength(1))
    const names = toolNames(fx.requests[0])
    expect(names).toContain('Read')
    expect(names).not.toContain('Bash')
    expect(names).toEqual(expect.arrayContaining(TEAM_TOOL_NAMES))
  })

  it('enforces writeScopes for a teammate and inherits the guard inside nested Agent runs', async () => {
    const fx = await makeFixture()
    const lead = await fx.sm.create({
      cwd: fx.dir,
      model: 'test-model',
      provider: 'native',
      permissionMode: 'bypassPermissions',
      promptSuggestions: false,
    } as Parameters<SessionManager['create']>[0])
    await fx.sm.setTeamMode(lead.id, true)
    const { sessionId: workerId } = await fx.sm.spawnTeamMember(lead.id, { name: 'worker' })
    await fx.sm.createTeamTaskAsUser(lead.id, {
      subject: 'scoped work', owner: 'worker', writeScopes: ['allowed/**'],
    })
    await fx.sm.setTeamSettingsAsUser(lead.id, { writeScopesMode: 'enforced' })

    const allowedFile = join(fx.dir, 'allowed', 'ok.txt')
    const blockedFile = join(fx.dir, 'blocked', 'no.txt')
    let mainStep = 0
    let nestedStep = 0
    fx.setStream((req) => {
      const names = toolNames(req)
      const isNested = !names.includes('Agent')
      if (isNested) {
        if (nestedStep++ === 0) {
          return toolUseTurn('nested-write', 'Write', { file_path: blockedFile, content: 'nope' })
        }
        return textTurn('nested finished')
      }
      if (mainStep === 0) {
        mainStep += 1
        return toolUseTurn('claim-task', 'team_task_update', { taskId: 'task-1', action: 'claim' })
      }
      if (mainStep === 1) {
        mainStep += 1
        return toolUseTurn('spawn-agent', 'Agent', {
          description: 'nested write attempt',
          prompt: 'try to write the blocked file',
        })
      }
      if (mainStep === 2) {
        mainStep += 1
        return toolUseTurn('write-allowed', 'Write', { file_path: allowedFile, content: 'ok' })
      }
      mainStep += 1
      return textTurn('worker done')
    })

    await fx.sm.send(workerId, 'start scoped work')
    await vi.waitFor(() => expect(fx.sm.get(workerId).phase).toBe('idle'), { timeout: 10_000 })

    const workerReq = fx.requests.find((r) => r.system.includes('You are teammate "worker"'))!
    expect(workerReq.system).toContain('`writeScopes` enforcement is ON')
    const nestedReqs = fx.requests.filter((r) => !toolNames(r).includes('Agent'))
    expect(nestedReqs.some((r) => JSON.stringify(r.messages).includes('Write blocked by team writeScopes enforcement'))).toBe(true)
    expect(existsSync(blockedFile)).toBe(false)
    expect(existsSync(allowedFile)).toBe(true)
    expect(readFileSync(allowedFile, 'utf8')).toBe('ok')
  })
})