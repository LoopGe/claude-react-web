import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { HttpError } from './errors.js'
import { SessionOpLock } from './session-op-lock.js'
import { SessionControlService, type SessionControlHost } from './session-control.js'
import { makeTestHandle, makeTestSession, TEST_SPAWN_PROFILE } from './__test-utils__/session.js'
import { config as defaultConfig, __setConfigForTest } from './config.js'
import type { Options } from '../shared/sdk-shapes/index.js'
import type { ContributionRegistry } from './session-contributions/registry.js'
import type { PluginSessionSettingsContribution } from '../shared/app-plugins/contributions.js'
import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'
import type { Session } from './session-types.js'
import type { SessionMeta } from './session-meta.js'

function makeControl(opts: {
  sessions?: Session[]
  stored?: SessionMeta[]
  agentStore?: AgentStoreReadSurface
  selection?: string[]
  validateMemory?: (session: Session, pluginId: string, settings: Record<string, unknown>) => Promise<void>
} = {}) {
  const sessions = new Map<string, Session>()
  const stored = new Map<string, SessionMeta>()
  for (const s of opts.sessions ?? []) sessions.set(s.meta.id, s)
  for (const m of opts.stored ?? []) stored.set(m.id, m)
  const selection = opts.selection ?? ['p1', 'p2']
  const contributionRegistry = {
    selectionTokens: () => [...selection],
  } as unknown as ContributionRegistry
  const host: SessionControlHost = {
    getSession: (id) => sessions.get(id),
    requireLive: (id) => {
      const s = sessions.get(id)
      if (!s) throw new HttpError(404, `session ${id} not found`)
      return s
    },
    getStoredMeta: (id) => stored.get(id),
    patchStoredMeta: (id, patch) => {
      const current = stored.get(id)
      if (!current) return undefined
      const next = { ...current, ...patch }
      stored.set(id, next)
      return next
    },
    requireHandleMethod: (s, method, action) => {
      const fn = s.services.handle[method]
      if (typeof fn !== 'function') throw new HttpError(501, `provider ${s.meta.provider} does not support ${action}`)
      return fn.bind(s.services.handle) as never
    },
    patchMeta: (s, patch) => Object.assign(s.meta, patch),
    touchMeta: vi.fn(),
    updateMeta: (s, patch) => {
      Object.assign(s.meta, patch)
      return { ...s.meta } as never
    },
    persist: vi.fn(),
    info: vi.fn((s) => ({ ...s.meta } as never)),
    infoFromMeta: vi.fn((m) => ({ ...m } as never)),
    broadcastGlobal: vi.fn(),
    assertRebuildAdmission: vi.fn(),
    supportedCommands: vi.fn(async () => ['/cmd']),
    broadcastCommandsChanged: vi.fn(),
    allSessions: () => sessions.values(),
    isDeleteTombstoned: vi.fn(() => false),
    respawnInPlace: vi.fn(async () => {}),
    unload: vi.fn(async () => {}),
    removeSnapshotStore: vi.fn(),
    captureGitHead: vi.fn(),
  }
  const spawnOptions = {
    buildResumeOptions: vi.fn(async (): Promise<Options> => ({})),
  }
  const control = new SessionControlService({
    opLock: new SessionOpLock(),
    agentStore: opts.agentStore,
    contributionRegistry,
    spawnOptions,
    validateMemoryProviderSettings: opts.validateMemory,
    host,
  })
  return { control, host, sessions, stored, contributionRegistry, spawnOptions }
}

// Phase B tests exercise library methods on the fake host.

function profileSession(overrides: Partial<Session['meta']> = {}) {
  const profile = {
    ...TEST_SPAWN_PROFILE,
    modelCapabilities: {
      m1: { thinking: true, reasoningEfforts: { low: 'low', high: 'high' }, defaultEffort: 'low', fastMode: true },
      m2: { thinking: false, reasoningEfforts: false, fastMode: false },
    },
  }
  const session = makeTestSession({
    meta: { id: 's1', provider: 'test', model: 'm1', ...overrides },
    capabilities: { spawnProfile: profile as never },
  })
  return session
}

describe('SessionControlService settings', () => {
  it('setModel validates the target effort, forwards model then effort and refreshes derived state', async () => {
    const session = profileSession()
    const setModel = vi.fn(async () => {})
    const applyFlagSettings = vi.fn(async () => {})
    session.services.handle = makeTestHandle({
      setModel,
      applyFlagSettings,
      getEffectiveSettings: () => ({ model: 'm1', permissionMode: 'default', effortLevel: 'high', agent: null }),
    })
    const { control } = makeControl({ sessions: [session] })

    const updated = await control.setModel('s1', 'm1', 'high')
    expect(setModel).toHaveBeenCalledWith('m1')
    expect(applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'high' })
    expect(updated).toMatchObject({ model: 'm1', effortLevel: 'high' })
    expect(session.runtime.capabilities.effortOptions?.map((e) => e.id)).toEqual(['low', 'high'])

    setModel.mockClear()
    applyFlagSettings.mockClear()
    await expect(control.setModel('s1', 'm1', 'max' as never)).rejects.toThrow(/does not offer reasoning level/)
    expect(setModel).not.toHaveBeenCalled()
  })

  it('setModel clears stale effort options on model switch and refuses a provider failure without patch', async () => {
    const session = profileSession({ effortLevel: 'high' })
    session.runtime.capabilities.effortOptions = [{ id: 'low', name: 'Low' }]
    const setModel = vi.fn(async () => { throw new Error('refused') })
    session.services.handle = makeTestHandle({ setModel })
    const { control } = makeControl({ sessions: [session] })
    await expect(control.setModel('s1', 'm2')).rejects.toThrow('refused')
    expect(session.meta.model).toBe('m1')
    expect(session.meta.effortLevel).toBe('high')
  })

  it('setEffortLevel validates the model offer before forwarding and accepts null clear', async () => {
    const session = profileSession()
    const applyFlagSettings = vi.fn(async () => {})
    session.services.handle = makeTestHandle({ applyFlagSettings })
    const { control, host } = makeControl({ sessions: [session] })

    await expect(control.setEffortLevel('s1', 'max' as never)).rejects.toThrow(/does not offer reasoning level/)
    expect(applyFlagSettings).not.toHaveBeenCalled()

    const updated = await control.setEffortLevel('s1', 'low')
    expect(applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'low' })
    expect(updated).toMatchObject({ effortLevel: 'low' })

    await control.setEffortLevel('s1', null)
    expect(applyFlagSettings).toHaveBeenLastCalledWith({ effortLevel: null })
    expect(session.meta.effortLevel).toBeUndefined()
    expect(host.touchMeta).toHaveBeenCalled()
  })

  it('setAgent rejects unusable agents and applies usable agents through applyFlagSettings', async () => {
    const agentStore: AgentStoreReadSurface = {
      get: (name: string) => name === 'off' || name === 'reviewer'
        ? { name, enabled: name === 'reviewer', description: 'd', prompt: 'p', tools: [], disallowedTools: [], mcpServers: [], skills: [], memory: undefined, model: undefined, permissionMode: undefined, hooks: undefined, createdAt: 0, updatedAt: 0 }
        : undefined,
      has: (name: string) => name === 'off' || name === 'reviewer',
      list: () => [],
      getEnabledDefinitions: () => ({}),
    } as unknown as AgentStoreReadSurface
    const session = profileSession()
    const applyFlagSettings = vi.fn(async () => {})
    session.services.handle = makeTestHandle({ applyFlagSettings })
    const { control } = makeControl({ sessions: [session], agentStore })

    await expect(control.setAgent('s1', 'ghost')).rejects.toThrow(/is not defined/)
    await expect(control.setAgent('s1', 'off')).rejects.toThrow(/is disabled/)
    expect(applyFlagSettings).not.toHaveBeenCalled()

    await control.setAgent('s1', 'reviewer')
    expect(applyFlagSettings).toHaveBeenCalledWith({ agent: 'reviewer' })
    await control.setAgent('s1', null)
    expect(applyFlagSettings).toHaveBeenLastCalledWith({ agent: null })
  })

  it('setThinking maps adaptive/disabled/enabled and forwards explicit display clearing', async () => {
    const session = profileSession()
    const setMaxThinkingTokens = vi.fn(async () => {})
    session.services.handle = makeTestHandle({ setMaxThinkingTokens })
    const { control } = makeControl({ sessions: [session] })

    await control.setThinking('s1', { type: 'adaptive' })
    expect(setMaxThinkingTokens).toHaveBeenLastCalledWith(null, undefined)
    await control.setThinking('s1', { type: 'disabled' })
    expect(setMaxThinkingTokens).toHaveBeenLastCalledWith(0, undefined)
    await control.setThinking('s1', { type: 'enabled', budgetTokens: 1024, display: 'omitted' })
    expect(setMaxThinkingTokens).toHaveBeenLastCalledWith(1024, 'omitted')
    await control.setThinking('s1', { type: 'adaptive' }, { clearDisplay: true })
    expect(setMaxThinkingTokens).toHaveBeenLastCalledWith(null, null)
    await expect(control.setThinking('s1', { type: 'enabled' })).rejects.toThrow(/budgetTokens/)
  })

  it('setPermissionMode keeps local mode when the provider rejects', async () => {
    const session = profileSession()
    const setPermissionMode = vi.fn(async () => { throw new Error('SDK boom') })
    session.services.handle = makeTestHandle({ setPermissionMode })
    const { control, host } = makeControl({ sessions: [session] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const updated = await control.setPermissionMode('s1', 'acceptEdits')
    warn.mockRestore()
    expect(updated.permissionMode).toBe('acceptEdits')
    expect(session.meta.permissionMode).toBe('acceptEdits')
    expect(host.persist).toHaveBeenCalled()
  })

  it('normalizes hooks and reads live/dormant hooks', async () => {
    const session = profileSession()
    const applyFlagSettings = vi.fn(async () => {})
    session.services.handle = makeTestHandle({ applyFlagSettings })
    const { control } = makeControl({ sessions: [session] })
    const hooks = { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } as never
    const result = await control.applyHooks('s1', hooks)
    expect(result.hooks).toBe(hooks)
    expect(applyFlagSettings).toHaveBeenCalled()
    expect(control.getHooks('s1').hooks).toBe(hooks)
    expect(() => control.getHooks('missing')).toThrow(HttpError)
  })

  it('updates task budget and prefs for live and dormant sessions', async () => {
    const session = profileSession()
    const { control, stored, host } = makeControl({ sessions: [session] })
    await control.setTaskBudget('s1', { total: 1000 })
    expect(session.meta.taskBudget).toEqual({ total: 1000 })
    await control.setPrefs('s1', { showPinnedUserMessage: true, autoRecap: false })
    expect(session.meta.showPinnedUserMessage).toBe(true)
    expect(session.meta.autoRecap).toBe(false)

    stored.set('dormant', { id: 'dormant', provider: 'test', createdAt: 0, lastActivityAt: 0, messageCount: 0, terminated: false })
    await control.setTaskBudget('dormant', { total: 2000 })
    expect(stored.get('dormant')?.taskBudget).toEqual({ total: 2000 })
    expect(host.broadcastGlobal).toHaveBeenCalledWith({ kind: 'update', session: expect.objectContaining({ id: 'dormant' }) })
  })

  it('validates and persists per-plugin session settings with the memory validation hook', async () => {
    const sections = [{
      id: 'memory',
      title: 'Memory',
      properties: [{ key: 'autoMemoryEnabled', type: 'boolean', default: true }],
    }] as unknown as PluginSessionSettingsContribution[]
    const session = profileSession()
    const validateMemory = vi.fn(async () => {})
    const { control } = makeControl({ sessions: [session], validateMemory })
    control.setPluginSessionSettingsLookup((pluginId) => pluginId === 'memory.plugin' ? sections : null)
    control.setMemoryProviderConfigLookup(async () => ({ config: true }))

    await expect(control.setPluginSessionSettings('s1', 'nope', {})).rejects.toMatchObject({ status: 404 })
    await expect(control.setPluginSessionSettings('s1', 'memory.plugin', { bogus: true })).rejects.toMatchObject({ status: 400 })
    const updated = await control.setPluginSessionSettings('s1', 'memory.plugin', { autoMemoryEnabled: false })
    expect(updated).toMatchObject({ pluginSettings: { 'memory.plugin': { autoMemoryEnabled: false } } })
    expect(validateMemory).toHaveBeenCalledWith(session, 'memory.plugin', { autoMemoryEnabled: false })
    expect(control.getEffectivePluginSessionSettings('s1', 'memory.plugin')).toEqual({ autoMemoryEnabled: false })
    expect(control.getPluginSettings('s1')).toEqual({ 'memory.plugin': { autoMemoryEnabled: false } })

    validateMemory.mockRejectedValueOnce(new Error('bad root'))
    await expect(control.setPluginSessionSettings('s1', 'memory.plugin', { autoMemoryEnabled: true }))
      .rejects.toThrow(/invalid session settings: bad root/)
    expect(control.getPluginSettings('s1')).toEqual({ 'memory.plugin': { autoMemoryEnabled: false } })
    expect(await control.readPluginConfig('memory.plugin')).toEqual({ config: true })
  })

  it('applies contribution selection diffs and rejects unreadable dormant targets', async () => {
    const session = profileSession()
    const applyFlagSettings = vi.fn(async () => {})
    session.services.handle = makeTestHandle({ applyFlagSettings })
    const { control, host, stored } = makeControl({ sessions: [session], selection: ['p1', 'p2'] })
    await control.togglePlugin('s1', 'p1', false, { materialize: true })
    expect(applyFlagSettings).toHaveBeenCalledWith({ enabledPlugins: { p1: false, p2: true } })
    expect(session.meta.enabledPlugins).toEqual(['p2'])
    expect(host.broadcastCommandsChanged).toHaveBeenCalled()

    stored.set('dormant', { id: 'dormant', provider: 'test', createdAt: 0, lastActivityAt: 0, messageCount: 0, terminated: false })
    const dormant = await control.setContributionSelection('dormant', ['p1'])
    expect(dormant.enabledPlugins).toEqual(['p1'])
    expect(stored.get('dormant')?.enabledPlugins).toEqual(['p1'])
  })

  it('syncs effective settings and projects capabilities', () => {
    const session = profileSession({ effortLevel: 'high' })
    session.services.handle = makeTestHandle({
      getEffectiveSettings: () => ({ model: 'm2', permissionMode: 'acceptEdits', effortLevel: undefined, agent: 'reviewer' }),
    })
    const { control } = makeControl({ sessions: [session] })
    control.syncEffectiveSettings(session)
    control.applyCapabilityProjection(session)
    expect(session.meta).toMatchObject({ model: 'm2', permissionMode: 'acceptEdits', agent: 'reviewer' })
    expect(session.meta.effortLevel).toBeUndefined()
    expect(session.runtime.capabilities.effortOptions).toEqual([])
    expect(session.runtime.capabilities.thinkingSupported).toBe(false)
    expect(session.runtime.capabilities.fastModeSupported).toBe(false)
  })
})

describe('SessionControlService profile, restart and workspace controls', () => {
  const profile = (id: string) => ({
    id,
    name: id,
    authToken: 'sk-' + id,
    baseUrl: 'https://gw-' + id,
    modelList: ['vendor/model-' + id],
    recapModel: '',
  })

  it('finds sessions whose spawn-time profile settings are stale', () => {
    const session = profileSession({ id: 's1', profileId: 'A', model: 'vendor/a' })
    const { control } = makeControl({ sessions: [session] })
    session.runtime.capabilities.spawnProfile = {
      ...TEST_SPAWN_PROFILE,
      id: 'A',
      modelContextWindows: { 'vendor/a': 1000 },
      maxOutputTokens: 100,
      modelMaxOutputTokens: { 'vendor/a': 50 },
    } as never
    const next = {
      ...profile('A'),
      modelContextWindows: { 'vendor/a': 1000 },
      maxOutputTokens: 100,
      modelMaxOutputTokens: { 'vendor/a': 50 },
    }
    expect(control.pendingSessionsOnProfile('A', next as never)).toEqual([])
    expect(control.pendingSessionsOnProfile('A', { ...next, maxOutputTokens: 200 } as never)).toEqual(['s1'])
    expect(control.pendingSessionsOnProfile('A', { ...next, modelContextWindows: { 'vendor/a': 2000 } } as never)).toEqual(['s1'])
    expect(control.pendingSessionsOnProfile('B', next as never)).toEqual([])
  })

  it('restartSessions buckets busy and omitted sessions and delegates restarts', async () => {
    const live = profileSession({ id: 'live' })
    const busy = profileSession({ id: 'busy' })
    busy.runtime.turn.pendingTurns = 1
    const { control, host } = makeControl({ sessions: [live, busy] })
    const result = await control.restartSessions(['live', 'busy', 'missing'])
    expect(result).toEqual({ restarted: ['live'], busy: ['busy'], skipped: ['missing'] })
    expect(host.respawnInPlace).toHaveBeenCalledWith(live, expect.any(Object), 'restart')
  })

  it('restart refuses tombstoned, replaced or deleted sessions after building options', async () => {
    const session = profileSession({ id: 's1' })
    const { control, host, spawnOptions } = makeControl({ sessions: [session] })
    let release!: (opts: Options) => void
    spawnOptions.buildResumeOptions.mockImplementation(() => new Promise<Options>((resolve) => { release = resolve }))
    const restarting = control.restart('s1')
    host.isDeleteTombstoned = vi.fn(() => true)
    release({} as Options)
    await expect(restarting).rejects.toMatchObject({ status: 410 })
    expect(host.respawnInPlace).not.toHaveBeenCalled()
  })

  it('setProfile pins the default model and defers or applies restart', async () => {
    const before = { profiles: defaultConfig.profiles, activeProfileId: defaultConfig.activeProfileId }
    try {
      __setConfigForTest({ profiles: [profile('A'), profile('B')], activeProfileId: 'A' })
      const session = profileSession({ id: 's1', profileId: 'A' })
      const { control, host } = makeControl({ sessions: [session] })
      const deferred = await control.setProfile('s1', 'B', 'deferred')
      expect(deferred).toMatchObject({ profileId: 'B', model: 'vendor/model-B' })
      expect(host.respawnInPlace).not.toHaveBeenCalled()

      vi.mocked(host.respawnInPlace).mockClear()
      const now = await control.setProfile('s1', 'A', 'now')
      expect(now).toMatchObject({ profileId: 'A', model: 'vendor/model-A' })
      expect(host.respawnInPlace).toHaveBeenCalledTimes(1)
      await expect(control.setProfile('s1', 'missing', 'deferred')).rejects.toMatchObject({ status: 400 })
    } finally {
      __setConfigForTest({ ...before })
    }
  })

  it('setCwd relocates a live provider in place and rolls back on refusal', async () => {
    const session = profileSession({ id: 's1' })
    const setWorkingDirectory = vi.fn(async () => {})
    session.services.handle = makeTestHandle({ setWorkingDirectory })
    const { control, host } = makeControl({ sessions: [session] })
    const out = await control.setCwd('s1', process.cwd())
    expect(out.cwd).toBe(process.cwd())
    expect(setWorkingDirectory).toHaveBeenCalledWith(process.cwd())
    expect(host.removeSnapshotStore).toHaveBeenCalledWith('s1')
    expect(host.captureGitHead).toHaveBeenCalledWith(session)

    const refusing = vi.fn(async () => { throw new Error('locked') })
    session.services.handle = makeTestHandle({ setWorkingDirectory: refusing })
    await expect(control.setCwd('s1', process.cwd())).rejects.toMatchObject({ status: 409 })
  })

  it('setCwd patches dormant metadata and rejects invalid paths', async () => {
    const { control, stored } = makeControl()
    stored.set('dormant', { id: 'dormant', provider: 'test', createdAt: 0, lastActivityAt: 0, messageCount: 0, terminated: true, terminatedReason: 'spawn_failed' })
    const out = await control.setCwd('dormant', process.cwd())
    expect(out).toMatchObject({ cwd: process.cwd(), terminated: false })
    expect(stored.get('dormant')?.cwd).toBe(process.cwd())
    expect(stored.get('dormant')?.terminated).toBe(false)
    await expect(control.setCwd('dormant', join(process.cwd(), 'does-not-exist-xyz'))).rejects.toMatchObject({ status: 400 })
    await expect(control.setCwd('missing', process.cwd())).rejects.toMatchObject({ status: 404 })
  })

  it('setAdditionalDirectories switches live roots and patches dormant state', async () => {
    const session = profileSession({ id: 's1' })
    const setAdditionalDirectories = vi.fn(async () => {})
    session.services.handle = makeTestHandle({ setAdditionalDirectories })
    const { control, stored, host } = makeControl({ sessions: [session] })
    const extra = join(process.cwd(), 'extra-root')
    const updated = await control.setAdditionalDirectories('s1', ['extra-root', extra])
    expect(setAdditionalDirectories).toHaveBeenCalledWith([extra])
    expect(updated.additionalDirectories).toEqual([extra])
    await control.setAdditionalDirectories('s1', [])
    expect(setAdditionalDirectories).toHaveBeenLastCalledWith([])
    expect(host.broadcastGlobal).toHaveBeenCalled()

    stored.set('dormant', { id: 'dormant', provider: 'test', createdAt: 0, lastActivityAt: 0, messageCount: 0, terminated: false })
    const shared = join(process.cwd(), 'shared')
    const dormant = await control.setAdditionalDirectories('dormant', ['shared'])
    expect(dormant.additionalDirectories).toEqual([shared])
  })
})
