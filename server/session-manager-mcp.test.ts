import { describe, it, expect, vi } from 'vitest'
import { SessionMcpManager, type McpManagerDeps } from './session-manager-mcp.js'
import { toolServerRegistry } from './tool-servers/registry.js'
import { HOST_TOOL_PLUGIN_ID } from '../shared/first-party.js'
import type { PluginToolContext } from './tool-servers/types.js'

type FakeSession = {
  meta: Record<string, unknown>
  runtime: {
    capabilities: Record<string, unknown>
    turn: { running: boolean }
    misc: { dynamicMcpServers?: Record<string, unknown> }
  }
  services: { handle: Record<string, unknown> }
}

function makeSession(meta: Record<string, unknown>, extra: { running?: boolean; dynamicMcpServers?: Record<string, unknown> } = {}): FakeSession {
  const defaults: Record<string, unknown> = {
    id: 's1', provider: 'test', createdAt: 0, lastActivityAt: 0, messageCount: 0, terminated: false,
  }
  for (const [key, value] of Object.entries(defaults)) {
    if (!(key in meta)) meta[key] = value
  }
  return {
    meta,
    runtime: {
      capabilities: {},
      turn: { running: extra.running === true },
      misc: { dynamicMcpServers: extra.dynamicMcpServers },
    },
    services: { handle: {} },
  }
}

function makeDeps(session: Record<string, unknown>, extraConfigs: Record<string, unknown> = {}) {
  const setMcpServers = vi.fn(async (_servers: Record<string, unknown>) => ({ added: ['b'], removed: [], errors: {} }))
  const configs: Record<string, unknown> = {
    a: { type: 'stdio', command: 'node' },
    b: { type: 'stdio', command: 'node' },
    ...extraConfigs,
  }
  const mcpStore = {
    toSdkConfig: () => ({ a: configs.a }),
    getSdkServerConfig: (n: string) => configs[n] ?? null,
    get: (n: string) => (n in configs ? { name: n } : undefined),
    refreshOAuthTokens: async () => {},
  }
  const deps = {
    requireLive: () => session,
    require: () => session,
    requireHandleMethod: () => setMcpServers,
    writeStore: vi.fn(),
    broadcastGlobal: vi.fn(),
    info: () => ({}),
    persist: vi.fn(),
    mcpStore,
    timeSdkControl: async (_id: string, _label: string, fn: () => Promise<unknown>) => fn(),
  } as unknown as McpManagerDeps
  return { deps, setMcpServers }
}

describe('SessionMcpManager attach', () => {
  it('attach preserves an inheriting session (no mcpServerNames stamp)', async () => {
    const meta: Record<string, unknown> = { cwd: undefined, mcpServerNames: undefined }
    const session = makeSession(meta, { dynamicMcpServers: { inline: { type: 'stdio', command: 'node' } } })
    const { deps, setMcpServers } = makeDeps(session)
    const m = new SessionMcpManager(deps)
    const res = await m.attachGlobalMcpServer('s1', 'b')
    expect(res.added).toEqual(['b'])
    expect(meta.mcpServerNames).toBeUndefined()
    expect(setMcpServers).toHaveBeenCalledWith({ a: expect.anything(), inline: { type: 'stdio', command: 'node' }, b: expect.anything() })
  })

  it('attach stamps an own-list session', async () => {
    const meta: Record<string, unknown> = { cwd: undefined, mcpServerNames: ['a'] }
    const session = makeSession(meta, { dynamicMcpServers: undefined })
    const { deps } = makeDeps(session)
    const m = new SessionMcpManager(deps)
    await m.attachGlobalMcpServer('s1', 'b')
    expect(meta.mcpServerNames).toEqual(['a', 'b'])
  })
})

describe('SessionMcpManager setFirstPartyTool', () => {
  it('re-runs setMcpServers on a live session and persists the override', async () => {
    const meta: Record<string, unknown> = { cwd: '/tmp', firstPartyTools: undefined }
    const session = makeSession(meta, {
      running: true,
      dynamicMcpServers: { inline: { type: 'stdio', command: 'node' } },
    })
    const { deps, setMcpServers } = makeDeps(session)
    const m = new SessionMcpManager(deps)

    await m.setFirstPartyTool('s1', 'git-tools', false)

    expect(setMcpServers).toHaveBeenCalledTimes(1)
    // The session's own inline server survives the replace-semantics call.
    expect(setMcpServers).toHaveBeenCalledWith(
      expect.objectContaining({ inline: { type: 'stdio', command: 'node' } }),
    )
    expect(meta.firstPartyTools).toEqual({ 'git-tools': false })
  })

  it('reverts the override when live re-injection fails', async () => {
    const prior = { 'git-tools': true }
    const meta: Record<string, unknown> = { cwd: '/tmp', firstPartyTools: prior, appToolsGit: true }
    const session = makeSession(meta, {
      running: true,
      dynamicMcpServers: { inline: { type: 'stdio', command: 'node' } },
    })
    const { deps, setMcpServers } = makeDeps(session)
    setMcpServers.mockRejectedValueOnce(new Error('boom'))
    const m = new SessionMcpManager(deps)

    await expect(m.setFirstPartyTool('s1', 'git-tools', false)).rejects.toThrow('boom')

    expect(meta.firstPartyTools).toEqual(prior)
    // The legacy appToolsGit surface is reverted alongside the canonical map.
    expect(meta.appToolsGit).toBe(true)
  })
})

// Plugin MCP composition is NATIVE-CORE-owned (the two-map union lives in
// NativeSession). The shared manager funnel — which also feeds the claude
// provider, whose CLI reads plugin .mcp.json itself — must never carry plugin
// servers: a plugin entry here would double-load on the claude path.
describe('SessionMcpManager plugin boundary', () => {
  it('live replace forwards only the user map + first-party injection', async () => {
    const session = makeSession({ cwd: undefined }, { dynamicMcpServers: {} })
    const { deps, setMcpServers } = makeDeps(session)
    const m = new SessionMcpManager(deps)
    const userMap = { inline: { type: 'stdio', command: 'node' } }
    await m.setMcpServers('s1', userMap)
    const forwarded = setMcpServers.mock.calls[0][0]
    expect(forwarded.inline).toEqual(userMap.inline)
    const firstPartyNames = new Set(toolServerRegistry.list().map((server) => server.serverId))
    for (const name of Object.keys(forwarded)) {
      expect(name === 'inline' || firstPartyNames.has(name)).toBe(true)
    }
  })
})

describe('SessionMcpManager first-party vs user MCP conflicts', () => {
  it('a user-configured server with the same id wins the namespace and the built-in is reported, not injected', async () => {
    const lease = toolServerRegistry.register({
      serverId: 'mcp-tools',
      pluginId: HOST_TOOL_PLUGIN_ID,
      source: 'bundled',
      title: 'mcp-tools',
      defaultEnabled: true,
      requiresCwd: false,
      tools: [],
      createContext: () => ({}) as unknown as PluginToolContext,
    })
    try {
      const session = makeSession({ cwd: '/tmp' }, { dynamicMcpServers: {} })
      const { deps, setMcpServers } = makeDeps(session)
      const m = new SessionMcpManager(deps)
      await m.setMcpServers('s1', { 'mcp-tools': { type: 'stdio', command: 'node' } })
      const forwarded = setMcpServers.mock.calls[0][0] as Record<string, unknown>
      // The user's config is preserved verbatim; the in-process server is not
      // layered over it.
      expect(forwarded['mcp-tools']).toEqual({ type: 'stdio', command: 'node' })
      expect(session.runtime.capabilities.firstPartyErrors).toEqual({
        'mcp-tools': "tool server 'mcp-tools' conflicts with a configured MCP server; not injected",
      })
    } finally {
      lease.dispose()
    }
  })
})

describe('SessionMcpManager detach', () => {
  // Post-remove state: the global store no longer defines the target. It must
  // NOT be re-carried as an inline entry (that would re-add it).
  it('drops the removed server from an own-list session', async () => {
    const meta: Record<string, unknown> = { cwd: undefined, mcpServerNames: ['a', 'pw'] }
    const session = makeSession(meta, {
      dynamicMcpServers: { a: { type: 'stdio', command: 'node' }, pw: { type: 'stdio', command: 'node' } },
    })
    const { deps, setMcpServers } = makeDeps(session)
    const m = new SessionMcpManager(deps)
    await m.detachGlobalMcpServer('s1', 'pw')
    expect(setMcpServers).toHaveBeenCalledTimes(1)
    expect(setMcpServers).toHaveBeenCalledWith({ a: expect.anything() })
    expect(meta.mcpServerNames).toEqual(['a'])
  })

  it('leaves an inheriting session inheriting', async () => {
    const meta: Record<string, unknown> = { cwd: undefined, mcpServerNames: undefined }
    const session = makeSession(meta, {
      dynamicMcpServers: { a: { type: 'stdio', command: 'node' }, pw: { type: 'stdio', command: 'node' } },
    })
    const { deps, setMcpServers } = makeDeps(session)
    const m = new SessionMcpManager(deps)
    await m.detachGlobalMcpServer('s1', 'pw')
    expect(setMcpServers).toHaveBeenCalledWith({ a: expect.anything() })
    expect(meta.mcpServerNames).toBeUndefined()
  })

  it('drops a still-stored disabled server (set_enabled(false) shape)', async () => {
    const meta: Record<string, unknown> = { cwd: undefined, mcpServerNames: ['a', 'pw'] }
    const session = makeSession(meta, {
      dynamicMcpServers: { a: { type: 'stdio', command: 'node' }, pw: { type: 'stdio', command: 'node' } },
    })
    const { deps, setMcpServers } = makeDeps(session, { pw: { type: 'stdio', command: 'node', enabled: false } })
    const m = new SessionMcpManager(deps)
    await m.detachGlobalMcpServer('s1', 'pw')
    expect(setMcpServers).toHaveBeenCalledWith({ a: expect.anything() })
    expect(meta.mcpServerNames).toEqual(['a'])
  })
})
