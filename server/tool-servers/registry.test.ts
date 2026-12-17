import { describe, expect, it, vi } from 'vitest'
import { ToolServerRegistry } from './registry.js'
import { validateManifest } from '../../shared/app-plugins/manifest-validator.js'
import type { PluginToolDefinition, PluginToolContext } from './types.js'

function ctx(): PluginToolContext {
  return {
    pluginId: 'demo.claude-react-web',
    sessionId: 's1',
    cwd: '/repo',
    toolCallId: 'call-1',
    signal: new AbortController().signal,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    git: {} as PluginToolContext['git'],
    ai: { request: vi.fn() },
    storage: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
    secrets: { get: vi.fn(), set: vi.fn() },
    config: { get: vi.fn(async () => ({})) },
    workspace: { read: vi.fn(), write: vi.fn() },
    session: { read: vi.fn(), send: vi.fn(), interrupt: vi.fn(), list: vi.fn(), contextUsage: vi.fn(), compact: vi.fn() },
    network: { fetch: vi.fn() },
    dialogs: { approve: vi.fn(async () => ({ outcome: 'unavailable' as const, reason: 'test' })) },
  }
}

const tool = (name: string, readOnly: boolean): PluginToolDefinition => ({
  name,
  description: name,
  input: {},
  annotations: { readOnlyHint: readOnly },
  handler: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
})

function registration(overrides: Partial<Parameters<ToolServerRegistry['register']>[0]> = {}) {
  return {
    serverId: 'demo-tools',
    pluginId: 'demo.claude-react-web',
    source: 'installed' as const,
    title: 'Demo tools',
    defaultEnabled: true,
    requiresCwd: true,
    tools: [tool('read_thing', true), tool('write_thing', false)],
    createContext: () => ctx(),
    ...overrides,
  }
}

describe('ToolServerRegistry', () => {
  it('lists tool metadata and derives read-only / mutating FQNs', () => {
    const r = new ToolServerRegistry()
    r.register(registration())
    expect(r.listToolDefs()).toMatchObject([
      { id: 'demo-tools', pluginId: 'demo.claude-react-web', tools: [{ name: 'read_thing', readOnly: true }, { name: 'write_thing', readOnly: false }] },
    ])
    expect(r.readOnlyToolFqns().has('mcp__demo-tools__read_thing')).toBe(true)
    expect(r.mutatingToolFqns().has('mcp__demo-tools__write_thing')).toBe(true)
    expect(r.mutatingToolFqns().has('mcp__demo-tools__read_thing')).toBe(false)
  })

  it('derives mutating as the exact complement of read-only annotations', () => {
    const r = new ToolServerRegistry()
    r.register(registration({ tools: [tool('ro', true), tool('rw', false)] }))
    expect([...r.readOnlyToolFqns()]).toEqual(['mcp__demo-tools__ro'])
    expect([...r.mutatingToolFqns()]).toEqual(['mcp__demo-tools__rw'])
  })

  it('gets and lists registered servers; unknown ids resolve to undefined', () => {
    const r = new ToolServerRegistry()
    r.register(registration())
    expect(r.get('demo-tools')?.serverId).toBe('demo-tools')
    expect(r.get('nope')).toBeUndefined()
    expect(r.list().map((s) => s.serverId)).toEqual(['demo-tools'])
  })

  it('rejects duplicate server ids and undeclared registration is enforced by the caller', () => {
    const r = new ToolServerRegistry()
    r.register(registration())
    expect(() => r.register(registration())).toThrow(/already registered/)
  })

  it('lease disposal is fail-closed and idempotent', () => {
    const r = new ToolServerRegistry()
    const lease = r.register(registration())
    expect(r.get('demo-tools')).toBeDefined()
    lease.dispose()
    lease.dispose()
    expect(r.get('demo-tools')).toBeUndefined()
    expect(lease.active).toBe(false)
  })

  it('requiresCwd servers are skipped without a cwd', () => {
    const r = new ToolServerRegistry()
    r.register(registration())
    expect(r.injectAll(null, 's1', () => true)).toBeUndefined()
    expect(r.injectAll('/repo', 's1', () => true)).toHaveProperty('demo-tools')
  })

  it('respects the enabled resolver and reports build failures per server', () => {
    const r = new ToolServerRegistry()
    r.register(registration())
    expect(r.injectAll('/repo', 's1', () => false)).toBeUndefined()

    // A duplicate tool name makes createInProcessMcpServer throw at build
    // time; only that server is skipped, the failure is reported via onError.
    r.register(registration({
      serverId: 'broken-tools',
      tools: [tool('dup', true), tool('dup', false)],
    }))
    const onError = vi.fn()
    const injected = r.injectAll('/repo', 's1', () => true, onError)
    expect(onError).toHaveBeenCalledWith('broken-tools', expect.stringMatching(/already registered/i))
    expect(Object.keys(injected ?? {})).toEqual(['demo-tools'])
  })
})

describe('bundled git-tools manifest', () => {
  it('declares every write/sync operation under the matching permission', async () => {
    const { readFile } = await import('node:fs/promises')
    const manifest: any = JSON.parse(await readFile(new URL('../../plugins/git-tools/crw-plugin.json', import.meta.url), 'utf8'))
    const validation = validateManifest(manifest, { hostVersion: '0.8.0', hostNodeMajor: 20 })
    expect(validation.ok).toBe(true)
    expect(validation.permissions.map((p) => p.permission)).toEqual(['git.read', 'git.write', 'git.sync'])
    const byPerm = new Map<string, any>(manifest.permissions.map((p: any) => [typeof p === 'string' ? p : p.permission, p]))
    expect(byPerm.get('git.write').params.operations).toEqual(expect.arrayContaining(['stage', 'commit', 'discard', 'worktree-create']))
    expect(byPerm.get('git.sync').params.operations).toEqual(['pull', 'push', 'force-push'])
    expect(manifest.contributes.toolServers[0]).toMatchObject({ id: 'git-tools', defaultEnabled: true, requiresCwd: true })
  })
})
