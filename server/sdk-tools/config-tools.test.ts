import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { rmSync } from 'node:fs'
import { ToolServerRegistry } from '../tool-servers/registry.js'
import { HOST_TOOL_PLUGIN_ID } from '../../shared/first-party.js'
import { registerConfigToolServers } from './config-tools.js'
import { McpConfigStore } from '../mcp-config.js'
import { createMcpServer } from '../mcp-ops.js'
import { MpStore } from '../mp-store.js'
import { tempDir, pluginToolCtx } from '../__test-utils__/index.js'
import type { SessionManager } from '../session-manager.js'

describe('registerConfigToolServers', () => {
  let dir: string
  let mcpStore: McpConfigStore
  let mpStore: MpStore
  beforeEach(async () => {
    dir = tempDir('config-tools')
    mcpStore = new McpConfigStore({ stateDir: dir })
    await mcpStore.load()
    mpStore = new MpStore({ stateDir: dir })
    await mpStore.load()
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const sm = {
    attachGlobalMcpServer: vi.fn(async () => ({ alreadyAttached: false, added: ['pw'], removed: [], errors: {} })),
    detachGlobalMcpServer: vi.fn(async () => ({ alreadyAttached: false, added: [], removed: ['pw'], errors: {} })),
    reloadSkillsForCwd: vi.fn(async () => ({ reloaded: [], failed: [] })),
    get: vi.fn((id: string) => ({ id, cwd: '/repo' })),
  } as unknown as SessionManager

  function register(registry: ToolServerRegistry) {
    registerConfigToolServers({ registry, sm, mcpStore, mpStore, stateDir: dir })
  }

  it('registers the three servers under the host identity and is idempotent', () => {
    const registry = new ToolServerRegistry()
    register(registry)
    register(registry)
    expect(registry.list().map((s) => s.serverId).sort()).toEqual([
      'marketplace-tools', 'mcp-tools', 'skills-tools',
    ])
    for (const name of ['skills-tools', 'mcp-tools', 'marketplace-tools']) {
      const server = registry.get(name)!
      expect(server.defaultEnabled).toBe(true)
      expect(server.requiresCwd).toBe(false)
      expect(server.pluginId).toBe(HOST_TOOL_PLUGIN_ID)
      expect(server.source).toBe('bundled')
      expect(server.tools.length).toBeGreaterThan(0)
    }
  })

  it('derives the read-only / mutating FQN sets from the tool annotations', () => {
    const registry = new ToolServerRegistry()
    register(registry)
    const readOnly = registry.readOnlyToolFqns()
    expect(readOnly).toEqual(new Set([
      'mcp__skills-tools__list', 'mcp__skills-tools__get', 'mcp__skills-tools__validate',
      'mcp__mcp-tools__list', 'mcp__mcp-tools__get',
      'mcp__marketplace-tools__list', 'mcp__marketplace-tools__plugins', 'mcp__marketplace-tools__check_updates',
    ]))
    const mutating = registry.mutatingToolFqns()
    for (const fqn of ['mcp__skills-tools__create', 'mcp__mcp-tools__add', 'mcp__marketplace-tools__add']) {
      expect(mutating.has(fqn)).toBe(true)
    }
    for (const fqn of readOnly) expect(mutating.has(fqn)).toBe(false)
  })

  it('builds a session-bound in-process server from the registry', () => {
    const registry = new ToolServerRegistry()
    register(registry)
    const built = registry.build({ serverId: 'mcp-tools', sessionId: 's1', cwd: '/repo' })
    expect(built?.type).toBe('sdk')
    expect(built?.name).toBe('mcp-tools')
  })

  it('createContext reads the calling session cwd from the manager', () => {
    const registry = new ToolServerRegistry()
    register(registry)
    const ctx = registry.get('skills-tools')!.createContext({
      sessionId: 's1',
      signal: new AbortController().signal,
      toolCallId: 'call-1',
    })
    expect(ctx.pluginId).toBe(HOST_TOOL_PLUGIN_ID)
    expect(ctx.sessionId).toBe('s1')
    expect(ctx.cwd).toBe('/repo')
    expect(sm.get).toHaveBeenCalledWith('s1')
  })

  it('wires mcp-tools add to the store and the calling session', async () => {
    const registry = new ToolServerRegistry()
    register(registry)
    const tool = registry.get('mcp-tools')!.tools.find((t) => t.name === 'add')!
    const res = await tool.handler({ name: 'pw', command: 'node', args: ['x.js'] } as never, pluginToolCtx({ sessionId: 's1' }))
    expect(res.isError ?? false).toBe(false)
    expect(mcpStore.get('pw')?.command).toBe('node')
    expect(sm.attachGlobalMcpServer).toHaveBeenCalledWith('s1', 'pw')
  })

  it('mcp-tools list never exposes env/header values', async () => {
    const registry = new ToolServerRegistry()
    register(registry)
    createMcpServer(mcpStore, { name: 'pw', command: 'node', env: { TOKEN: 's3cr3t' } })
    const tool = registry.get('mcp-tools')!.tools.find((t) => t.name === 'list')!
    const res = await tool.handler({} as never, pluginToolCtx({ sessionId: 's1' }))
    const firstText = (r: { content?: Array<{ type: string; text?: string }> }) =>
      r.content?.find((c) => c.type === 'text')?.text ?? ''
    const body = firstText(res)
    expect(body).toContain('envKeys')
    expect(body).not.toContain('s3cr3t')
  })
})
