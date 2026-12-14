import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionStore } from './persistence.js'
import { SessionManager } from './session-manager.js'
import { ProviderRegistry } from './providers/registry.js'
import { FakeTestProvider, fakeSdkMocks, mockHandles, resetFakeSdkMocks } from './__test-utils__/fake-test-provider.js'
import { tempDir, rmRf } from './__test-utils__/index.js'
import type { AgentStoreReadSurface } from '../shared/agent-definitions.js'

/** A read surface with no preset catalog entry: `effectiveStartAsAgent` must
 *  drop the dangling agent, while the preset/composition snapshot must ride
 *  the persisted meta untouched. No `PresetResolver` exists on this path at
 *  all, so a resume that succeeds proves the stored values are the contract. */
function emptyAgentStore() {
  return {
    get: vi.fn(() => undefined),
    has: vi.fn(() => false),
    list: vi.fn(() => []),
    getEnabledDefinitions: vi.fn(() => ({})),
  } as unknown as AgentStoreReadSurface
}

describe('session meta preset snapshot', () => {
  let dir: string
  let store: SessionStore
  let registry: ProviderRegistry
  let sm: SessionManager | undefined

  beforeEach(async () => {
    resetFakeSdkMocks()
    dir = tempDir('session-preset-meta')
    store = new SessionStore({ stateDir: dir })
    await store.load()
    registry = new ProviderRegistry()
    registry.register(new FakeTestProvider())
    sm = undefined
  })

  afterEach(async () => {
    await sm?.shutdown()
    rmRf(dir)
    resetFakeSdkMocks()
  })

  function makeManager(agentStore = emptyAgentStore()): SessionManager {
    sm = new SessionManager({
      providers: registry,
      defaultProvider: 'test',
      store,
      stateDir: dir,
      agentStore,
      autoResume: false,
    })
    return sm
  }

  it('persists preset/presetRevision from create options', async () => {
    const manager = makeManager()
    const info = await manager.create({
      provider: 'test',
      cwd: dir,
      agent: 'reviewer',
      preset: 'reviewer',
      presetRevision: 'rev-1',
      enabledPlugins: ['stored@market'],
      firstPartyTools: { 'git-tools': true },
      thinking: { type: 'adaptive' },
    } as never)

    expect(info.preset).toBe('reviewer')
    expect(info.presetRevision).toBe('rev-1')
    expect(store.get(info.id)).toMatchObject({
      preset: 'reviewer',
      presetRevision: 'rev-1',
      agent: 'reviewer',
      enabledPlugins: ['stored@market'],
      firstPartyTools: { 'git-tools': true },
      thinking: { type: 'adaptive' },
    })
    // The app-level snapshot fields are not SDK Options.
    const spawned = mockHandles.at(-1)?.options ?? {}
    expect(spawned.preset).toBeUndefined()
    expect(spawned.presetRevision).toBeUndefined()
  })

  it('resumes a dormant meta from its stored preset snapshot without resolving the catalog', async () => {
    const id = 'preset-resume-session'
    store.upsert({
      id,
      provider: 'test',
      createdAt: 100,
      lastActivityAt: 100,
      cwd: dir,
      // The preset file is gone: the agent drop-guard still fires, but the
      // composition snapshot it resolved must survive verbatim.
      agent: 'deleted-preset',
      preset: 'deleted-preset',
      presetRevision: 'rev-locked',
      enabledPlugins: ['stored@market'],
      mcpServerNames: [],
      thinking: { type: 'adaptive' },
      firstPartyTools: { 'git-tools': true },
      messageCount: 1,
      terminated: false,
    })
    // No transcript and no completed turn → resume re-spawns a fresh
    // conversation on the same id; this still walks baseSpawnOptions + spawn.
    fakeSdkMocks.getSessionInfo.mockResolvedValue(undefined)

    const agentStore = emptyAgentStore()
    const manager = makeManager(agentStore)

    const info = await manager.resume(id)
    expect(info.preset).toBe('deleted-preset')
    expect(info.presetRevision).toBe('rev-locked')
    expect(info.enabledPlugins).toEqual(['stored@market'])
    expect(info.thinking).toEqual({ type: 'adaptive' })
    expect(info.firstPartyTools).toEqual({ 'git-tools': true })
    // Existing behavior: the agent name is dropped once its definition is gone.
    expect(info.agent).toBeUndefined()
    expect(agentStore.get).toHaveBeenCalledWith('deleted-preset')

    expect(store.get(id)).toMatchObject({
      preset: 'deleted-preset',
      presetRevision: 'rev-locked',
      enabledPlugins: ['stored@market'],
      thinking: { type: 'adaptive' },
      firstPartyTools: { 'git-tools': true },
    })
  })
})