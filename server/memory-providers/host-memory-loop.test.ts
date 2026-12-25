// Host memory-loop adapter contract tests: active-provider routing, root
// validation, permission revocation, deadlines, subagent root/tool validation,
// settings-write validation and broker root views.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryLoopHost } from './host-memory-loop.js'
import { MemoryProviderRegistry } from './registry.js'
import { MemoryStoreRegistry } from '../memory-stores/registry.js'
import type { PluginMemoryProviderHandler, PluginMemoryProviderSubagentRequest } from '../../shared/app-plugins/memory-provider.js'
import type { ProviderBackgroundAgentRequest } from '../providers/types.js'

const dirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

interface Setup {
  host: MemoryLoopHost
  registry: MemoryProviderRegistry
  stores: MemoryStoreRegistry
  handler: PluginMemoryProviderHandler
  launchAgent: ReturnType<typeof vi.fn>
  recordAuxUsage: ReturnType<typeof vi.fn>
  unregister: () => void
  ownDir: string
  externalDir: string
  logsDir: string
  cwd: string
  stateDir: string
}

async function setup(overrides: {
  resolve?: PluginMemoryProviderHandler['resolve']
  section?: PluginMemoryProviderHandler['section']
  recall?: PluginMemoryProviderHandler['recall']
  turnEnd?: PluginMemoryProviderHandler['turnEnd']
  assertAllowed?: () => void
} = {}): Promise<Setup> {
  const base = await tempDir('memory-loop-host-')
  const ownDir = join(base, 'own')
  const externalDir = join(base, 'external')
  const logsDir = join(base, 'logs')
  const cwd = join(base, 'project')
  const stateDir = join(base, 'state')
  await Promise.all([mkdir(ownDir), mkdir(externalDir), mkdir(logsDir), mkdir(cwd), mkdir(stateDir)])

  const stores = new MemoryStoreRegistry()
  stores.register({
    id: 'test.external',
    pluginId: 'test',
    title: { en: 'External' },
    resolve: () => externalDir,
  })
  const registry = new MemoryProviderRegistry()
  const handler: PluginMemoryProviderHandler = {
    resolve: overrides.resolve ?? vi.fn(async () => ({ ownDir, readRoots: [logsDir] })),
    section: overrides.section ?? vi.fn(async () => '# Memory\n\nHOST-TEST'),
    recall: overrides.recall ?? vi.fn(async () => ({ text: 'RECALL-TEXT', entries: [{ path: join(ownDir, 'a.md') }] })),
    turnEnd: overrides.turnEnd ?? vi.fn(),
  }
  const unregister = registry.register({
    pluginId: 'memory.test',
    providerId: 'memory.test.auto-memory',
    priority: 100,
    handler,
    assertAllowed: overrides.assertAllowed ?? (() => {}),
  })
  const launchAgent = vi.fn(async (_sid: string, req: ProviderBackgroundAgentRequest) => ({
    runId: `run-${req.subagentType ?? 'plugin'}`,
    settled: Promise.resolve({ isError: false, text: 'ok' }),
  }))
  const recordAuxUsage = vi.fn()
  const host = new MemoryLoopHost({
    registry,
    stores,
    stateDir,
    effectiveSettings: () => ({ autoMemoryEnabled: true, autoMemoryDirectory: '/x' }),
    pluginConfig: async () => ({ 'memory.test.k': 1 }),
    auxTargetFor: () => ({ model: 'aux-model', baseUrl: 'https://api.example.test', authToken: 'tok' }),
    recordAuxUsage,
    launchAgent,
  })
  return { host, registry, stores, handler, launchAgent, recordAuxUsage, unregister, ownDir, externalDir, logsDir, cwd, stateDir }
}

describe('MemoryLoopHost', () => {
  it('routes roots, section, recall, turn-end, aux and launchSubagent through the active provider', async () => {
    const s = await setup()
    const loop = s.host.createSessionLoop({ sessionId: 's1', cwd: () => s.cwd })
    await loop.port.ready()

    expect(s.host.activePluginId()).toBe('memory.test')
    expect(loop.port.roots()).toEqual({
      ownDir: s.ownDir,
      external: [{ id: 'test.external', title: { en: 'External' }, dir: s.externalDir }],
    })
    expect(loop.accessRoots()).toEqual({
      own: s.ownDir,
      read: [s.ownDir, s.externalDir, s.logsDir],
    })

    const signal = new AbortController().signal
    await expect(loop.port.section(signal)).resolves.toBe('# Memory\n\nHOST-TEST')
    const sectionInput = vi.mocked(s.handler.section).mock.calls[0][0]
    expect(sectionInput.roots).toEqual({
      ownDir: s.ownDir,
      externalStores: [{ id: 'test.external', title: { en: 'External' }, dir: s.externalDir }],
      readRoots: [s.logsDir],
    })
    expect(sectionInput.settings).toEqual({ autoMemoryEnabled: true, autoMemoryDirectory: '/x' })
    const stateA = sectionInput.state
    await loop.port.section(new AbortController().signal)
    expect(vi.mocked(s.handler.section).mock.calls[1][0].state).toBe(stateA)

    const recalled = await loop.port.recall({ queryText: 'why?', readPaths: ['a', 'b'], signal })
    expect(recalled).toEqual({ text: 'RECALL-TEXT', entries: [{ path: join(s.ownDir, 'a.md') }] })
    const recallInput = vi.mocked(s.handler.recall).mock.calls[0][0]
    expect(recallInput.queryText).toBe('why?')
    expect(recallInput.readPaths).toEqual(['a', 'b'])
    expect(typeof recallInput.aux.request).toBe('function')

    let captured: ((req: PluginMemoryProviderSubagentRequest) => Promise<{ runId: string; settled: Promise<{ isError: boolean; text: string }> }>) | undefined
    vi.mocked(s.handler.turnEnd).mockImplementation(async (input) => {
      expect(input.config).toEqual({ 'memory.test.k': 1 })
      captured = input.launchSubagent
    })
    loop.port.turnSettled()
    await vi.waitFor(() => expect(s.handler.turnEnd).toHaveBeenCalledTimes(1))
    expect(captured).toBeDefined()
    const handle = await captured!({
      prompt: 'consolidate',
      systemSection: '# Memory',
      tools: ['Read', 'Write', 'Edit'],
      extraRoots: { write: [s.ownDir], read: [s.ownDir, s.logsDir] },
      model: 'aux',
      label: 'Memory consolidation',
      subagentType: 'dream',
      silentCompletion: true,
    })
    expect(handle.runId).toBe('run-dream')
    expect(s.launchAgent).toHaveBeenCalledWith('s1', expect.objectContaining({
      prompt: 'consolidate',
      tools: ['Read', 'Write', 'Edit'],
      model: 'aux',
      label: 'Memory consolidation',
      subagentType: 'dream',
      silentCompletion: true,
      usageCaller: 'dream',
      extraRoots: { write: [s.ownDir], read: [s.ownDir, s.logsDir] },
    }))
  })

  it('rejects a resolve() ownDir inside an external store or a non-absolute root', async () => {
    const s = await setup()
    s.handler.resolve = vi.fn(async () => ({ ownDir: join(s.externalDir, 'nested') }))
    const loop = s.host.createSessionLoop({ sessionId: 's1', cwd: () => s.cwd })
    await loop.port.ready()
    expect(loop.port.roots()).toBeNull()
    expect(loop.accessRoots()).toBeNull()
    await expect(loop.validateSettings({})).rejects.toThrow(/inside a read-only memory store/)

    const s2 = await setup()
    s2.handler.resolve = vi.fn(async () => ({ ownDir: 'relative/own' }))
    const loop2 = s2.host.createSessionLoop({ sessionId: 's2', cwd: () => s2.cwd })
    await loop2.port.ready()
    expect(loop2.port.roots()).toBeNull()
    await expect(loop2.validateSettings({})).rejects.toThrow(/absolute ownDir/)
  })

  it('stops every effect when the permission is revoked and returns null roots', async () => {
    let allowed = true
    const s = await setup({
      assertAllowed: () => {
        if (!allowed) throw new Error('permission denied: memory.provider')
      },
    })
    const loop = s.host.createSessionLoop({ sessionId: 's1', cwd: () => s.cwd })
    await loop.port.ready()
    expect(loop.accessRoots()).not.toBeNull()
    allowed = false
    expect(loop.port.roots()).toBeNull()
    expect(loop.accessRoots()).toBeNull()
    await expect(loop.port.section(new AbortController().signal)).resolves.toBeNull()
    await expect(loop.port.recall({ queryText: 'q', readPaths: [], signal: new AbortController().signal })).resolves.toBeNull()
    expect(s.handler.section).not.toHaveBeenCalled()
    expect(s.handler.recall).not.toHaveBeenCalled()
    loop.port.turnSettled()
    await new Promise((r) => setTimeout(r, 10))
    expect(s.handler.turnEnd).not.toHaveBeenCalled()
  })

  it('warns once per session while the active provider permission stays revoked', async () => {
    let allowed = true
    const s = await setup({
      assertAllowed: () => {
        if (!allowed) throw new Error('denied')
      },
    })
    const loop = s.host.createSessionLoop({ sessionId: 's1', cwd: () => s.cwd })
    await loop.port.ready()
    allowed = false
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(loop.port.roots()).toBeNull()
      expect(loop.port.roots()).toBeNull()
      expect(loop.accessRoots()).toBeNull()
      const deniedWarns = warn.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === 'string' && arg.includes('not allowed')),
      )
      expect(deniedWarns).toHaveLength(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('stops dispatching and rejects stale launches when the active provider is unregistered', async () => {
    const s = await setup()
    const loop = s.host.createSessionLoop({ sessionId: 's1', cwd: () => s.cwd })
    await loop.port.ready()
    let launch!: (req: PluginMemoryProviderSubagentRequest) => Promise<unknown>
    vi.mocked(s.handler.turnEnd).mockImplementation(async (input) => {
      launch = input.launchSubagent
    })
    loop.port.turnSettled()
    await vi.waitFor(() => expect(launch).toBeDefined())

    s.unregister()
    expect(loop.port.roots()).toBeNull()
    expect(loop.accessRoots()).toBeNull()
    expect(s.host.activePluginId()).toBeUndefined()
    await expect(loop.port.section(new AbortController().signal)).resolves.toBeNull()
    await expect(launch({ prompt: 'p', tools: ['Read'], label: 'L' })).rejects.toThrow(/no longer active/)
    expect(s.launchAgent).not.toHaveBeenCalled()
  })

  it('re-resolves when the active provider is reloaded with the same providerId', async () => {
    const s = await setup()
    const loop = s.host.createSessionLoop({ sessionId: 's1', cwd: () => s.cwd })
    await loop.port.ready()
    expect(loop.port.roots()?.ownDir).toBe(s.ownDir)

    // Simulate a plugin reload: unregister + register a new entry and handler
    // under the same qualified providerId.
    const newOwn = join(s.cwd, 'reloaded-own')
    await mkdir(newOwn)
    const reloadedHandler: PluginMemoryProviderHandler = {
      resolve: vi.fn(async () => ({ ownDir: newOwn, readRoots: [s.logsDir] })),
      section: vi.fn(async () => '# Memory\n\nRELOADED'),
      recall: vi.fn(async () => null),
      turnEnd: vi.fn(),
    }
    s.unregister()
    s.registry.register({
      pluginId: 'memory.test',
      providerId: 'memory.test.auto-memory',
      priority: 100,
      handler: reloadedHandler,
      assertAllowed: () => {},
    })

    // Stale roots from the previous entry must not be served.
    expect(loop.port.roots()).toBeNull()
    await expect(loop.port.section(new AbortController().signal)).resolves.toBe('# Memory\n\nRELOADED')
    expect(loop.port.roots()?.ownDir).toBe(newOwn)
    expect(reloadedHandler.resolve).toHaveBeenCalledTimes(1)
    expect(s.handler.section).not.toHaveBeenCalled()
  })

  it('ignores a stale in-flight resolve that completes after a newer validated settings resolve', async () => {
    const s = await setup()
    const other = join(s.cwd, 'other-own')
    await mkdir(other)
    let release!: (v: { ownDir: string; readRoots?: string[] }) => void
    let call = 0
    s.handler.resolve = vi.fn(() => {
      call += 1
      if (call === 1) return new Promise<{ ownDir: string; readRoots?: string[] }>((res) => { release = res })
      return Promise.resolve({ ownDir: other })
    })
    const loop = s.host.createSessionLoop({ sessionId: 's1', cwd: () => s.cwd })
    const ready = loop.port.ready()
    await loop.validateSettings({})
    release({ ownDir: s.ownDir, readRoots: [s.logsDir] })
    await ready
    expect(loop.port.roots()?.ownDir).toBe(other)
  })

  it('fails soft on throwing callbacks and time-boxes hung ones', async () => {
    const s = await setup({
      section: vi.fn(async () => {
        throw new Error('section boom')
      }),
      recall: vi.fn(async () => {
        throw new Error('recall boom')
      }),
    })
    const loop = s.host.createSessionLoop({ sessionId: 's1', cwd: () => s.cwd })
    await loop.port.ready()
    await expect(loop.port.section(new AbortController().signal)).resolves.toBeNull()
    await expect(loop.port.recall({ queryText: 'q', readPaths: [], signal: new AbortController().signal })).resolves.toBeNull()

    const hung = await setup({
      section: vi.fn(() => new Promise<string | null>(() => {})),
    })
    const hungLoop = hung.host.createSessionLoop({ sessionId: 's2', cwd: () => hung.cwd })
    await hungLoop.port.ready()
    vi.useFakeTimers()
    const pending = hungLoop.port.section(new AbortController().signal)
    await vi.advanceTimersByTimeAsync(2500)
    await expect(pending).resolves.toBeNull()
  })

  it('validates settings through resolve() and does not cache rejected roots', async () => {
    const s = await setup()
    const loop = s.host.createSessionLoop({ sessionId: 's1', cwd: () => s.cwd })
    await loop.port.ready()
    s.handler.resolve = vi.fn(async () => {
      throw new Error('bad directory')
    })
    await expect(loop.validateSettings({ autoMemoryDirectory: 'bad' })).rejects.toThrow('bad directory')
    // previous validated roots remain live
    expect(loop.port.roots()?.ownDir).toBe(s.ownDir)
  })

  it('refuses unsafe subagent tools and out-of-root write/read roots', async () => {
    const s = await setup()
    const loop = s.host.createSessionLoop({ sessionId: 's1', cwd: () => s.cwd })
    await loop.port.ready()
    let launch!: (req: PluginMemoryProviderSubagentRequest) => Promise<unknown>
    vi.mocked(s.handler.turnEnd).mockImplementation(async (input) => {
      launch = input.launchSubagent
    })
    loop.port.turnSettled()
    await vi.waitFor(() => expect(launch).toBeDefined())

    await expect(launch({
      prompt: 'p', tools: ['Bash'], label: 'L',
    })).rejects.toThrow(/not allowed/)
    await expect(launch({
      prompt: 'p', tools: ['Read'], label: 'L', extraRoots: { write: [join(s.logsDir, 'x.md')] },
    })).rejects.toThrow(/write roots must stay inside/)
    await expect(launch({
      prompt: 'p', tools: ['Read'], label: 'L', extraRoots: { read: [s.cwd] },
    })).rejects.toThrow(/read roots must stay inside/)
    expect(s.launchAgent).not.toHaveBeenCalled()

    await launch({ prompt: 'p', tools: ['Read'], label: 'L' })
    expect(s.launchAgent).toHaveBeenCalledWith('s1', expect.objectContaining({
      extraRoots: { write: [s.ownDir], read: [s.ownDir] },
      model: 'session',
      silentCompletion: true,
    }))
  })

  it('creates a fresh state object per session loop', async () => {
    const s = await setup()
    const a = s.host.createSessionLoop({ sessionId: 'a', cwd: () => s.cwd })
    const b = s.host.createSessionLoop({ sessionId: 'b', cwd: () => s.cwd })
    await a.port.ready()
    await b.port.ready()
    await a.port.section(new AbortController().signal)
    await b.port.section(new AbortController().signal)
    const stateA = vi.mocked(s.handler.section).mock.calls[0][0].state
    const stateB = vi.mocked(s.handler.section).mock.calls[1][0].state
    expect(stateA).not.toBe(stateB)
  })
})
