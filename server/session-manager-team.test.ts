import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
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
import { HttpError, createErrorHandler } from './errors.js'
import { TeamError, type TeamHost } from './team-service.js'
import { encodeCwd } from './subagent-watcher.js'
import type { TeamToolPort } from './providers/team-port.js'
import {
  parseTeamDeliveryBatch,
  type TeamShutdownRequest,
  type TeamSnapshot,
  type TeamWorktreeDiscardResult,
  type TeamWorktreeMergeResult,
  type TeamWorktreeStatus,
} from '../shared/team.js'
import { liveSessionOf, liveSessionsOf, transcriptOf } from './__test-utils__/session.js'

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

interface TeamHistoryFrame {
  content: string
  origin: { kind?: string; from?: string }
}

function teamFrames(sm: SessionManager, id: string): TeamHistoryFrame[] {
  const out: TeamHistoryFrame[] = []
  for (const m of sm.getHistory(id) ?? []) {
    const frame = m as {
      type?: string
      message?: { content?: unknown }
      origin?: { kind?: string; from?: string }
    }
    if (frame.type !== 'user' || !frame.origin) continue
    const content = frame.message?.content
    out.push({
      content: typeof content === 'string' ? content : JSON.stringify(content ?? ''),
      origin: frame.origin,
    })
  }
  return out
}

const GIT_CONFIG_ENV = {
  GIT_CONFIG_COUNT: '4',
  GIT_CONFIG_KEY_0: 'user.email', GIT_CONFIG_VALUE_0: 'test@example.com',
  GIT_CONFIG_KEY_1: 'user.name', GIT_CONFIG_VALUE_1: 'Tester',
  GIT_CONFIG_KEY_2: 'commit.gpgsign', GIT_CONFIG_VALUE_2: 'false',
  GIT_CONFIG_KEY_3: 'core.autocrlf', GIT_CONFIG_VALUE_3: 'false',
}
const GIT_ENV = { ...process.env, ...GIT_CONFIG_ENV }

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
}

function seedGitRepo(repo: string): string {
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '--quiet'])
  writeFileSync(join(repo, 'a.txt'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '--quiet', '-m', 'seed'])
  return git(repo, ['rev-parse', 'HEAD'])
}

describe('SessionManager Agent Team lifecycle', () => {
  let dir: string
  let store: SessionStore
  let sm: SessionManager
  let registry: ProviderRegistry
  let provider: FakeTestProvider
  let agentDefs: Map<string, Record<string, unknown>>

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
    provider = new FakeTestProvider()
    registry.register(provider)
    agentDefs = new Map([
      ['reviewer', {
        name: 'reviewer', enabled: true, description: 'Reviewer', prompt: 'Review code',
        createdAt: 1, updatedAt: 1,
        model: 'claude-opus-4-7', effort: 'xhigh', permissionMode: 'default',
      }],
      ['scribe', { name: 'scribe', enabled: true, description: 'Scribe', prompt: 'Write docs', createdAt: 1, updatedAt: 1 }],
      ['disabled', { name: 'disabled', enabled: false, description: 'Disabled', prompt: 'x', createdAt: 1, updatedAt: 1 }],
    ])
    const agentStore = {
      get: (name: string) => agentDefs.get(name),
      has: (name: string) => agentDefs.has(name),
      list: () => [...agentDefs.values()],
      getEnabledDefinitions: () => Object.fromEntries(
        [...agentDefs.values()].filter((d) => d.enabled === true).map((d) => [String(d.name), d]),
      ),
    }
    sm = new SessionManager({
      store, providers: registry, defaultProvider: 'test', mcpConfigStore: mcpStore, agentStore: agentStore as never,
    })
  })

  afterEach(async () => {
    await sm.shutdown()
    rmRf(dir)
  })

  // Production git invocations (worktree merges) inherit process.env; give
  // them a commit identity too so the suite doesn't depend on a global git
  // config that CI runners don't have.
  let savedGitEnv: Record<string, string | undefined> | undefined
  beforeEach(() => {
    savedGitEnv = {}
    for (const [key, value] of Object.entries(GIT_CONFIG_ENV)) {
      savedGitEnv[key] = process.env[key]
      process.env[key] = value
    }
  })
  afterEach(() => {
    if (!savedGitEnv) return
    for (const [key, value] of Object.entries(savedGitEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    savedGitEnv = undefined
  })

  it('toggles Team mode on a live session, persists the binding, and survives reload', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    expect(lead.team).toBeUndefined()
    expect(await sm.getTeamSnapshot(lead.id)).toEqual({
      rootId: lead.id, rev: 0, enabled: false, writeScopesMode: 'advisory',
      autoClaim: false, staleReminders: false, tasks: [], messages: [],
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

  it('treats disabling a non-team session as an idempotent no-op and rejects members', async () => {
    const plain = await sm.create({ cwd: dir, model: 'test-model' })
    const same = await sm.setTeamMode(plain.id, false)
    expect(same.team).toBeUndefined()
    expect(store.get(plain.id)?.teamRootId).toBeUndefined()

    await sm.setTeamMode(plain.id, true)
    const member = await sm.spawnTeamMember(plain.id, { name: 'worker' })
    await expect(sm.setTeamMode(member.sessionId, true)).rejects.toMatchObject({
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

  it('spawns a teammate with explicit model, effort and permission mode overrides', async () => {
    const lead = await sm.create({
      cwd: dir, model: 'claude-sonnet-4-6', permissionMode: 'auto',
    })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, {
      name: 'worker',
      model: 'claude-opus-4-7',
      effort: 'xhigh',
      permissionMode: 'default',
    })
    const opts = mockHandles.at(-1)!.options as Record<string, unknown>
    expect(opts).toMatchObject({
      model: 'claude-opus-4-7', effort: 'xhigh', permissionMode: 'default',
    })
    expect(opts.agent).toBeUndefined()
    expect(store.get(sessionId)).toMatchObject({
      model: 'claude-opus-4-7', effortLevel: 'xhigh', permissionMode: 'default',
    })
    expect(store.get(sessionId)?.agent).toBeUndefined()
    const agents = await sm.teamListAgents(lead.id)
    expect(agents.find((a) => a.name === 'worker')).toMatchObject({
      model: 'claude-opus-4-7', effort: 'xhigh', permissionMode: 'default',
    })
  })

  it('drops the inherited effort when the member model changes, and clears it with effort: null', async () => {
    const lead = await sm.create({
      cwd: dir, model: 'claude-sonnet-4-6', permissionMode: 'auto', effort: 'low',
    })
    expect(lead.effortLevel).toBe('low')
    await sm.setTeamMode(lead.id, true)

    const inherited = await sm.spawnTeamMember(lead.id, { name: 'same-model' })
    expect(store.get(inherited.sessionId)?.effortLevel).toBe('low')
    expect((mockHandles.at(-1)!.options as Record<string, unknown>).effort).toBe('low')

    const changed = await sm.spawnTeamMember(lead.id, {
      name: 'other-model', model: 'claude-opus-4-7',
    })
    expect(store.get(changed.sessionId)?.effortLevel).toBeUndefined()
    expect((mockHandles.at(-1)!.options as Record<string, unknown>).effort).toBeUndefined()

    const cleared = await sm.spawnTeamMember(lead.id, { name: 'cleared', effort: null })
    expect(store.get(cleared.sessionId)?.effortLevel).toBeUndefined()
    expect((mockHandles.at(-1)!.options as Record<string, unknown>).effort).toBeUndefined()
  })

  it('applies an enabled agent preset and clears the inherited persona with agent: null', async () => {
    const lead = await sm.create({
      cwd: dir, model: 'claude-sonnet-4-6', agent: 'scribe',
    })
    expect(lead.agent).toBe('scribe')
    await sm.setTeamMode(lead.id, true)

    const reviewer = await sm.spawnTeamMember(lead.id, { name: 'rev', agent: 'reviewer' })
    // The preset name rides as Options.agent; the native provider applies the
    // preset's own model/effort/permissionMode pins as the effective profile
    // (covered by team-member-config.test.ts / native agent-profile tests).
    expect(store.get(reviewer.sessionId)).toMatchObject({
      agent: 'reviewer',
      model: 'claude-sonnet-4-6',
      permissionMode: 'auto',
    })
    expect(store.get(reviewer.sessionId)?.effortLevel).toBeUndefined()
    expect(mockHandles.at(-1)!.options.agent).toBe('reviewer')

    const plain = await sm.spawnTeamMember(lead.id, { name: 'plain', agent: null })
    expect(store.get(plain.sessionId)?.agent).toBeUndefined()
    expect((mockHandles.at(-1)!.options as Record<string, unknown>).agent).toBeUndefined()

    // Unspecified agent still inherits the lead persona.
    const inherited = await sm.spawnTeamMember(lead.id, { name: 'inheritor' })
    expect(store.get(inherited.sessionId)?.agent).toBe('scribe')
    expect(mockHandles.at(-1)!.options.agent).toBe('scribe')
  })

  it('rejects invalid spawn composition before creating a session, worktree or delivery', async () => {
    const repo = join(dir, 'repo')
    seedGitRepo(repo)
    const lead = await sm.create({
      cwd: repo, model: 'claude-sonnet-4-6', permissionMode: 'auto',
    })
    await sm.setTeamMode(lead.id, true)
    const handlesBefore = mockHandles.length

    await expect(sm.spawnTeamMember(lead.id, {
      name: 'bad-model', model: '   ', prompt: 'work',
    })).rejects.toMatchObject({ code: 'TEAM_MEMBER_CONFIG_INVALID', status: 400 })
    await expect(sm.spawnTeamMember(lead.id, {
      name: 'bad-effort', model: 'claude-haiku-4-5', effort: 'high',
    })).rejects.toMatchObject({ code: 'TEAM_MEMBER_CONFIG_INVALID', status: 400 })
    await expect(sm.spawnTeamMember(lead.id, {
      name: 'bad-mode', permissionMode: 'bypassPermissions',
    })).rejects.toMatchObject({ code: 'TEAM_MEMBER_CONFIG_INVALID', status: 400 })
    await expect(sm.spawnTeamMember(lead.id, {
      name: 'bad-agent', agent: 'missing',
    })).rejects.toMatchObject({ code: 'TEAM_MEMBER_CONFIG_INVALID', status: 400 })
    await expect(sm.spawnTeamMember(lead.id, {
      name: 'bad-reviewer', agent: 'reviewer', model: 'claude-sonnet-4-6',
      isolation: 'worktree',
    })).rejects.toMatchObject({ code: 'TEAM_MEMBER_CONFIG_INVALID', status: 400 })

    // No session, handle, delivery or worktree was created.
    expect(mockHandles).toHaveLength(handlesBefore)
    expect(store.list().filter((m) => m.teamParentId === lead.id)).toHaveLength(0)
    expect((await sm.getTeamSnapshot(lead.id)).messages).toHaveLength(0)
    const worktreesDir = join(dir, 'worktrees')
    expect(existsSync(worktreesDir) ? readdirSync(worktreesDir) : []).toEqual([])
    expect(git(repo, ['branch', '--list', 'crw/*'])).toBe('')
  })

  it('provisions a worktree with an explicit composition override', async () => {
    const repo = join(dir, 'repo')
    seedGitRepo(repo)
    const lead = await sm.create({
      cwd: repo, model: 'claude-sonnet-4-6', permissionMode: 'auto',
    })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, {
      name: 'wt-dev', isolation: 'worktree', model: 'claude-opus-4-7', effort: 'max',
    })
    const meta = store.get(sessionId)!
    expect(meta.worktree?.path).toBeTruthy()
    expect(meta).toMatchObject({
      model: 'claude-opus-4-7', effortLevel: 'max', permissionMode: 'auto',
    })
  }, 20_000)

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

  it('delivers member messages to the lead and suppresses the duplicate completion notice', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker', prompt: 'Start' })

    await sm.teamSendMessage(memberId, { to: 'lead', text: 'progress report' })
    expect(historyText(sm, lead.id)).toContain('Team message from worker:\\nprogress report')
    expect((sm.getHistory(lead.id) ?? []).find(
      (m) => (m as { origin?: { kind?: string } }).origin?.kind === 'team-message',
    )).toMatchObject({ origin: { kind: 'team-message', from: 'worker' } })

    // Settle the member's turn: it already reported to the lead this turn, so
    // no duplicate completion notice is injected.
    mockHandles[1].emit({
      type: 'result', subtype: 'success', uuid: 'res-member', session_id: memberId,
      num_turns: 1, result: 'member finished task', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(() => sm.get(memberId).phase === 'idle')).toBe(true)
    await new Promise((r) => setTimeout(r, 120))
    const snapshot = await sm.getTeamSnapshot(lead.id)
    // Initial task + progress report, no completion notice.
    expect(snapshot.messages.map((m) => m.kind)).toEqual(['message', 'message'])
    expect(historyText(sm, lead.id)).not.toContain('Team notice:')
  })

  it('injects a completion notice after a settled member turn without a report', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker', prompt: 'Start' })

    mockHandles[1].emit({
      type: 'result', subtype: 'success', uuid: 'res-member', session_id: memberId,
      num_turns: 1, result: 'member finished task', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(async () => {
      const snap = await sm.getTeamSnapshot(lead.id)
      return snap.messages.some((m) => m.kind === 'notice' && m.from === 'worker' && m.delivered === true)
    })).toBe(true)
    expect(historyText(sm, lead.id)).toContain('member finished task')
    expect((sm.getHistory(lead.id) ?? []).find(
      (m) => (m as { origin?: { kind?: string } }).origin?.kind === 'team-notice',
    )).toMatchObject({ origin: { kind: 'team-notice', from: 'worker' } })
  })

  it('buffers team messages for a busy teammate and delivers one coalesced batch on settle', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker', prompt: 'Start' })

    await sm.teamSendMessage(lead.id, { to: 'worker', text: 'first follow-up' })
    await sm.teamSendMessage(lead.id, { to: 'worker', text: 'second follow-up' })
    // The worker is still running its initial turn: both messages are held.
    expect(historyText(sm, memberId)).not.toContain('first follow-up')
    expect(historyText(sm, memberId)).not.toContain('second follow-up')
    const queued = await sm.getTeamSnapshot(lead.id)
    expect(queued.messages.slice(-2).map((m) => [m.text, m.delivered])).toEqual([
      ['first follow-up', true],
      ['second follow-up', true],
    ])

    mockHandles[1].emit({
      type: 'result', subtype: 'success', uuid: 'res-member', session_id: memberId,
      num_turns: 1, result: 'done', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(() => teamFrames(sm, memberId).some(
      (f) => f.content.startsWith('Team batch (2 queued messages)'),
    ))).toBe(true)
    const batch = teamFrames(sm, memberId).find(
      (f) => f.content.startsWith('Team batch (2 queued messages)'),
    )!
    expect(batch.origin).toEqual({ kind: 'team-message', from: 'lead' })
    expect(parseTeamDeliveryBatch(batch.content)).toEqual([
      { kind: 'message', from: 'lead', body: 'first follow-up' },
      { kind: 'message', from: 'lead', body: 'second follow-up' },
    ])
  })

  it('batches completion notices to a busy lead and flushes them on lead settle', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    await sm.send(lead.id, 'lead request')
    await sm.spawnTeamMember(lead.id, { name: 'worker-a', prompt: 'Start A' })
    await sm.spawnTeamMember(lead.id, { name: 'worker-b', prompt: 'Start B' })
    expect(mockHandles).toHaveLength(3)

    mockHandles[1].emit({
      type: 'result', subtype: 'success', uuid: 'res-a', session_id: mockHandles[1].options.sessionId as string,
      num_turns: 1, result: 'A done', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    mockHandles[2].emit({
      type: 'result', subtype: 'success', uuid: 'res-b', session_id: mockHandles[2].options.sessionId as string,
      num_turns: 1, result: 'B done', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    // Lead is mid-turn, so both notices queue instead of starting new turns.
    expect(await waitFor(async () => {
      const snap = await sm.getTeamSnapshot(lead.id)
      return snap.messages.filter((m) => m.kind === 'notice').length === 2
    })).toBe(true)
    expect(teamFrames(sm, lead.id).some((f) => f.content.includes('Team notice:'))).toBe(false)

    mockHandles[0].emit({
      type: 'result', subtype: 'success', uuid: 'res-lead', session_id: lead.id,
      num_turns: 1, result: 'lead reply', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(() => teamFrames(sm, lead.id).some(
      (f) => f.content.startsWith('Team batch (2 queued messages)'),
    ))).toBe(true)
    const batch = teamFrames(sm, lead.id).find(
      (f) => f.content.startsWith('Team batch (2 queued messages)'),
    )!
    expect(batch.origin).toEqual({ kind: 'team-notice', from: 'worker-a' })
    expect(parseTeamDeliveryBatch(batch.content)).toEqual([
      { kind: 'notice', from: 'worker-a', body: 'teammate "worker-a" finished a turn.\nA done' },
      { kind: 'notice', from: 'worker-b', body: 'teammate "worker-b" finished a turn.\nB done' },
    ])
  })

  it('fails queued deliveries when the target session unloads before they flush', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker', prompt: 'Start' })

    await sm.teamSendMessage(lead.id, { to: 'worker', text: 'queued for later' })
    expect(historyText(sm, memberId)).not.toContain('queued for later')
    await sm.unload(memberId)
    expect(await waitFor(async () => {
      const snap = await sm.getTeamSnapshot(lead.id)
      const rec = snap.messages.find((m) => m.text === 'queued for later')
      return rec?.delivered === false && rec.error === 'target session is unavailable'
    })).toBe(true)

    // A terminated unload reports the terminated reason instead.
    const { sessionId: secondId } = await sm.spawnTeamMember(lead.id, { name: 'worker-2', prompt: 'Start 2' })
    await sm.teamSendMessage(lead.id, { to: 'worker-2', text: 'queued for terminated' })
    await sm.unload(secondId, { terminated: true })
    expect(await waitFor(async () => {
      const snap = await sm.getTeamSnapshot(lead.id)
      const rec = snap.messages.find((m) => m.text === 'queued for terminated')
      return rec?.delivered === false && rec.error === 'target session is terminated'
    })).toBe(true)
  })

  it('flushes queued deliveries after a non-settle result leaves the target idle', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker', prompt: 'Start' })

    await sm.teamSendMessage(lead.id, { to: 'worker', text: 'flush on idle' })
    expect(historyText(sm, memberId)).not.toContain('flush on idle')
    // Empty bookend result: not a settled turn (no completion notice), but it
    // clears pendingTurns and must flush the queued delivery.
    mockHandles[1].emit({
      type: 'result', subtype: 'success', uuid: 'res-empty', session_id: memberId,
      num_turns: 0, result: '', is_error: false,
      usage: { input_tokens: 0, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(() => historyText(sm, memberId).includes('Team message from lead:\\nflush on idle'))).toBe(true)
    const snap = await sm.getTeamSnapshot(lead.id)
    expect(snap.messages.some((m) => m.kind === 'notice')).toBe(false)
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

  it('forbids /clear on team member sessions (lead clears are migrated)', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    await expect(sm.clear(sessionId)).rejects.toMatchObject({
      status: 400,
      message: 'team_session_not_clearable',
      body: { code: 'team_session_not_clearable' },
    })
    // The lead root IS clearable; its team migrates to the replacement id.
    const next = await sm.clear(lead.id)
    expect(next.id).not.toBe(lead.id)
    expect(store.get(next.id)?.teamRootId).toBe(next.id)
    expect(store.get(sessionId)?.teamRootId).toBe(next.id)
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

  it('stops a busy teammate without letting the queued team inbox start a new turn', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker', prompt: 'Start' })
    await sm.teamSendMessage(lead.id, { to: 'worker', text: 'queued while busy' })
    // The initial task is still in flight: the follow-up is held in the inbox.
    expect(teamFrames(sm, memberId).map((f) => f.content)).toEqual(['Team message from lead:\nStart'])

    const stopped = await sm.teamUpdateMember(lead.id, { member: 'worker', action: 'stop' })
    expect(stopped).toMatchObject({ name: 'worker', sessionId: memberId, role: 'member' })
    expect(mockHandles[1].interrupt).toHaveBeenCalledWith({ skipTeamIdleFlush: true })
    // Idle/dormant start state is asserted by the member still showing working
    // until its aborted turn's result settles below (the fake interrupt does
    // not synthesize a result frame).

    // The interrupted turn's result settles the member: no completion notice,
    // no inbox flush, and no new turn starts for the queued message.
    mockHandles[1].emit({
      type: 'result', subtype: 'error_during_execution', uuid: 'res-stop', session_id: memberId,
      num_turns: 1, result: 'interrupted by user', is_error: true,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(() => sm.get(memberId).phase === 'idle')).toBe(true)
    await new Promise((r) => setTimeout(r, 150))
    expect(teamFrames(sm, memberId).map((f) => f.content)).toEqual(['Team message from lead:\nStart'])
    const mid = await sm.getTeamSnapshot(lead.id)
    expect(mid.messages.some((m) => m.kind === 'notice')).toBe(false)
    expect(mid.messages.at(-1)).toMatchObject({ text: 'queued while busy', delivered: true })

    // A later message flushes the retained inbox together with itself.
    await sm.teamSendMessage(lead.id, { to: 'worker', text: 'later follow-up' })
    expect(await waitFor(() => teamFrames(sm, memberId).some(
      (f) => f.content.startsWith('Team batch (2 queued messages)'),
    ))).toBe(true)
    const batch = teamFrames(sm, memberId).find(
      (f) => f.content.startsWith('Team batch (2 queued messages)'),
    )!
    expect(parseTeamDeliveryBatch(batch.content)).toEqual([
      { kind: 'message', from: 'lead', body: 'queued while busy' },
      { kind: 'message', from: 'lead', body: 'later follow-up' },
    ])
    expect(mockHandles[1].interrupt).toHaveBeenCalledTimes(1)
  })

  it('treats stop as a no-op when a member is working only because of a pending approval', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    const approval = sm.requestPluginApproval(memberId, { title: 'Install helper' }, { pluginId: 'test-plugin' })
    expect(await waitFor(() => sm.get(memberId).phase === 'working')).toBe(true)

    // Phase is working (pending approval) but no turn is in flight: stop is a
    // no-op, calls no host interrupt, and arms no suppression token.
    const stopped = await sm.teamUpdateMember(lead.id, { member: 'worker', action: 'stop' })
    expect(stopped).toMatchObject({ name: 'worker', phase: 'working', live: true })
    expect(mockHandles[1].interrupt).not.toHaveBeenCalled()

    // A later genuine settle still notifies the lead (no leaked token).
    await sm.send(memberId, 'do real work')
    mockHandles[1].emit({
      type: 'result', subtype: 'success', uuid: 'res-real', session_id: memberId,
      num_turns: 1, result: 'approval-safe work done', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    // The approval notice already made the lead busy in this fake fixture, so
    // the completion notice batches to the lead instead of entering its
    // history; assert on the recorded (delivered) team notice.
    expect(await waitFor(async () => {
      const snap = await sm.getTeamSnapshot(lead.id)
      return snap.messages.some((m) => m.kind === 'notice' && m.text.includes('approval-safe work done') && m.delivered === true)
    })).toBe(true)
    void approval.catch(() => {})
  })

  it('keeps a lead stop suppressed when a non-settle bookend lands while a turn is still in flight', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker', prompt: 'Start' })
    await sm.teamSendMessage(lead.id, { to: 'worker', text: 'queued while busy' })
    // Two raw provider-input prompts: the fake's result emit drains one,
    // leaving the other in the provider input queue (queueDepth > 0) so the
    // session still has work in flight after the non-settle bookend.
    const live = liveSessionOf(sm, memberId)
    for (const n of [1, 2]) {
      live.services.handle.enqueueUserMessage({
        type: 'user',
        message: { role: 'user', content: `queued provider prompt ${n}` },
        parent_tool_use_id: null,
        uuid: `queued-prompt-${n}`,
        session_id: memberId,
      } as unknown as Parameters<typeof live.services.handle.enqueueUserMessage>[0])
    }

    await sm.teamUpdateMember(lead.id, { member: 'worker', action: 'stop' })
    mockHandles[1].emit({
      type: 'result', subtype: 'success', uuid: 'res-bookend', session_id: memberId,
      num_turns: 0, result: '', is_error: false,
      usage: { input_tokens: 0, iterations: [] }, modelUsage: {},
    })
    await new Promise((r) => setTimeout(r, 100))
    expect(sm.get(memberId).phase).toBe('working')
    expect(teamFrames(sm, memberId).some((f) => f.content.includes('queued while busy'))).toBe(false)

    // The real aborted turn settles: the token is still armed, so the notice
    // is suppressed and the team inbox stays pending.
    mockHandles[1].emit({
      type: 'result', subtype: 'error_during_execution', uuid: 'res-stop', session_id: memberId,
      num_turns: 1, result: 'interrupted by user', is_error: true,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    await new Promise((r) => setTimeout(r, 150))
    expect(teamFrames(sm, memberId).some((f) => f.content.includes('queued while busy'))).toBe(false)
    const snap = await sm.getTeamSnapshot(lead.id)
    expect(snap.messages.some((m) => m.kind === 'notice')).toBe(false)
    expect(snap.messages.at(-1)).toMatchObject({ text: 'queued while busy', delivered: true })
    expect(mockHandles[1].interrupt).toHaveBeenCalledTimes(1)
  })

  it('drops the stop suppression when a non-settle result leaves the member idle, so a later genuine settle is not swallowed', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker', prompt: 'Start' })
    await sm.teamSendMessage(lead.id, { to: 'worker', text: 'queued while busy' })
    await sm.teamUpdateMember(lead.id, { member: 'worker', action: 'stop' })

    // Non-settle final empty result with no queued work left: the member goes
    // idle, the token is dropped, and the team inbox is still not flushed.
    mockHandles[1].emit({
      type: 'result', subtype: 'success', uuid: 'res-final-empty', session_id: memberId,
      num_turns: 0, result: '', is_error: false,
      usage: { input_tokens: 0, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(() => sm.get(memberId).phase === 'idle')).toBe(true)
    await new Promise((r) => setTimeout(r, 120))
    expect(teamFrames(sm, memberId).map((f) => f.content)).toEqual(['Team message from lead:\nStart'])
    expect((await sm.getTeamSnapshot(lead.id)).messages.some((m) => m.kind === 'notice')).toBe(false)

    // A later genuine turn settles: its notice is delivered AND the retained
    // team inbox flushes on that genuine idle boundary.
    await sm.send(memberId, 'real work')
    mockHandles[1].emit({
      type: 'result', subtype: 'success', uuid: 'res-real', session_id: memberId,
      num_turns: 1, result: 'real done', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(async () => {
      const snap = await sm.getTeamSnapshot(lead.id)
      return snap.messages.some((m) => m.kind === 'notice' && m.from === 'worker')
    })).toBe(true)
    expect(historyText(sm, lead.id)).toContain('real done')
    expect(await waitFor(() => historyText(sm, memberId).includes('Team message from lead:\\nqueued while busy'))).toBe(true)
  })

  it('sleeps an idle teammate, refuses a busy one, and wakes it without starting a turn', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const idle = await sm.spawnTeamMember(lead.id, { name: 'idle-one' })
    const slept = await sm.teamUpdateMember(lead.id, { member: 'idle-one', action: 'sleep' })
    expect(slept).toMatchObject({ name: 'idle-one', phase: 'dormant', live: false })
    expect(sm.get(idle.sessionId).phase).toBe('dormant')
    expect(store.get(idle.sessionId)?.slept).toBe(true)

    const busy = await sm.spawnTeamMember(lead.id, { name: 'busy-one', prompt: 'Work' })
    await expect(sm.teamUpdateMember(lead.id, { member: 'busy-one', action: 'sleep' }))
      .rejects.toMatchObject({ code: 'TEAM_MEMBER_NOT_IDLE', status: 409 })
    expect(sm.get(busy.sessionId).phase).toBe('working')

    // Waking a slept member spawns a fresh handle without starting a turn.
    const handlesBefore = mockHandles.length
    const woken = await sm.teamUpdateMember(lead.id, { member: 'idle-one', action: 'wake' })
    expect(mockHandles.length).toBe(handlesBefore + 1)
    expect(woken).toMatchObject({ name: 'idle-one', live: true })
    expect(sm.get(idle.sessionId).phase).toBe('idle')
    expect(store.get(idle.sessionId)?.slept).toBe(false)
    await new Promise((r) => setTimeout(r, 100))
    expect(mockHandles.at(-1)!.consumed).toEqual([])
    expect(teamFrames(sm, idle.sessionId)).toEqual([])

    // Waking an already-live member is a no-op.
    await sm.teamUpdateMember(lead.id, { member: 'idle-one', action: 'wake' })
    expect(mockHandles.length).toBe(handlesBefore + 1)
    expect(sm.get(idle.sessionId).phase).toBe('idle')
  })

  it('removes a teammate session through the lead tool and releases its tasks', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker', prompt: 'Start' })
    await sm.teamSendMessage(lead.id, { to: 'worker', text: 'queued for removed member' })
    const task = await sm.teamCreateTask(lead.id, { subject: 'owned', owner: 'worker' })
    await sm.teamUpdateTask(sessionId, { taskId: task.id, action: 'claim' })

    const removed = await sm.teamRemoveMember(lead.id, 'worker')
    expect(removed).toEqual({ sessionId, name: 'worker' })
    expect(sm.list().some((s) => s.id === sessionId)).toBe(false)
    expect(store.get(sessionId)).toBeUndefined()
    const after = await sm.getTeamSnapshot(lead.id)
    expect(after.tasks).toEqual([
      expect.objectContaining({ id: task.id, status: 'pending', owner: undefined }),
    ])
    // Pending deliveries are discarded by the unload/delete cascade.
    expect(await waitFor(async () => {
      const snap = await sm.getTeamSnapshot(lead.id)
      const rec = snap.messages.find((m) => m.text === 'queued for removed member')
      return rec?.delivered === false && rec?.error === 'target session is terminated'
    })).toBe(true)
    // Member tools stay lead-only and the removed name is gone from the roster.
    const { sessionId: secondId } = await sm.spawnTeamMember(lead.id, { name: 'second' })
    await expect(sm.teamRemoveMember(secondId, 'worker')).rejects.toMatchObject({ code: 'TEAM_LEAD_REQUIRED' })
    await expect(sm.teamRemoveMember(lead.id, 'worker')).rejects.toMatchObject({ code: 'TEAM_MEMBER_NOT_FOUND' })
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

  it('reports tasks through the team tool port and verifies them through the REST task route', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    const port = (sm as unknown as { teamToolPort: TeamToolPort }).teamToolPort

    const created = await app.request(`/sessions/${lead.id}/team/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subject: 'Parser', owner: 'worker', acceptanceCriteria: [' tests pass ', 'tests pass'] }),
    })
    expect(created.status).toBe(200)
    expect((await created.json() as { task: { acceptanceCriteria?: string[] } }).task.acceptanceCriteria).toEqual(['tests pass'])

    await sm.teamUpdateTask(memberId, { taskId: 'task-1', action: 'claim' })
    const reported = await port.reportTask(memberId, {
      taskId: 'task-1', outcome: 'done', summary: 'Parser done', evidence: { files: ['src/a.ts'] },
    })
    expect(reported.status).toBe('pending_review')
    expect(reported.report).toMatchObject({ outcome: 'done', summary: 'Parser done', by: 'worker' })
    expect(await waitFor(async () => {
      const snap = await sm.getTeamSnapshot(lead.id)
      return snap.messages.some((m) => m.kind === 'notice' && m.from === 'worker' && m.delivered === true && m.text.includes('reported task'))
    })).toBe(true)

    // REST validation: request_changes requires a string feedback.
    const missingFeedback = await app.request(`/sessions/${lead.id}/team/tasks/task-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'request_changes' }),
    })
    expect(missingFeedback.status).toBe(400)
    expect(await missingFeedback.json()).toMatchObject({ code: 'TEAM_TASK_INVALID' })
    const badFeedback = await app.request(`/sessions/${lead.id}/team/tasks/task-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'request_changes', feedback: 12 }),
    })
    expect(badFeedback.status).toBe(400)

    const changes = await app.request(`/sessions/${lead.id}/team/tasks/task-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'request_changes', feedback: 'add tests' }),
    })
    expect(changes.status).toBe(200)
    expect((await changes.json() as { task: { status: string; verification?: { decision: string; feedback?: string } } }).task)
      .toMatchObject({ status: 'in_progress', verification: { decision: 'changes_requested', feedback: 'add tests' } })
    expect(await waitFor(async () => {
      const snap = await sm.getTeamSnapshot(lead.id)
      return snap.messages.some((m) => m.kind === 'message' && m.from === 'lead' && m.to === 'worker' && m.text.includes('add tests'))
    })).toBe(true)

    const retry = await port.reportTask(memberId, { taskId: 'task-1', outcome: 'done', summary: 'tests added' })
    expect(retry.status).toBe('pending_review')
    const accepted = await app.request(`/sessions/${lead.id}/team/tasks/task-1`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'accept', feedback: 'looks good' }),
    })
    expect(accepted.status).toBe(200)
    expect((await accepted.json() as { task: { status: string; verification?: { decision: string; feedback?: string } } }).task)
      .toMatchObject({ status: 'completed', verification: { decision: 'accepted', feedback: 'looks good' } })

    const badCriteria = await app.request(`/sessions/${lead.id}/team/tasks`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subject: 'x', acceptanceCriteria: 'nope' }),
    })
    expect(badCriteria.status).toBe(400)
    expect(await badCriteria.json()).toMatchObject({ code: 'TEAM_TASK_INVALID' })
  })

  it('validates and forwards the optional team message steer flag', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker', prompt: 'Start' })
    const steerSpy = vi.spyOn(sm, 'steerQueuedMessage')
    const queuedOps = () => transcriptOf(sm).writerFor(memberId).queuedOps.length
    const before = queuedOps()

    const invalid = await app.request(`/sessions/${lead.id}/team/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'worker', text: 'bad flag', steer: 'yes' }),
    })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ code: 'TEAM_MESSAGE_INVALID' })
    expect(queuedOps()).toBe(before)

    // The worker is mid-turn: a plain send (or explicit steer:false) stays in
    // the team inbox and never reaches the member's prompt queue.
    for (const body of [
      { to: 'worker', text: 'queued follow-up' },
      { to: 'worker', text: 'explicit non-steer', steer: false },
    ]) {
      const res = await app.request(`/sessions/${lead.id}/team/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(res.status).toBe(200)
    }
    expect(steerSpy).not.toHaveBeenCalled()
    expect(queuedOps()).toBe(before)
    expect(historyText(sm, memberId)).not.toContain('queued follow-up')

    // steer:true bypasses the inbox and enters the mid-turn steer path.
    const steered = await app.request(`/sessions/${lead.id}/team/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'worker', text: 'steer follow-up', steer: true }),
    })
    expect(steered.status).toBe(200)
    expect(steerSpy).toHaveBeenCalledTimes(1)
    expect(queuedOps()).toBe(before + 1)
  })

  it('renames a teammate through the team member route and migrates task owners', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    await sm.teamCreateTask(lead.id, { subject: 'owned', owner: 'worker' })

    const res = await app.request(`/sessions/${lead.id}/team/members/${memberId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'renamed' }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as {
      session: { id: string; title?: string; team?: { role: string; name: string } }
      team: { tasks: Array<{ owner?: string }> }
    }
    expect(body.session.team).toMatchObject({ role: 'member', name: 'renamed' })
    expect(body.session.title).toBe('renamed')
    expect(body.team.tasks[0]?.owner).toBe('renamed')
    expect(sm.get(memberId).team?.name).toBe('renamed')
    expect(store.get(memberId)?.teamName).toBe('renamed')

    // `:id` may be any team member; it resolves to the lead root.
    const again = await app.request(`/sessions/${memberId}/team/members/${memberId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'renamed-2' }),
    })
    expect(again.status).toBe(200)
    expect(sm.get(memberId).team?.name).toBe('renamed-2')

    const bad = await app.request(`/sessions/${lead.id}/team/members/${memberId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '' }),
    })
    expect(bad.status).toBe(400)
    const invalid = await app.request(`/sessions/${lead.id}/team/members/${memberId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bad Name' }),
    })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ code: 'TEAM_NAME_INVALID' })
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

  it('stops the team snapshot poller and ends subscriptions on shutdown', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const sub = await sm.subscribeTeam(lead.id)
    const service = (sm as unknown as { teamService: { pollTimer: unknown } }).teamService
    expect(service.pollTimer).not.toBeNull()
    await sm.shutdown()
    expect(service.pollTimer).toBeNull()
    const reader = sub.iterable[Symbol.asyncIterator]()
    await expect(reader.next()).resolves.toMatchObject({ done: true })
  })

  it('exposes the team writeScopes mode setting through REST', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const res = await app.request(`/sessions/${lead.id}/team/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ writeScopesMode: 'enforced' }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      team: { rootId: lead.id, rev: 2, enabled: true, writeScopesMode: 'enforced' },
    })
    const bad = await app.request(`/sessions/${lead.id}/team/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ writeScopesMode: 'sometimes' }),
    })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ code: 'TEAM_SETTINGS_INVALID' })
  })

  it('applies partial team settings patches through REST and exposes them to the tool context', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    const port = (sm as unknown as { teamToolPort: TeamToolPort }).teamToolPort
    expect(port.context(lead.id)).toMatchObject({ autoClaim: false, staleReminders: false, writeScopesMode: 'advisory' })

    const auto = await app.request(`/sessions/${lead.id}/team/settings`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoClaim: true }),
    })
    expect(auto.status).toBe(200)
    expect(await auto.json()).toMatchObject({
      team: { rev: 2, autoClaim: true, staleReminders: false, writeScopesMode: 'advisory' },
    })
    expect(port.context(lead.id)).toMatchObject({ autoClaim: true, staleReminders: false })
    expect(port.context(memberId)).toMatchObject({ autoClaim: true, staleReminders: false })

    const both = await app.request(`/sessions/${memberId}/team/settings`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ staleReminders: true, writeScopesMode: 'enforced' }),
    })
    expect(both.status).toBe(200)
    expect(await both.json()).toMatchObject({
      team: { rev: 3, autoClaim: true, staleReminders: true, writeScopesMode: 'enforced' },
    })
    expect(port.context(memberId)).toMatchObject({
      autoClaim: true, staleReminders: true, writeScopesMode: 'enforced',
    })

    for (const body of [
      {},
      { autoClaim: 'yes' },
      { staleReminders: 1 },
      { unknownSetting: true },
    ]) {
      const rejected = await app.request(`/sessions/${lead.id}/team/settings`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(rejected.status).toBe(400)
      expect(await rejected.json()).toMatchObject({ code: 'TEAM_SETTINGS_INVALID' })
    }
    // Snapshot reflects the persisted settings.
    expect(await sm.getTeamSnapshot(lead.id)).toMatchObject({
      autoClaim: true, staleReminders: true, writeScopesMode: 'enforced',
    })
    await sm.setTeamMode(lead.id, false)
    const disabled = await app.request(`/sessions/${lead.id}/team/settings`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoClaim: false }),
    })
    expect(disabled.status).toBe(409)
    expect(await disabled.json()).toMatchObject({ code: 'TEAM_DISABLED' })
  })

  it('auto-claims a ready task for an idle teammate and delivers the auto-claim turn', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    const res = await app.request(`/sessions/${lead.id}/team/settings`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoClaim: true }),
    })
    expect(res.status).toBe(200)
    const task = await sm.teamCreateTask(lead.id, { subject: 'auto claimed' })
    expect(task).toMatchObject({ owner: 'worker', status: 'in_progress' })
    expect(await waitFor(() => teamFrames(sm, memberId).some(
      (frame) => frame.content.includes('was auto-claimed for you'),
    ))).toBe(true)
    const autoFrame = teamFrames(sm, memberId).find((frame) => frame.content.includes('was auto-claimed for you'))
    expect(autoFrame?.content).toContain(
      'Team message from lead:\nTask "auto claimed" (task-1) was auto-claimed for you',
    )
    expect(autoFrame?.origin).toMatchObject({ kind: 'team-message', from: 'lead' })
    expect((await sm.getTeamSnapshot(lead.id)).messages.at(-1)).toMatchObject({
      kind: 'message', from: 'lead', to: 'worker', delivered: true,
    })
  }, 40_000)

  it('waits for team events through the team tool port and aborts cleanly', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    const port = (sm as unknown as { teamToolPort: TeamToolPort }).teamToolPort
    const service = (sm as unknown as {
      teamService: { waitStates: Map<string, { waiters: Set<unknown> }> }
    }).teamService
    const hasWaiter = () => (service.waitStates.get(lead.id)?.waiters.size ?? 0) > 0

    const wait = port.waitForTeam(lead.id, { timeoutMs: 5_000, kinds: ['task'] })
    expect(await waitFor(hasWaiter)).toBe(true)
    await port.createTask(lead.id, { subject: 'port wake' })
    const res = await wait
    expect(res.status).toBe('event')
    expect(res.events[0]).toMatchObject({ kind: 'task', taskId: 'task-1' })

    const controller = new AbortController()
    const aborted = port.waitForTeam(lead.id, { timeoutMs: 5_000 }, controller.signal)
    expect(await waitFor(hasWaiter)).toBe(true)
    controller.abort()
    await expect(aborted).resolves.toMatchObject({ status: 'aborted', events: [] })

    await expect(port.waitForTeam(memberId, { timeoutMs: 0 })).rejects.toMatchObject({ code: 'TEAM_LEAD_REQUIRED' })
    await expect(port.waitForTeam(lead.id, { timeoutMs: -5 })).rejects.toMatchObject({ code: 'TEAM_WAIT_INVALID' })
  }, 40_000)

  it('preserves team settings and the wait-event ring across a lead /clear migration', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    await sm.spawnTeamMember(lead.id, { name: 'worker' })
    const port = (sm as unknown as { teamToolPort: TeamToolPort }).teamToolPort
    const service = (sm as unknown as {
      teamService: { waitStates: Map<string, { waiters: Set<unknown> }> }
    }).teamService

    const patched = await app.request(`/sessions/${lead.id}/team/settings`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ autoClaim: true, staleReminders: true, writeScopesMode: 'enforced' }),
    })
    expect(patched.status).toBe(200)
    expect(port.context(lead.id)).toMatchObject({
      autoClaim: true, staleReminders: true, writeScopesMode: 'enforced',
    })

    // Seed the wait ring baseline, then record one task event.
    await port.waitForTeam(lead.id, { timeoutMs: 0 })
    await port.createTask(lead.id, { subject: 'ring task', owner: 'worker' })
    const pendingWait = port.waitForTeam(lead.id, { timeoutMs: 5_000 })
    expect(await waitFor(() => (service.waitStates.get(lead.id)?.waiters.size ?? 0) > 0)).toBe(true)

    const next = await sm.clear(lead.id)
    await expect(pendingWait).resolves.toMatchObject({ status: 'aborted', events: [] })

    expect(await sm.getTeamSnapshot(next.id)).toMatchObject({
      rootId: next.id, autoClaim: true, staleReminders: true, writeScopesMode: 'enforced',
    })
    expect(port.context(next.id)).toMatchObject({
      autoClaim: true, staleReminders: true, writeScopesMode: 'enforced',
    })
    const replay = await port.waitForTeam(next.id, { sinceSeq: 0, timeoutMs: 0 })
    expect(replay.status).toBe('event')
    expect(replay.events.some((event) => event.kind === 'task' && event.summary.includes('ring task'))).toBe(true)
    expect(service.waitStates.has(lead.id)).toBe(false)
  }, 40_000)

  it('switches a teammate permission mode live and dormant through the REST route', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker', permissionMode: 'default' })
    const leadModeBefore = sm.get(lead.id).permissionMode ?? 'default'

    const live = await app.request(`/sessions/${lead.id}/team/members/${sessionId}/permission-mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'auto' }),
    })
    expect(live.status).toBe(200)
    expect(await live.json()).toMatchObject({
      session: { id: sessionId, permissionMode: 'auto' },
      team: { rootId: lead.id, enabled: true },
    })
    expect(sm.get(sessionId).permissionMode).toBe('auto')
    // The lead's own mode is untouched by a member switch.
    expect(sm.get(lead.id).permissionMode ?? 'default').toBe(leadModeBefore)
    expect(await waitFor(() => historyText(sm, lead.id).includes('permission mode was changed to auto by the user'))).toBe(true)

    // Validation: missing/invalid/legacy modes and unknown members.
    for (const body of [{}, { mode: 'bogus' }, { mode: 'acceptEdits' }, { mode: 5 }]) {
      const bad = await app.request(`/sessions/${lead.id}/team/members/${sessionId}/permission-mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(bad.status).toBe(400)
      expect(await bad.json()).toMatchObject({ code: 'TEAM_PERMISSION_INVALID' })
    }
    const missing = await app.request(`/sessions/${lead.id}/team/members/unknown-member/permission-mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'auto' }),
    })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ code: 'TEAM_MEMBER_NOT_FOUND' })

    // Dormant: the user switch patches the stored meta (still not capped by
    // the lead's default mode).
    await sm.unload(sessionId)
    expect(liveSessionsOf(sm).has(sessionId)).toBe(false)
    const dormant = await app.request(`/sessions/${lead.id}/team/members/${sessionId}/permission-mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'bypassPermissions' }),
    })
    expect(dormant.status).toBe(200)
    expect(await dormant.json()).toMatchObject({ session: { id: sessionId, permissionMode: 'bypassPermissions' } })
    expect(store.get(sessionId)?.permissionMode).toBe('bypassPermissions')
    // The lead may already be mid-turn from the first notice, so the second
    // notice is recorded (and accepted) even if it queues in the inbox.
    const afterDormant = await sm.getTeamSnapshot(lead.id)
    expect(afterDormant.messages.at(-1)).toMatchObject({ kind: 'notice', from: 'worker', delivered: true })
    expect(afterDormant.messages.at(-1)?.text).toContain(
      'permission mode was changed to bypassPermissions by the user',
    )
  }, 40_000)

  it('drops a preset permission pin once the agent preset is disabled', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'rev', agent: 'reviewer' })
    const post = (mode: string) =>
      app.request(`/sessions/${lead.id}/team/members/${sessionId}/permission-mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode }),
      })

    // The enabled preset pins the mode: a direct switch is refused.
    const pinned = await post('bypassPermissions')
    expect(pinned.status).toBe(409)
    expect(await pinned.json()).toMatchObject({ code: 'TEAM_PERMISSION_PINNED' })

    // A disabled preset no longer starts as that agent (effectiveStartAsAgent),
    // so its stale pin must not keep blocking the mode change either.
    agentDefs.get('reviewer')!.enabled = false
    const applied = await post('bypassPermissions')
    expect(applied.status).toBe(200)
    expect(await applied.json()).toMatchObject({ session: { id: sessionId, permissionMode: 'bypassPermissions' } })
    expect(sm.get(sessionId).permissionMode).toBe('bypassPermissions')
  }, 40_000)

  it('lists pending permission requests and approves or rejects them through REST', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker', permissionMode: 'default' })
    const port = (sm as unknown as { teamToolPort: TeamToolPort }).teamToolPort
    await sm.setPermissionMode(lead.id, 'auto')

    // Only the lead model may propose; a member tool call is refused.
    await expect(port.requestPermission(memberId, { member: 'worker', permissionMode: 'auto' }))
      .rejects.toMatchObject({ code: 'TEAM_LEAD_REQUIRED' })

    const modeReq = await port.requestPermission(lead.id, { member: 'worker', permissionMode: 'auto' })
    expect((await sm.getTeamSnapshot(lead.id)).permissionRequests).toEqual([modeReq])

    const approved = await app.request(`/sessions/${lead.id}/team/permission-requests/${modeReq.id}/approve`, {
      method: 'POST',
    })
    expect(approved.status).toBe(200)
    expect(await approved.json()).toMatchObject({
      request: { id: modeReq.id, state: 'approved' },
      team: { rootId: lead.id, permissionRequests: [{ id: modeReq.id, state: 'approved' }] },
    })
    expect(sm.get(memberId).permissionMode).toBe('auto')
    expect(await waitFor(() => historyText(sm, lead.id).includes(
      `permission request ${modeReq.id} (permission mode auto) approved by the user`,
    ))).toBe(true)
    const again = await app.request(`/sessions/${lead.id}/team/permission-requests/${modeReq.id}/approve`, {
      method: 'POST',
    })
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ code: 'TEAM_PERMISSION_NOT_FOUND' })

    // Allowed-path proposal rejected with a reason.
    const extraDir = join(dir, 'extra')
    mkdirSync(extraDir, { recursive: true })
    const pathReq = await port.requestPermission(lead.id, { member: 'worker', allowedPath: extraDir })
    const rejected = await app.request(`/sessions/${lead.id}/team/permission-requests/${pathReq.id}/reject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: ' not needed ' }),
    })
    expect(rejected.status).toBe(200)
    const rejectedBody = await rejected.json() as {
      request: { id: string; state: string; responseReason?: string }
      team: { rootId: string; permissionRequests?: Array<{ id: string; state: string }> }
    }
    expect(rejectedBody.request).toMatchObject({
      id: pathReq.id, state: 'rejected', responseReason: 'not needed',
    })
    expect(rejectedBody.team.rootId).toBe(lead.id)
    expect(rejectedBody.team.permissionRequests).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: modeReq.id, state: 'approved' }),
      expect.objectContaining({ id: pathReq.id, state: 'rejected' }),
    ]))
    expect(sm.get(memberId).additionalDirectories ?? []).toEqual([])
    const afterReject = await sm.getTeamSnapshot(lead.id)
    expect(afterReject.messages.at(-1)).toMatchObject({ kind: 'notice', from: 'worker', delivered: true })
    expect(afterReject.messages.at(-1)?.text).toContain(`permission request ${pathReq.id} (allowed path`)

    // Unknown request → 409; invalid reason → 400.
    const unknown = await app.request(`/sessions/${lead.id}/team/permission-requests/perm-missing/reject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(unknown.status).toBe(409)
    expect(await unknown.json()).toMatchObject({ code: 'TEAM_PERMISSION_NOT_FOUND' })
    const badReason = await app.request(`/sessions/${lead.id}/team/permission-requests/${pathReq.id}/reject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 5 }),
    })
    expect(badReason.status).toBe(400)
    expect(await badReason.json()).toMatchObject({ code: 'TEAM_PERMISSION_INVALID' })
  }, 40_000)

  it('applies approved allowed paths to live and dormant teammates and refuses unsafe targets', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    const port = (sm as unknown as { teamToolPort: TeamToolPort }).teamToolPort
    const host = (sm as unknown as { teamService: { host: TeamHost } }).teamService.host

    const extraDir = join(dir, 'extra')
    const extraDir2 = join(dir, 'extra2')
    mkdirSync(extraDir, { recursive: true })
    mkdirSync(extraDir2, { recursive: true })
    // Approvals store/apply the canonical realpath (Windows expands short temp names).
    const realExtraDir = realpathSync.native(extraDir)
    const realExtraDir2 = realpathSync.native(extraDir2)
    const filePath = join(dir, 'plain-file.txt')
    writeFileSync(filePath, 'not a directory', 'utf8')

    const setDirs = vi.fn(async () => {})
    ;(liveSessionOf(sm, sessionId).services.handle as unknown as { setAdditionalDirectories?: typeof setDirs })
      .setAdditionalDirectories = setDirs

    // Live teammate: the host handle receives the new roots and meta updates.
    const liveReq = await port.requestPermission(lead.id, { member: 'worker', allowedPath: extraDir })
    const liveApprove = await app.request(`/sessions/${lead.id}/team/permission-requests/${liveReq.id}/approve`, {
      method: 'POST',
    })
    expect(liveApprove.status).toBe(200)
    expect(setDirs).toHaveBeenCalledWith([realExtraDir])
    expect(sm.get(sessionId).additionalDirectories).toContain(realExtraDir)
    // The session state now exposes additionalDirectories: the same path is refused.
    await expect(port.requestPermission(lead.id, { member: 'worker', allowedPath: extraDir }))
      .rejects.toMatchObject({ code: 'TEAM_PERMISSION_INVALID' })

    // Dormant teammate: the stored meta is patched.
    await sm.unload(sessionId)
    const dormantReq = await port.requestPermission(lead.id, { member: 'worker', allowedPath: extraDir2 })
    const dormantApprove = await app.request(`/sessions/${lead.id}/team/permission-requests/${dormantReq.id}/approve`, {
      method: 'POST',
    })
    expect(dormantApprove.status).toBe(200)
    expect(store.get(sessionId)?.additionalDirectories ?? []).toEqual(
      expect.arrayContaining([realExtraDir, realExtraDir2]),
    )

    // A non-directory path is refused by the host action.
    await expect(host.addMemberAllowedPath(sessionId, filePath))
      .rejects.toMatchObject({ code: 'TEAM_PERMISSION_APPLY_FAILED' })

    // A live mid-turn member cannot take new roots: wrapped as APPLY_FAILED.
    const busy = await sm.spawnTeamMember(lead.id, { name: 'busy', prompt: 'Start' })
    ;(liveSessionOf(sm, busy.sessionId).services.handle as unknown as { setAdditionalDirectories?: typeof setDirs })
      .setAdditionalDirectories = setDirs
    await expect(host.addMemberAllowedPath(busy.sessionId, extraDir))
      .rejects.toMatchObject({ code: 'TEAM_PERMISSION_APPLY_FAILED' })
  }, 40_000)

  it('exposes the agent permission pin and blocks pinned members from mode changes', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const port = (sm as unknown as { teamToolPort: TeamToolPort }).teamToolPort

    // 'reviewer' pins permissionMode 'default' in its preset.
    const pinned = await sm.spawnTeamMember(lead.id, { name: 'rev', agent: 'reviewer' })
    await expect(port.requestPermission(lead.id, { member: 'rev', permissionMode: 'auto' }))
      .rejects.toMatchObject({ code: 'TEAM_PERMISSION_PINNED' })
    const directPinned = await app.request(`/sessions/${lead.id}/team/members/${pinned.sessionId}/permission-mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'auto' }),
    })
    expect(directPinned.status).toBe(409)
    expect(await directPinned.json()).toMatchObject({ code: 'TEAM_PERMISSION_PINNED' })

    // 'scribe' has no permissionMode pin, so a proposal is allowed.
    await sm.setPermissionMode(lead.id, 'auto')
    await sm.spawnTeamMember(lead.id, { name: 'writer', agent: 'scribe', permissionMode: 'default' })
    const proposed = await port.requestPermission(lead.id, { member: 'writer', permissionMode: 'auto' })
    expect(proposed).toMatchObject({ permissionMode: 'auto', state: 'pending' })
  }, 40_000)

  it('edits a live member configuration through the REST route (model, effort, agent)', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'claude-sonnet-4-6', effort: 'low' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    expect(sm.get(sessionId).model).toBe('claude-sonnet-4-6')
    expect(sm.get(sessionId).effortLevel).toBe('low')
    const modeBefore = sm.get(sessionId).permissionMode
    const handle = mockHandles[1]
    const configUrl = `/sessions/${lead.id}/team/members/${sessionId}/config`
    const sendConfig = (body: unknown) => app.request(configUrl, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })

    // Model change only → inherited explicit effort is dropped.
    const modelRes = await sendConfig({ model: 'claude-opus-4-7' })
    expect(modelRes.status).toBe(200)
    expect(await modelRes.json()).toMatchObject({
      session: { id: sessionId, model: 'claude-opus-4-7' },
      team: { rootId: lead.id },
    })
    expect(sm.get(sessionId).model).toBe('claude-opus-4-7')
    expect(sm.get(sessionId).effortLevel).toBeUndefined()
    expect(handle.setModel).toHaveBeenCalledWith('claude-opus-4-7')
    expect(handle.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: null })
    // Lead, permission mode and member name are untouched.
    expect(sm.get(lead.id).model).toBe('claude-sonnet-4-6')
    expect(sm.get(sessionId).permissionMode).toBe(modeBefore)
    expect(store.get(sessionId)?.teamName).toBe('worker')

    // Effort-only edit.
    const effortRes = await sendConfig({ effort: 'xhigh' })
    expect(effortRes.status).toBe(200)
    expect(sm.get(sessionId).effortLevel).toBe('xhigh')
    expect(handle.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'xhigh' })

    // Agent edit.
    const agentRes = await sendConfig({ agent: 'scribe' })
    expect(agentRes.status).toBe(200)
    expect(sm.get(sessionId).agent).toBe('scribe')
    expect(handle.applyFlagSettings).toHaveBeenLastCalledWith({ agent: 'scribe' })

    // Combined all-three edit: model + explicit effort + agent cleared.
    const allRes = await sendConfig({ model: 'claude-sonnet-4-6', effort: 'low', agent: null })
    expect(allRes.status).toBe(200)
    expect(sm.get(sessionId)).toMatchObject({ model: 'claude-sonnet-4-6', effortLevel: 'low' })
    expect(sm.get(sessionId).agent).toBeUndefined()
    expect(handle.setModel).toHaveBeenLastCalledWith('claude-sonnet-4-6')
    expect(handle.applyFlagSettings).toHaveBeenCalledWith({ agent: null })
    expect(handle.applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: 'low' })

    const configNotices = async () => (await sm.getTeamSnapshot(lead.id)).messages.filter(
      (message) => message.kind === 'notice' && message.from === 'worker'
        && message.text.includes('configuration was changed by the user'),
    )
    const notices = await configNotices()
    expect(notices).toHaveLength(4)
    expect(notices[0]!.text).toContain('(model → claude-opus-4-7, effort → model default)')
    expect(notices[1]!.text).toContain('(effort → xhigh)')
    expect(notices[2]!.text).toContain('(agent → scribe)')
    expect(notices[3]!.text).toContain('(model → claude-sonnet-4-6, effort → low, agent → none)')
    expect(await waitFor(() => historyText(sm, lead.id).includes('configuration was changed by the user'))).toBe(true)

    // A no-op edit sends no additional notice.
    const noop = await sendConfig({ model: 'claude-sonnet-4-6' })
    expect(noop.status).toBe(200)
    expect(await configNotices()).toHaveLength(4)

    // Permission mode, member name and the task board were never touched.
    expect(sm.get(sessionId).permissionMode).toBe(modeBefore)
    expect(store.get(sessionId)?.teamName).toBe('worker')
    expect((await sm.getTeamSnapshot(lead.id)).tasks).toEqual([])
  }, 40_000)

  it('validates member configuration edits and target state through REST', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'claude-sonnet-4-6' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    const pinned = await sm.spawnTeamMember(lead.id, { name: 'rev', agent: 'reviewer' })
    const otherLead = await sm.create({ cwd: dir, model: 'claude-sonnet-4-6' })
    await sm.setTeamMode(otherLead.id, true)
    const otherWorker = await sm.spawnTeamMember(otherLead.id, { name: 'outsider' })
    const send = (memberId: string, body: unknown) => app.request(
      `/sessions/${lead.id}/team/members/${memberId}/config`,
      { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    )

    for (const [target, body, pattern] of [
      [sessionId, { effort: 'xhigh' }, /does not offer reasoning level xhigh/],
      [sessionId, { effort: 'bad id' }, /valid reasoning level id/],
      [sessionId, { agent: 'disabled' }, /is disabled/],
      [sessionId, { agent: 'missing' }, /is not defined/],
      [pinned.sessionId, { model: 'claude-sonnet-4-6' }, /pins model/],
      [pinned.sessionId, { effort: 'high' }, /pins effort/],
    ] as const) {
      const res = await send(target, body)
      expect(res.status).toBe(400)
      const json = await res.json() as { code: string; error: string }
      expect(json.code).toBe('TEAM_MEMBER_CONFIG_INVALID')
      expect(json.error).toMatch(pattern)
    }

    for (const body of [
      {},
      { model: '' },
      { model: 5 },
      { effort: 5 },
      { agent: '' },
      { agent: 5 },
      { model: 'claude-opus-4-7', extra: 1 },
    ]) {
      const res = await send(sessionId, body)
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ code: 'TEAM_MEMBER_CONFIG_INVALID' })
    }

    const unknown = await send('missing-member', { model: 'claude-opus-4-7' })
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toMatchObject({ code: 'TEAM_MEMBER_NOT_FOUND' })
    const crossTeam = await send(otherWorker.sessionId, { model: 'claude-opus-4-7' })
    expect(crossTeam.status).toBe(404)
    expect(await crossTeam.json()).toMatchObject({ code: 'TEAM_MEMBER_NOT_FOUND' })

    // Terminated / hosted-elsewhere targets are refused.
    await sm.unload(sessionId)
    store.patch(sessionId, { terminated: true })
    const terminated = await send(sessionId, { model: 'claude-opus-4-7' })
    expect(terminated.status).toBe(409)
    expect(await terminated.json()).toMatchObject({ code: 'TEAM_TARGET_UNAVAILABLE' })
    store.patch(sessionId, { terminated: false })
    provider.heldElsewhere.add(sessionId)
    const held = await send(sessionId, { model: 'claude-opus-4-7' })
    expect(held.status).toBe(409)
    expect(await held.json()).toMatchObject({ code: 'TEAM_TARGET_UNAVAILABLE' })
    provider.heldElsewhere.delete(sessionId)
  }, 40_000)

  it('edits a dormant member configuration by patching stored meta', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'claude-sonnet-4-6' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    await sm.unload(sessionId)
    expect(liveSessionsOf(sm).has(sessionId)).toBe(false)
    const send = (body: unknown) => app.request(
      `/sessions/${lead.id}/team/members/${sessionId}/config`,
      { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    )

    const set = await send({ model: 'claude-opus-4-7', effort: 'max', agent: 'scribe' })
    expect(set.status).toBe(200)
    expect(await set.json()).toMatchObject({
      session: { id: sessionId, model: 'claude-opus-4-7', effortLevel: 'max', agent: 'scribe' },
      team: { rootId: lead.id },
    })
    expect(store.get(sessionId)).toMatchObject({
      model: 'claude-opus-4-7', effortLevel: 'max', agent: 'scribe',
    })

    const cleared = await send({ model: null, effort: null, agent: null })
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).toMatchObject({ session: { id: sessionId, model: 'claude-sonnet-4-6' } })
    expect(sm.get(sessionId).model).toBe('claude-sonnet-4-6')
    expect(sm.get(sessionId).effortLevel).toBeUndefined()
    expect(sm.get(sessionId).agent).toBeUndefined()
    expect(sm.get(lead.id).model).toBe('claude-sonnet-4-6')

    const notices = (await sm.getTeamSnapshot(lead.id)).messages.filter(
      (message) => message.kind === 'notice' && message.from === 'worker'
        && message.text.includes('configuration was changed by the user'),
    )
    expect(notices).toHaveLength(2)
    expect(notices[0]!.text).toContain('(model → claude-opus-4-7, effort → max, agent → scribe)')
    expect(notices[1]!.text).toContain(
      '(model → claude-sonnet-4-6, effort → model default, agent → none)',
    )
  }, 40_000)

  it('rolls back already-applied live config fields when a later setter fails', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'claude-sonnet-4-6' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    const setAgentSpy = vi.spyOn(sm, 'setAgent')
    const setModelSpy = vi.spyOn(sm, 'setModel').mockRejectedValueOnce(new Error('model switch exploded'))
    let agentCalls: unknown[] = []
    let res: Response
    try {
      res = await app.request(`/sessions/${lead.id}/team/members/${sessionId}/config`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'scribe', model: 'claude-opus-4-7' }),
      })
      agentCalls = setAgentSpy.mock.calls.map((call) => call[1])
    } finally {
      setAgentSpy.mockRestore()
      setModelSpy.mockRestore()
    }

    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'TEAM_MEMBER_CONFIG_APPLY_FAILED' })
    // setAgent applied 'scribe', then setModel threw; rollback restores the agent.
    expect(agentCalls).toEqual(['scribe', null])
    expect(sm.get(sessionId).agent).toBeUndefined()
    expect(sm.get(sessionId).model).toBe('claude-sonnet-4-6')
    const notices = (await sm.getTeamSnapshot(lead.id)).messages.filter(
      (message) => message.kind === 'notice' && message.from === 'worker'
        && message.text.includes('configuration was changed'),
    )
    expect(notices).toHaveLength(0)
  }, 40_000)

  it('rolls back a partially applied model switch when setModel throws after switching', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'claude-sonnet-4-6' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker', model: 'claude-opus-4-7' })
    expect(sm.get(sessionId).model).toBe('claude-opus-4-7')
    const live = liveSessionOf(sm, sessionId)
    const originalSetModel = sm.setModel.bind(sm)
    let first = true
    const spy = vi.spyOn(sm, 'setModel').mockImplementation(async (id, model, effort) => {
      if (first) {
        first = false
        // Simulate the model landing before the effort apply/persist throws.
        ;(live.meta as { model?: string }).model = 'claude-sonnet-4-6'
        throw new Error('effort apply failed')
      }
      return originalSetModel(id, model, effort)
    })
    let res: Response
    try {
      res = await app.request(`/sessions/${lead.id}/team/members/${sessionId}/config`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-sonnet-4-6', effort: 'low' }),
      })
    } finally {
      spy.mockRestore()
    }
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'TEAM_MEMBER_CONFIG_APPLY_FAILED' })
    // The attempted (partially-applied) model step was rolled back to prev.
    expect(sm.get(sessionId).model).toBe('claude-opus-4-7')
  }, 40_000)

  it('refuses delivery to a dormant team target held by another host', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    await sm.unload(sessionId)
    provider.heldElsewhere.add(sessionId)
    await expect(sm.sendTeamMessageAsUser(lead.id, { to: 'worker', text: 'hello' }))
      .rejects.toMatchObject({ code: 'TEAM_TARGET_UNAVAILABLE' })
    const snap = await sm.getTeamSnapshot(lead.id)
    expect(snap.messages.at(-1)).toMatchObject({ from: 'lead', to: 'worker', delivered: false })
    expect(snap.messages.at(-1)?.error).toContain('another host instance')
    // The held session was never resumed locally.
    const live = liveSessionsOf(sm)
    expect(live.has(sessionId)).toBe(false)
    // Approval operations also refuse explicitly instead of a misleading 404.
    expect(() => sm.listPending(sessionId)).toThrow(/another host instance/)
    await expect(sm.decide(sessionId, 'p1', { behavior: 'allow' })).rejects.toMatchObject({
      status: 409,
      body: { error: { code: 'session/hosted-elsewhere' } },
    })
  })

  it('provisions a worktree-isolated teammate from the lead workspace HEAD', async () => {
    const repo = join(dir, 'repo')
    const mainHead = seedGitRepo(repo)
    const lead = await sm.create({ cwd: repo, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'dev', isolation: 'worktree' })
    const meta = store.get(sessionId)!
    expect(meta.teamName).toBe('dev')
    expect(meta.cwd).not.toBe(repo)
    expect(meta.worktree?.branch).toMatch(/^crw\//)
    expect(meta.worktree?.baseSha).toBe(mainHead)
    expect(meta.worktree?.path).toBe(meta.cwd)
    expect(existsSync(meta.cwd!)).toBe(true)
    expect(git(meta.cwd!, ['rev-parse', 'HEAD'])).toBe(mainHead)
    expect(readFileSync(join(meta.cwd!, 'a.txt'), 'utf8')).toContain('seed')

    // listAgents exposes the member's branch/worktree for the Team page + model.
    const agents = await sm.teamListAgents(lead.id)
    expect(agents.find((a) => a.name === 'dev')).toMatchObject({
      branch: meta.worktree!.branch,
      worktree: meta.worktree!.path,
    })
  }, 20_000)

  it('cuts a worktree teammate from the lead current worktree HEAD (not a stale main HEAD)', async () => {
    const repo = join(dir, 'repo')
    const mainHead = seedGitRepo(repo)
    const lead = await sm.create({ cwd: repo, model: 'test-model', isolateWorktree: true } as never)
    const leadWt = store.get(lead.id)!.worktree!
    expect(leadWt.path).toBeTruthy()
    // Advance the lead's own worktree branch past main.
    writeFileSync(join(leadWt.path!, 'lead.txt'), 'lead work\n')
    git(leadWt.path!, ['add', '-A'])
    git(leadWt.path!, ['commit', '--quiet', '-m', 'lead advance'])
    const leadHead = git(leadWt.path!, ['rev-parse', 'HEAD'])
    expect(leadHead).not.toBe(mainHead)

    await sm.setTeamMode(lead.id, true)
    const { sessionId } = await sm.spawnTeamMember(lead.id, { name: 'dev', isolation: 'worktree' })
    const meta = store.get(sessionId)!
    expect(meta.worktree?.baseSha).toBe(leadHead)
    expect(git(meta.cwd!, ['rev-parse', 'HEAD'])).toBe(leadHead)
    expect(readFileSync(join(meta.cwd!, 'lead.txt'), 'utf8')).toContain('lead work')
    // Main repo stayed where it was.
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(mainHead)
  }, 20_000)

  it('spawns a forked teammate that inherits the lead completed history', async () => {
    const lead = await sm.create({ cwd: dir, model: 'claude-sonnet-4-6' })
    await sm.setTeamMode(lead.id, true)
    await sm.send(lead.id, 'Explain the migration plan')
    mockHandles[0].emit({
      type: 'assistant', uuid: 'a-lead-1', parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'text', text: 'LEAD_ANSWER_PREFIX' }] },
    })
    mockHandles[0].emit({
      type: 'result', subtype: 'success', uuid: 'res-lead-1', session_id: lead.id,
      num_turns: 1, result: 'LEAD_ANSWER_PREFIX', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(() => Boolean(store.get(lead.id)?.lastTurnAt))).toBe(true)
    const leadInfoBefore = sm.get(lead.id)

    // The fake provider's history reader looks under CLAUDE_CONFIG_DIR; give
    // the lead a persisted JSONL log so preseedForkTranscript composes it.
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    const projectDir = join(dir, 'projects', encodeCwd(dir))
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, `${lead.id}.jsonl`), [
      JSON.stringify({
        type: 'user', uuid: 'u-lead-1', sessionId: lead.id, parent_tool_use_id: null,
        message: { role: 'user', content: 'Explain the migration plan' },
      }),
      JSON.stringify({
        type: 'assistant', uuid: 'a-lead-1', sessionId: lead.id, parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'LEAD_ANSWER_PREFIX' }] },
      }),
      '',
    ].join('\n'))

    try {
      const forked = await sm.spawnTeamMember(lead.id, {
        name: 'forked', context: 'fork', prompt: 'Continue from here',
      })
      const memberId = forked.sessionId
      expect(memberId).not.toBe(lead.id)
      expect(store.get(memberId)).toMatchObject({
        teamRootId: lead.id, teamName: 'forked', teamParentId: lead.id,
      })
      expect(store.get(memberId)?.teamMode).toBeUndefined()
      expect(sm.get(memberId).team).toMatchObject({
        rootId: lead.id, name: 'forked', role: 'member', enabled: true,
      })
      expect(sm.get(lead.id)).toMatchObject({ model: leadInfoBefore.model, team: leadInfoBefore.team })

      // The member handle forks the lead log (resume=lead + forkSession pin).
      const forkHandle = mockHandles.at(-1)!
      expect(forkHandle.options.resume).toBe(lead.id)
      expect(forkHandle.options.forkSession).toBe(true)
      expect((forkHandle.options as unknown as { forkFreshAgentSelection?: boolean }).forkFreshAgentSelection)
        .toBe(true)
      expect((forkHandle.options as unknown as { resumeSessionAt?: string }).resumeSessionAt).toBe('a-lead-1')
      expect(forkHandle.options.sessionId).toBe(memberId)
      expect(mockHandles).toHaveLength(2)

      // The member transcript carries the lead's completed history prefix + prompt.
      expect(await waitFor(() => historyText(sm, memberId).includes('LEAD_ANSWER_PREFIX'))).toBe(true)
      expect(historyText(sm, memberId)).toContain('Explain the migration plan')
      expect(await waitFor(() => teamFrames(sm, memberId).some(
        (frame) => frame.content === 'Team message from lead:\nContinue from here',
      ))).toBe(true)

      // team_spawn runs inside the lead's own turn: the fork cuts at the last
      // completed anchor and never copies the in-progress turn.
      await sm.send(lead.id, 'follow-up in progress')
      mockHandles[0].emit({
        type: 'assistant', uuid: 'a-lead-2', parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'LEAD_PARTIAL' }] },
      })
      const second = await sm.spawnTeamMember(lead.id, { name: 'forked2', context: 'fork' })
      const secondHandle = mockHandles.at(-1)!
      expect((secondHandle.options as unknown as { resumeSessionAt?: string }).resumeSessionAt).toBe('a-lead-1')
      expect((secondHandle.options as unknown as { forkFreshAgentSelection?: boolean }).forkFreshAgentSelection)
        .toBe(true)
      expect(second.sessionId).not.toBe(memberId)
      mockHandles[0].emit({
        type: 'result', subtype: 'success', uuid: 'res-lead-2', session_id: lead.id,
        num_turns: 1, result: 'LEAD_PARTIAL', is_error: false,
        usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
      })
    } finally {
      if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    }
  }, 40_000)

  it('refuses a fork spawn without a completed lead turn or with an unavailable transcript', async () => {
    const lead = await sm.create({ cwd: dir, model: 'claude-sonnet-4-6' })
    await sm.setTeamMode(lead.id, true)
    await expect(sm.spawnTeamMember(lead.id, { name: 'forked', context: 'fork' }))
      .rejects.toMatchObject({
        code: 'TEAM_FORK_UNAVAILABLE',
        status: 409,
        message: expect.stringContaining('no completed turns'),
      })
    expect(mockHandles).toHaveLength(1)
    expect(store.list().filter((meta) => meta.teamParentId === lead.id)).toHaveLength(0)

    await sm.send(lead.id, 'hello')
    mockHandles[0].emit({
      type: 'assistant', uuid: 'a-lead-refuse', parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    })
    mockHandles[0].emit({
      type: 'result', subtype: 'success', uuid: 'res-lead', session_id: lead.id,
      num_turns: 1, result: 'done', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(() => Boolean(store.get(lead.id)?.lastTurnAt))).toBe(true)
    const transcriptStore = transcriptOf(sm).transcriptStores.get(lead.id)!

    transcriptStore.degraded = true
    await expect(sm.spawnTeamMember(lead.id, { name: 'forked', context: 'fork' }))
      .rejects.toMatchObject({ code: 'TEAM_FORK_UNAVAILABLE', status: 409 })
    transcriptStore.degraded = false

    transcriptStore.rebuildAdmissionPending = true
    await expect(sm.spawnTeamMember(lead.id, { name: 'forked', context: 'fork' }))
      .rejects.toMatchObject({ code: 'TEAM_FORK_UNAVAILABLE', status: 409 })
    transcriptStore.rebuildAdmissionPending = false

    expect(mockHandles).toHaveLength(1)
    expect(store.list().filter((meta) => meta.teamParentId === lead.id)).toHaveLength(0)
  }, 40_000)

  it('maps a missing fork source or preseed admission error to TEAM_FORK_UNAVAILABLE and cleans up', async () => {
    const repo = join(dir, 'repo')
    seedGitRepo(repo)
    const lead = await sm.create({ cwd: repo, model: 'claude-sonnet-4-6' })
    await sm.setTeamMode(lead.id, true)
    await sm.send(lead.id, 'hello')
    mockHandles[0].emit({
      type: 'assistant', uuid: 'a-lead-refuse', parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    })
    mockHandles[0].emit({
      type: 'result', subtype: 'success', uuid: 'res-lead', session_id: lead.id,
      num_turns: 1, result: 'done', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(() => Boolean(store.get(lead.id)?.lastTurnAt))).toBe(true)

    const handlesBefore = mockHandles.length
    const spawnSpy = vi.spyOn(sm as unknown as { spawn: (...args: unknown[]) => unknown }, 'spawn')
      .mockImplementationOnce(() => {
        const err = new Error('no session log to fork from at /tmp/missing.jsonl')
        err.name = 'NativeSessionStorageError'
        Object.assign(err, { kind: 'missing' })
        throw err
      })
    try {
      await expect(sm.spawnTeamMember(lead.id, {
        name: 'forked', isolation: 'worktree', context: 'fork',
      })).rejects.toMatchObject({
        code: 'TEAM_FORK_UNAVAILABLE',
        status: 409,
        message: expect.stringContaining('no session log to fork from'),
      })
    } finally {
      spawnSpy.mockRestore()
    }
    expect(mockHandles).toHaveLength(handlesBefore)
    expect(store.list().filter((meta) => meta.teamParentId === lead.id)).toHaveLength(0)
    const worktreesDir = join(dir, 'worktrees')
    expect(existsSync(worktreesDir) ? readdirSync(worktreesDir) : []).toEqual([])
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain('worktrees')
    expect(git(repo, ['branch', '--list', 'crw/*'])).toContain('crw/')

    // A thrown HttpError from the transcript preseed maps to FORK_UNAVAILABLE too.
    const coordinator = transcriptOf(sm) as unknown as {
      preseedForkTranscript: (...args: unknown[]) => Promise<unknown>
    }
    const preseedSpy = vi.spyOn(coordinator, 'preseedForkTranscript')
      .mockRejectedValueOnce(new HttpError(423, 'transcript-degraded'))
    try {
      await expect(sm.spawnTeamMember(lead.id, { name: 'forked-two', context: 'fork' }))
        .rejects.toMatchObject({ code: 'TEAM_FORK_UNAVAILABLE', status: 409 })
    } finally {
      preseedSpy.mockRestore()
    }
    expect(mockHandles).toHaveLength(handlesBefore)

    // Unrelated spawn errors are not masked as TEAM_FORK_UNAVAILABLE.
    const otherSpy = vi.spyOn(sm as unknown as { spawn: (...args: unknown[]) => unknown }, 'spawn')
      .mockImplementationOnce(() => { throw new Error('spawn boom') })
    try {
      await expect(sm.spawnTeamMember(lead.id, { name: 'forked-three', context: 'fork' }))
        .rejects.toThrow('spawn boom')
    } finally {
      otherSpy.mockRestore()
    }
    expect(mockHandles).toHaveLength(handlesBefore)
    expect(store.list().filter((meta) => meta.teamParentId === lead.id)).toHaveLength(0)
  }, 40_000)

  it('cleans up the provisioned worktree when spawn fails (branch kept)', async () => {
    const repo = join(dir, 'repo')
    seedGitRepo(repo)
    const lead = await sm.create({ cwd: repo, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const spy = vi.spyOn(sm as unknown as { spawn: (...args: unknown[]) => unknown }, 'spawn')
      .mockImplementationOnce(() => { throw new Error('spawn boom') })
    try {
      await expect(sm.spawnTeamMember(lead.id, { name: 'dev', isolation: 'worktree' }))
        .rejects.toThrow('spawn boom')
    } finally {
      spy.mockRestore()
    }
    const worktreesDir = join(dir, 'worktrees')
    expect(existsSync(worktreesDir) ? readdirSync(worktreesDir) : []).toEqual([])
    expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain('worktrees')
    // Branch follows the existing keep-branch rule.
    expect(git(repo, ['branch', '--list', 'crw/*'])).toContain('crw/')
  }, 20_000)

  it('exposes worktree delivery status, merge and discard through REST and resets the member to the shared workspace', async () => {
    const repo = join(dir, 'repo')
    seedGitRepo(repo)
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: repo, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'dev', isolation: 'worktree' })
    const meta = store.get(memberId)!
    const wtDir = meta.cwd!
    expect(meta.worktree).toBeTruthy()

    // Member commits work on its own branch. (Stage the new file explicitly:
    // the test helper pins core.autocrlf=false while production git uses the
    // host config, so `add -A` would re-normalize the seeded a.txt too.)
    writeFileSync(join(wtDir, 'b.txt'), 'member work\n')
    git(wtDir, ['add', 'b.txt'])
    git(wtDir, ['commit', '--quiet', '-m', 'feat: b'])

    const statusRes = await app.request(`/sessions/${lead.id}/team/worktrees`)
    expect(statusRes.status).toBe(200)
    const status = await statusRes.json() as TeamWorktreeStatus
    expect(status.target).toMatchObject({
      sessionId: lead.id, cwd: repo, branch: git(repo, ['symbolic-ref', '--short', 'HEAD']), dirty: false,
    })
    expect(status.worktrees).toHaveLength(1)
    expect(status.worktrees[0]).toMatchObject({
      memberId,
      name: 'dev',
      branch: meta.worktree!.branch,
      path: wtDir,
      ahead: 1,
      behind: 0,
      merged: false,
      available: true,
      worktreeExists: true,
      busy: false,
    })

    // Any member id resolves to the team root for status.
    const memberStatus = await app.request(`/sessions/${memberId}/team/worktrees`)
    expect(memberStatus.status).toBe(200)
    expect((await memberStatus.json() as TeamWorktreeStatus).worktrees).toHaveLength(1)

    // REST body validation runs before touching git.
    const badMerge = await app.request(`/sessions/${lead.id}/team/worktrees/${memberId}/merge`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commitUncommitted: 'yes' }),
    })
    expect(badMerge.status).toBe(400)
    expect(await badMerge.json()).toMatchObject({ code: 'TEAM_WORKTREE_INVALID' })
    const badMessage = await app.request(`/sessions/${lead.id}/team/worktrees/${memberId}/merge`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 12 }),
    })
    expect(badMessage.status).toBe(400)
    const badDiscard = await app.request(`/sessions/${lead.id}/team/worktrees/${memberId}/discard`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    })
    expect(badDiscard.status).toBe(400)
    expect(await badDiscard.json()).toMatchObject({ code: 'TEAM_WORKTREE_CONFIRM_REQUIRED' })
    const unknownMember = await app.request(`/sessions/${lead.id}/team/worktrees/not-a-member/merge`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    })
    expect(unknownMember.status).toBe(404)
    expect(await unknownMember.json()).toMatchObject({ code: 'TEAM_MEMBER_NOT_FOUND' })

    const mergeRes = await app.request(`/sessions/${lead.id}/team/worktrees/${memberId}/merge`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    })
    expect(mergeRes.status).toBe(200)
    const merged = await mergeRes.json() as TeamWorktreeMergeResult
    expect(merged).toMatchObject({
      merged: true, alreadyMerged: false, memberId, branch: meta.worktree!.branch, files: 1,
    })
    expect(existsSync(join(repo, 'b.txt'))).toBe(true)
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(merged.headSha)

    const afterMerge = await (await app.request(`/sessions/${lead.id}/team/worktrees`)).json() as TeamWorktreeStatus
    expect(afterMerge.worktrees[0]).toMatchObject({ ahead: 0, merged: true })

    const discardRes = await app.request(`/sessions/${lead.id}/team/worktrees/${memberId}/discard`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }),
    })
    expect(discardRes.status).toBe(200)
    const discarded = await discardRes.json() as TeamWorktreeDiscardResult
    expect(discarded).toMatchObject({
      memberId,
      branch: meta.worktree!.branch,
      branchDeleted: true,
      worktreeRemoved: true,
      merged: true,
      discardedCommits: 0,
      discardedDirtyFiles: 0,
      cwd: repo,
    })
    expect(existsSync(wtDir)).toBe(false)
    const updated = store.get(memberId)!
    expect(updated.cwd).toBe(repo)
    expect(updated.worktree).toBeUndefined()
    expect(updated.slept).toBe(true) // live idle member was slept before cleanup
    expect(git(repo, ['branch', '--list', meta.worktree!.branch])).toBe('')

    // Next resume runs in the shared workspace with no worktree recreated.
    const resumed = await sm.resume(memberId)
    expect(resumed.cwd).toBe(repo)
    expect(store.get(memberId)!.worktree).toBeUndefined()
    expect(existsSync(wtDir)).toBe(false)
    const statusAfter = await (await app.request(`/sessions/${lead.id}/team/worktrees`)).json() as TeamWorktreeStatus
    expect(statusAfter.worktrees).toEqual([])
  }, 40_000)

  it('wires worktreeStatus / mergeWorktree / discardWorktree through the team tool port and auto-fills report branch', async () => {
    const repo = join(dir, 'repo')
    seedGitRepo(repo)
    const lead = await sm.create({ cwd: repo, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'dev', isolation: 'worktree' })
    const meta = store.get(memberId)!
    const port = (sm as unknown as { teamToolPort: TeamToolPort }).teamToolPort

    writeFileSync(join(meta.cwd!, 'b.txt'), 'port work\n')
    git(meta.cwd!, ['add', 'b.txt'])
    git(meta.cwd!, ['commit', '--quiet', '-m', 'feat: port'])

    // team_report auto-fills evidence.branch from the member's worktree branch.
    await sm.teamCreateTask(lead.id, { subject: 'port task', owner: 'dev' })
    await sm.teamUpdateTask(memberId, { taskId: 'task-1', action: 'claim' })
    const reported = await port.reportTask(memberId, { taskId: 'task-1', outcome: 'done', summary: 'done' })
    expect(reported.report?.evidence).toEqual({ branch: meta.worktree!.branch })

    const status = await port.worktreeStatus(lead.id, { member: 'dev' })
    expect(status.worktrees).toHaveLength(1)
    expect(status.worktrees[0]).toMatchObject({ memberId, ahead: 1, branch: meta.worktree!.branch })

    const merged = await port.mergeWorktree(lead.id, { member: 'dev' })
    expect(merged).toMatchObject({ merged: true, memberId })
    expect(existsSync(join(repo, 'b.txt'))).toBe(true)

    // TeamError crosses the port as TeamToolError with the stable code.
    await expect(port.discardWorktree(lead.id, { member: 'dev', confirm: false })).rejects
      .toMatchObject({ code: 'TEAM_WORKTREE_CONFIRM_REQUIRED' })
    const discarded = await port.discardWorktree(lead.id, { member: 'dev', confirm: true })
    expect(discarded).toMatchObject({ memberId, branchDeleted: true, worktreeRemoved: true, merged: true })
  }, 40_000)

  it('answers the empty worktree shape for a plain or disabled team session', async () => {
    const app = routerApp(sm)
    const repo = join(dir, 'repo')
    seedGitRepo(repo)
    const plain = await sm.create({ cwd: repo, model: 'test-model' })
    const plainRes = await app.request(`/sessions/${plain.id}/team/worktrees`)
    expect(plainRes.status).toBe(200)
    expect(await plainRes.json()).toEqual({ target: null, worktrees: [] })

    await sm.setTeamMode(plain.id, true)
    await sm.spawnTeamMember(plain.id, { name: 'dev', isolation: 'worktree' })
    await sm.setTeamMode(plain.id, false)
    const disabledRes = await app.request(`/sessions/${plain.id}/team/worktrees`)
    expect(disabledRes.status).toBe(200)
    expect(await disabledRes.json()).toEqual({ target: null, worktrees: [] })
  }, 30_000)

  it('serializes discard against a concurrent resume so the member lands in the shared workspace', async () => {
    const repo = join(dir, 'repo')
    seedGitRepo(repo)
    const lead = await sm.create({ cwd: repo, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'dev', isolation: 'worktree' })
    const meta = store.get(memberId)!
    const wtDir = meta.cwd!
    expect(meta.worktree).toBeTruthy()

    // Member is live and idle (no prompt was delivered). Fire discard and
    // resume concurrently: whichever grabs the member op lock first, the loser
    // reads the updated meta (shared cwd, no worktree) and the member never
    // re-spawns onto the deleted worktree.
    const [discarded] = await Promise.all([
      sm.discardTeamWorktreeAsUser(lead.id, memberId, { confirm: true }),
      sm.resume(memberId),
    ])
    expect(discarded).toMatchObject({
      memberId,
      branch: meta.worktree!.branch,
      branchDeleted: true,
      worktreeRemoved: true,
      cwd: repo,
    })
    expect(existsSync(wtDir)).toBe(false)
    const after = store.get(memberId)!
    expect(after.worktree).toBeUndefined()
    expect(after.cwd).toBe(repo)
    const liveAfter = liveSessionsOf(sm).get(memberId)
    if (liveAfter) expect(liveAfter.meta.cwd).toBe(repo)

    // A later resume stays in the shared workspace and never rebuilds a worktree.
    const resumed = await sm.resume(memberId)
    expect(resumed.cwd).toBe(repo)
    expect(store.get(memberId)!.worktree).toBeUndefined()
    expect(existsSync(wtDir)).toBe(false)
    const status = await sm.teamWorktreeStatusAsUser(lead.id)
    expect(status.worktrees).toEqual([])
  }, 40_000)

  it('treats a member hosted in another host as busy for worktree status, merge and discard', async () => {
    const repo = join(dir, 'repo')
    seedGitRepo(repo)
    const lead = await sm.create({ cwd: repo, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'dev', isolation: 'worktree' })
    const meta = store.get(memberId)!
    const wtDir = meta.cwd!
    writeFileSync(join(wtDir, 'b.txt'), 'x\n')
    git(wtDir, ['add', 'b.txt'])
    git(wtDir, ['commit', '--quiet', '-m', 'feat'])
    const headBefore = git(repo, ['rev-parse', 'HEAD'])

    // Dormant member whose writer lease is held by another host instance.
    await sm.unload(memberId)
    provider.heldElsewhere.add(memberId)

    const status = await sm.teamWorktreeStatusAsUser(lead.id)
    expect(status.worktrees[0]).toMatchObject({ memberId, available: true, busy: true })

    await expect(sm.mergeTeamWorktreeAsUser(lead.id, memberId, {})).rejects
      .toMatchObject({ code: 'TEAM_WORKTREE_BUSY' })
    await expect(sm.discardTeamWorktreeAsUser(lead.id, memberId, { confirm: true })).rejects
      .toMatchObject({ code: 'TEAM_WORKTREE_BUSY' })

    // No side effects: HEAD, worktree dir, branch and meta are intact.
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(headBefore)
    expect(existsSync(wtDir)).toBe(true)
    expect(git(repo, ['branch', '--list', meta.worktree!.branch])).toContain(meta.worktree!.branch)
    expect(store.get(memberId)!.worktree).toBeTruthy()
    expect(existsSync(join(repo, 'b.txt'))).toBe(false)
  }, 40_000)

  it('migrates the team to the replacement session when the lead is cleared', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const shared = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    const dormant = await sm.spawnTeamMember(lead.id, { name: 'sleeper' })
    await sm.unload(dormant.sessionId)
    const task = await sm.teamCreateTask(lead.id, { subject: 'migrated task', owner: 'worker' })
    await sm.teamSendMessage(lead.id, { to: 'worker', text: 'hello team' })
    const before = await sm.getTeamSnapshot(lead.id)
    expect(before.tasks).toHaveLength(1)

    const next = await sm.clear(lead.id)
    expect(next.id).not.toBe(lead.id)
    // Old X is gone and its store file moved; nothing lingers under the old id.
    expect(store.get(lead.id)).toBeUndefined()
    expect(liveSessionsOf(sm).has(lead.id)).toBe(false)
    expect(existsSync(join(dir, 'teams', `${lead.id}.json`))).toBe(false)
    expect(existsSync(join(dir, 'teams', `${next.id}.json`))).toBe(true)

    // Y is the new lead root with Team mode preserved and the team projection.
    expect(store.get(next.id)).toMatchObject({
      teamRootId: next.id, teamName: 'lead', teamMode: true,
    })
    expect(sm.get(next.id).team).toEqual({ rootId: next.id, name: 'lead', role: 'lead', enabled: true })

    // Members were rehomed (live and dormant) and keep their names.
    expect(store.get(shared.sessionId)).toMatchObject({ teamRootId: next.id, teamParentId: next.id, teamName: 'worker' })
    expect(store.get(dormant.sessionId)).toMatchObject({ teamRootId: next.id, teamParentId: next.id, teamName: 'sleeper' })
    expect(sm.get(shared.sessionId).team).toMatchObject({ rootId: next.id, name: 'worker', role: 'member', enabled: true })

    // Tasks, messages and the snapshot revision are retained under Y.
    const after = await sm.getTeamSnapshot(next.id)
    expect(after).toMatchObject({ rootId: next.id, enabled: true, rev: before.rev })
    expect(after.tasks.map((t) => t.subject)).toEqual(['migrated task'])
    expect(after.tasks[0]).toMatchObject({ id: task.id, owner: 'worker' })
    expect(after.messages.some((m) => m.text === 'hello team')).toBe(true)

    // The dormant member resumes against the new root; lead tools work on Y.
    const resumed = await sm.resume(dormant.sessionId)
    expect(resumed.team).toMatchObject({ rootId: next.id, name: 'sleeper', role: 'member' })
    const port = (sm as unknown as { teamToolPort: TeamToolPort }).teamToolPort
    expect(port.context(shared.sessionId)).toMatchObject({
      rootId: next.id, name: 'worker', role: 'member', enabled: true,
    })
    expect((await sm.teamListAgents(next.id)).map((a) => a.name).sort()).toEqual(['lead', 'sleeper', 'worker'])
  }, 40_000)

  it('refuses to clear a lead whose team store is corrupt or busy with zero side effects', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    const teamsDir = join(dir, 'teams')
    const file = join(teamsDir, `${lead.id}.json`)
    await writeFileSync(file, 'not-json', 'utf8')
    const liveBefore = liveSessionsOf(sm).size

    await expect(sm.clear(lead.id)).rejects.toMatchObject({ code: 'TEAM_STORE_CORRUPT', status: 409 })
    // Zero side effects: X stays live and bound, members untouched, no
    // replacement spawned and the corrupt file is not overwritten.
    expect(liveSessionsOf(sm).has(lead.id)).toBe(true)
    expect(liveSessionsOf(sm).size).toBe(liveBefore)
    expect(store.get(lead.id)?.teamRootId).toBe(lead.id)
    expect(store.get(memberId)?.teamRootId).toBe(lead.id)
    expect(readFileSync(file, 'utf8')).toBe('not-json')

    // Busy (lock held by another host instance): refused before any side
    // effect too. A fresh lead has no cached revision, so the read takes the lock.
    const busyLead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(busyLead.id, true)
    const busyFile = join(teamsDir, `${busyLead.id}.json`)
    await writeFileSync(`${busyFile}.lock`, JSON.stringify({
      v: 1, pid: process.pid, hostname: 'other-host', token: 't', mechanism: 'pidfile', createdAt: Date.now(),
    }), 'utf8')
    const busyBefore = liveSessionsOf(sm).size
    await expect(sm.clear(busyLead.id)).rejects.toMatchObject({ code: 'TEAM_STORE_BUSY', status: 409 })
    expect(liveSessionsOf(sm).has(busyLead.id)).toBe(true)
    expect(liveSessionsOf(sm).size).toBe(busyBefore)
    expect(store.get(busyLead.id)?.teamRootId).toBe(busyLead.id)
    expect(existsSync(join(teamsDir, `${busyLead.id}.json`))).toBe(true)
  }, 40_000)

  it('preserves a disabled team binding and board across a lead /clear migration', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    await sm.teamCreateTask(lead.id, { subject: 'kept while disabled' })
    await sm.setTeamMode(lead.id, false)

    const next = await sm.clear(lead.id)
    expect(next.id).not.toBe(lead.id)
    expect(store.get(next.id)).toMatchObject({ teamRootId: next.id, teamName: 'lead', teamMode: false })
    expect(store.get(memberId)!.teamRootId).toBe(next.id)
    const snapshot = await sm.getTeamSnapshot(next.id)
    expect(snapshot).toMatchObject({ rootId: next.id, enabled: false })
    expect(snapshot.tasks.map((t) => t.subject)).toEqual(['kept while disabled'])
    // Re-enabling Team mode on the new lead keeps using the migrated board.
    await sm.setTeamMode(next.id, true)
    expect((await sm.getTeamSnapshot(next.id)).enabled).toBe(true)
  }, 40_000)

  it('serializes a lead clear against a concurrent disband without a lock-order deadlock', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    await sm.spawnTeamMember(lead.id, { name: 'worker' })
    // Both paths take opLock(root) -> runExclusive(root) -> member opLocks;
    // the reverse order used to deadlock under concurrency.
    const [clearRes, disbandRes] = await Promise.allSettled([
      sm.clear(lead.id),
      sm.disbandTeamAsUser(lead.id),
    ])
    expect(clearRes.status).toBe('fulfilled')
    if (clearRes.status === 'fulfilled') {
      // Whichever operation won, the replacement is never left half-bound.
      const next = clearRes.value
      const meta = store.get(next.id)
      expect(meta?.teamRootId === next.id || meta?.teamRootId === undefined).toBe(true)
    }
    if (disbandRes.status === 'fulfilled') {
      expect(disbandRes.value.session.team).toBeUndefined()
    }
  }, 40_000)

  it('migrates the team on a permanent lead clear and on the seeded/compact clear path', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    await sm.teamCreateTask(lead.id, { subject: 'permanent task' })

    const next = await sm.clear(lead.id, { deleteTranscript: true })
    expect(next.id).not.toBe(lead.id)
    expect(store.get(lead.id)).toBeUndefined()
    expect(liveSessionsOf(sm).has(lead.id)).toBe(false)
    expect(store.get(next.id)).toMatchObject({ teamRootId: next.id, teamName: 'lead', teamMode: true })
    expect(store.get(memberId)!.teamRootId).toBe(next.id)
    expect((await sm.getTeamSnapshot(next.id)).tasks.map((t) => t.subject)).toEqual(['permanent task'])
    expect(existsSync(join(dir, 'teams', `${lead.id}.json`))).toBe(false)

    // Seeded clear (handoff/compact continuation) migrates the same way.
    await sm.teamCreateTask(next.id, { subject: 'seeded task' })
    const seeded = await sm.clear(next.id, { seedText: '# Summary\nHandoff', handoff: true })
    expect(seeded.id).not.toBe(next.id)
    expect(store.get(next.id)).toBeUndefined()
    expect(store.get(seeded.id)).toMatchObject({ teamRootId: seeded.id, teamName: 'lead', teamMode: true })
    expect(store.get(memberId)!.teamRootId).toBe(seeded.id)
    expect((await sm.getTeamSnapshot(seeded.id)).tasks.map((t) => t.subject))
      .toEqual(['permanent task', 'seeded task'])
  }, 60_000)

  it('a permanent-clear retry after a post-unload failure keeps the migrated team mode and board', async () => {
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'worker' })
    await sm.teamCreateTask(lead.id, { subject: 'survives retry' })
    const smPrivate = sm as unknown as {
      deleteProviderTranscript: (providerName: string, id: string, opts: { single: boolean }) => Promise<boolean>
    }
    // Fail AFTER unload: the team migration already moved X→Y, and X is
    // restored only in the store (no live handle), the retry case that used to
    // re-bind Y with teamMode:false.
    const transcriptSpy = vi.spyOn(smPrivate, 'deleteProviderTranscript')
      .mockRejectedValueOnce(new Error('transcript delete failed'))
    try {
      await expect(sm.clear(lead.id, { deleteTranscript: true }))
        .rejects.toThrow('transcript delete failed')
    } finally {
      transcriptSpy.mockRestore()
    }
    const replacementIds = [...liveSessionsOf(sm).keys()].filter((id) => id !== memberId && id !== lead.id)
    const replacement = replacementIds[0]!
    expect(liveSessionsOf(sm).has(lead.id)).toBe(false)
    expect(store.get(lead.id)).toBeDefined()
    expect(store.get(replacement)).toMatchObject({
      teamRootId: replacement, teamName: 'lead', teamMode: true,
    })

    const retried = await sm.clear(lead.id, { deleteTranscript: true })
    expect(retried.id).toBe(replacement)
    expect(store.get(lead.id)).toBeUndefined()
    expect(liveSessionsOf(sm).has(lead.id)).toBe(false)
    expect(store.get(replacement)).toMatchObject({
      teamRootId: replacement, teamName: 'lead', teamMode: true,
    })
    expect(store.get(memberId)!.teamRootId).toBe(replacement)
    const snapshot = await sm.getTeamSnapshot(replacement)
    expect(snapshot).toMatchObject({ rootId: replacement, enabled: true })
    expect(snapshot.tasks.map((t) => t.subject)).toEqual(['survives retry'])
    expect(existsSync(join(dir, 'teams', `${lead.id}.json`))).toBe(false)
    expect(existsSync(join(dir, 'teams', `${replacement}.json`))).toBe(true)
  }, 60_000)

  it('exposes graceful shutdown over REST + the team tool port, then disbands through REST', async () => {
    const app = routerApp(sm)
    const lead = await sm.create({ cwd: dir, model: 'test-model' })
    await sm.setTeamMode(lead.id, true)
    const { sessionId: memberId } = await sm.spawnTeamMember(lead.id, { name: 'dev', prompt: 'Start' })
    const port = (sm as unknown as { teamToolPort: TeamToolPort }).teamToolPort

    // Route validation before touching the team.
    const badReason = await app.request(`/sessions/${lead.id}/team/members/${memberId}/shutdown-request`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'x'.repeat(501) }),
    })
    expect(badReason.status).toBe(400)
    expect(await badReason.json()).toMatchObject({ code: 'TEAM_SHUTDOWN_INVALID' })
    const unknownMember = await app.request(`/sessions/${lead.id}/team/members/not-a-member/shutdown-request`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    })
    expect(unknownMember.status).toBe(404)

    // Request shutdown via REST (member id resolves to the team root). The
    // member is mid-turn, so the notice queues in its inbox.
    const created = await app.request(`/sessions/${memberId}/team/members/${memberId}/shutdown-request`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'wrap up' }),
    })
    expect(created.status).toBe(200)
    const createdBody = await created.json() as { request: TeamShutdownRequest; team: TeamSnapshot }
    expect(createdBody.request).toMatchObject({
      memberId, memberName: 'dev', state: 'pending', reason: 'wrap up',
    })
    expect(createdBody.team.shutdownRequests?.map((r) => r.id)).toEqual([createdBody.request.id])

    // The member approves through the tool port; the lead gets the notice.
    const approved = await port.respondShutdown(memberId, {
      requestId: createdBody.request.id, decision: 'approve',
    })
    expect(approved.state).toBe('approved')
    expect(await waitFor(() => historyText(sm, lead.id).includes('approved shutdown request'))).toBe(true)

    // The member's turn settles: the approved shutdown auto-sleeps it, removes
    // the request and notifies the lead with the shutdown-completed notice (no
    // generic completion notice).
    mockHandles[1].emit({
      type: 'result', subtype: 'success', uuid: 'res-shutdown', session_id: memberId,
      num_turns: 1, result: 'wrapped up', is_error: false,
      usage: { input_tokens: 1, iterations: [] }, modelUsage: {},
    })
    expect(await waitFor(() => store.get(memberId)?.slept === true)).toBe(true)
    expect(liveSessionsOf(sm).has(memberId)).toBe(false)
    expect(await waitFor(async () => {
      const snap = await sm.getTeamSnapshot(lead.id)
      return snap.shutdownRequests === undefined
        && snap.messages.some((m) => m.text.includes('shut down and is now asleep'))
    })).toBe(true)
    const snap = await sm.getTeamSnapshot(lead.id)
    expect(snap.messages.some((m) => m.text.includes('finished a turn'))).toBe(false)

    // Disband: requires confirm: true.
    const noConfirm = await app.request(`/sessions/${lead.id}/team/disband`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    })
    expect(noConfirm.status).toBe(400)
    expect(await noConfirm.json()).toMatchObject({ code: 'TEAM_DISBAND_CONFIRM_REQUIRED' })
    const disbanded = await app.request(`/sessions/${lead.id}/team/disband`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }),
    })
    expect(disbanded.status).toBe(200)
    const disbandBody = await disbanded.json() as {
      session: { id: string; team?: unknown }
      team: TeamSnapshot
    }
    expect(disbandBody.session.id).toBe(lead.id)
    expect(disbandBody.session.team).toBeUndefined()
    expect(disbandBody.team).toMatchObject({ enabled: false, tasks: [], messages: [] })
    expect(store.get(lead.id)?.teamMode).toBeUndefined()
    expect(store.get(memberId)).toBeUndefined()
    expect(existsSync(join(dir, 'teams', `${lead.id}.json`))).toBe(false)
    // The lead session survives disband; only the team is gone.
    expect(liveSessionsOf(sm).has(lead.id)).toBe(true)
  }, 40_000)
})