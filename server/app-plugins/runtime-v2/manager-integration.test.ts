import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppPluginStore } from '../app-plugin-store.js'
import { AppPluginManager } from '../app-plugin-manager.js'
import { toolServerRegistry } from '../../tool-servers/registry.js'
import { memorySourceRegistry } from '../../memory-sources/registry.js'
import type { SessionManager } from '../../session-manager.js'
import type { PluginCtx } from './types.js'
import { ManagedMcpStore } from '../../mcp/managed-store.js'
import { ManagedMcpRegistry } from '../../mcp/managed-registry.js'
import { connectorContextRegistry } from '../../connector-context/registry.js'
import type { ManagedMcpServerHandle } from '../../../shared/app-plugins/connector.js'

const smStub = {} as unknown as SessionManager

function buildV2PluginDir(
  root: string,
  id: string,
  serviceBody: string,
  widgets: unknown[] = [],
  extraContributes: Record<string, unknown> = {},
  permissions: string[] = [],
): string {
  const dir = join(root, id.replace(/\./g, '_'))
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(join(dir, 'dist', 'service.mjs'), serviceBody)
  writeFileSync(
    join(dir, 'crw-plugin.json'),
    JSON.stringify({
      manifestVersion: 2,
      id,
      name: id,
      version: '1.0.0',
      engines: { claudeReactWeb: '^0.8.0', pluginApi: '^2.0.0', node: '>=20' },
      runtime: { service: 'dist/service.mjs' },
      permissions,
      contributes: {
        commands: [{ id: 'run', title: 'Run' }],
        contextMenus: [],
        actions: [],
        widgets,
        configuration: { properties: [] },
        ...extraContributes,
      },
    }),
  )
  return dir
}

describe('AppPluginManager — runtime v2 routing', () => {
  let stateDir: string
  let manager: AppPluginManager

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'apm-v2-'))
    manager = new AppPluginManager({
      store: new AppPluginStore({ stateDir }),
      stateDir,
      hostVersion: '0.8.0',
      hostNodeMajor: 22,
      sm: smStub,
    })
  })

  afterEach(async () => {
    await manager.shutdown().catch(() => {})
    delete (globalThis as { __lateCtx?: PluginCtx }).__lateCtx
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('runs a v2 command in-process without a subprocess', async () => {
    const id = 'com.example.v2run'
    const dir = buildV2PluginDir(
      stateDir,
      id,
      `export default {
        activate(ctx) {
          ctx.commands.register('run', (c) => ({ type: 'notification', invocationId: c.invocationId, level: 'success', title: 'v2:' + ctx.pluginId }))
        },
      }`,
    )
    const installed = await manager.install({ type: 'local', path: dir })
    expect(installed.permissionRequired).toBe(false)
    await manager.enable(id)
    const result = await manager.executeCommand({
      pluginId: id,
      commandId: 'run',
      context: { invocationId: 'ignored', commandId: 'run', invokedAt: 1, source: 'global' },
    })
    expect(result).toMatchObject({ type: 'notification', level: 'success', title: `v2:${id}` })
    // Server-generated invocationId wins over the client-supplied one.
    expect((result as { invocationId: string }).invocationId).not.toBe('ignored')
  })

  it('routes mention candidates and resolve to a declared source', async () => {
    const id = 'com.example.v2mention'
    const sourceId = `${id}.issues`
    const dir = buildV2PluginDir(
      stateDir,
      id,
      `export default {
        activate(ctx) {
          // Local id: the pool qualifies it against the declaration.
          ctx.mentions.register('issues', {
            candidates: (p) => ({ items: [{ id: 'i-1', label: p.query.toUpperCase(), kind: 'mention' }] }),
            resolve: (p) => ({ text: 'issue ' + p.id }),
          })
        },
      }`,
      [],
      { mentionSources: [{ id: sourceId, prefix: 'issues:', title: 'Issues' }] },
    )
    await manager.install({ type: 'local', path: dir })
    await manager.enable(id)

    const candidates = await manager.mentionCandidates(id, { sourceId, query: 'bug', limit: 20 })
    expect(candidates).toMatchObject({ items: [{ id: 'i-1', label: 'BUG' }] })
    const resolved = await manager.mentionResolve(id, { sourceId, id: 'i-1', token: '@plugin:issues:i-1' })
    expect(resolved).toMatchObject({ text: 'issue i-1' })
  })

  it('rejects a mention source the plugin never declared', async () => {
    const id = 'com.example.v2mentionbad'
    const dir = buildV2PluginDir(
      stateDir,
      id,
      `export default { activate(ctx) { ctx.mentions.register('rogue', { candidates: () => ({ items: [] }) }) } }`,
    )
    await manager.install({ type: 'local', path: dir })
    // Activation is lazy: enable() only registers the plugin, the undeclared
    // registration throws on the first call that force-loads the service.
    await manager.enable(id)
    await expect(manager.mentionCandidates(id, { sourceId: `${id}.rogue`, query: 'q', limit: 20 })).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining('undeclared mention source'),
    })
  })

  it('quarantines the plugin on this host when activate() throws', async () => {
    const id = 'com.example.v2bad'
    const dir = buildV2PluginDir(
      stateDir,
      id,
      `export default { activate() { throw new Error('boom on activate') } }`,
    )
    await manager.install({ type: 'local', path: dir })
    await manager.enable(id)
    await expect(
      manager.executeCommand({
        pluginId: id,
        commandId: 'run',
        context: { invocationId: 'x', commandId: 'run', invokedAt: 1, source: 'global' },
      }),
    ).rejects.toThrow()
    const info = manager.list().find((p) => p.id === id)
    // Shared enabled intent is untouched; the failure is host-local.
    expect(info?.enabled).toBe(true)
    expect(info?.runtimeState).toBe('quarantined')
    expect(info?.lastError).toContain('boom on activate')
  })

  it('calls deactivate() on disable', async () => {
    const id = 'com.example.v2off'
    const dir = buildV2PluginDir(
      stateDir,
      id,
      `import { writeFileSync } from 'node:fs'
       import { join } from 'node:path'
       export default {
         activate(ctx) { ctx.commands.register('run', (c) => ({ type: 'none', invocationId: c.invocationId })) },
         deactivate() { writeFileSync(join(${JSON.stringify(join(stateDir, 'app-plugins', 'data', id))}, 'deactivated.txt'), 'yes') },
       }`,
    )
    await manager.install({ type: 'local', path: dir })
    await manager.enable(id)
    await manager.executeCommand({
      pluginId: id,
      commandId: 'run',
      context: { invocationId: 'x', commandId: 'run', invokedAt: 1, source: 'global' },
    })
    await manager.disable(id)
    expect(existsSync(join(stateDir, 'app-plugins', 'data', id, 'deactivated.txt'))).toBe(true)
  })

  it('keeps widget pushes scoped to declared widgets and forwards them to the bus', async () => {
    const id = 'com.example.v2widget'
    const dir = buildV2PluginDir(
      stateDir,
      id,
      `export default {
        activate(ctx) {
          const values = [{ id: 'cpu', label: 'CPU', value: '12%' }]
          ctx.widgets.update('${id}.overview', { values })
          ctx.widgets.update('com.example.someone-else.overview', { values })
          ctx.commands.register('run', (c) => ({ type: 'none', invocationId: c.invocationId }))
        },
      }`,
      [{ id: `${id}.overview`, location: 'global.bottomLeft', kind: 'stat-grid' }],
    )
    // Subscribe BEFORE activating: the widget push happens during activate().
    const sub = manager.subscribeAppPlugins()
    const iter = sub.iterable[Symbol.asyncIterator]()
    try {
      // Snapshot event first (empty list at subscribe time).
      await iter.next()

      await manager.install({ type: 'local', path: dir })
      await manager.enable(id)
      await manager.executeCommand({
        pluginId: id,
        commandId: 'run',
        context: { invocationId: 'x', commandId: 'run', invokedAt: 1, source: 'global' },
      })

      const events: Array<{ kind: string; pluginId?: string; widgetId?: string; payload?: unknown }> = []
      while (events.length === 0) {
        const next = await Promise.race([
          iter.next(),
          new Promise<{ done: true }>((r) => setTimeout(() => r({ done: true }), 3000)),
        ])
        if ('done' in next && next.done) break
        const ev = (next as { value: unknown }).value as { kind: string; pluginId?: string; widgetId?: string; payload?: unknown }
        if (ev.kind === 'plugin-event') events.push(ev)
      }

      // The undeclared widget id was dropped, so exactly one event survived.
      expect(events).toHaveLength(1)
      expect(events[0].pluginId).toBe(id)
      expect(events[0].widgetId).toBe(`${id}.overview`)
      expect(events[0].payload).toEqual({ values: [{ id: 'cpu', label: 'CPU', value: '12%' }] })
    } finally {
      sub.unsubscribe()
    }
  })

  it('refuses host registrations from a captured ctx after disable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const id = 'com.example.v2late'
    const lateToolsId = `late-tools-${Date.now()}`
    const lateMemoryId = `late-memory-${Date.now()}`
    const dir = buildV2PluginDir(
      stateDir,
      id,
      `export default {
        activate(ctx) {
          globalThis.__lateCtx = ctx
          ctx.commands.register('run', (c) => ({ type: 'none', invocationId: c.invocationId }))
        },
      }`,
      [],
      {
        toolServers: [{ id: lateToolsId, title: 'Late tools', defaultEnabled: false, requiresCwd: false }],
        memorySources: [{ id: lateMemoryId, title: 'Late memory' }],
      },
      ['memory.files.read'],
    )
    await manager.install({ type: 'local', path: dir })
    await manager.enable(id)
    // Activation is lazy: one command forces the service to load and capture ctx.
    await manager.executeCommand({
      pluginId: id,
      commandId: 'run',
      context: { invocationId: 'x', commandId: 'run', invokedAt: 1, source: 'global' },
    })
    await manager.disable(id)

    const ctx = (globalThis as { __lateCtx?: PluginCtx }).__lateCtx!
    const toolLease = ctx.tools.register(lateToolsId, { tools: [] })
    expect(toolLease.active).toBe(false)
    expect(toolServerRegistry.get(lateToolsId)).toBeUndefined()

    const memoryLease = ctx.memory.register(lateMemoryId, { read: () => ({ files: [] }) })
    expect(typeof memoryLease.dispose).toBe('function')
    expect(() => memoryLease.dispose()).not.toThrow()
    expect(memorySourceRegistry.list().some((entry) => entry.id === `${id}.${lateMemoryId}`)).toBe(false)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[app-plugins:v2-pool]'),
      expect.stringContaining(`tool server '${lateToolsId}'`),
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[app-plugins:v2-pool]'),
      expect.stringContaining(`memory source '${lateMemoryId}'`),
    )
    warn.mockRestore()
  })

  it('subscribes to a live session through ctx.session and releases it on disable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const id = 'com.example.v2sessionsub'
    const unsubscribe = vi.fn()
    const handlers: Array<(frame: unknown) => void> = []
    const onEnds: Array<() => void> = []
    const subscribePluginFrames = vi.fn(
      (sessionId: string, onFrame: (frame: unknown) => void, onEnd?: () => void) => {
        expect(sessionId).toBe('s1')
        handlers.push(onFrame)
        if (onEnd) onEnds.push(onEnd)
        return { unsubscribe }
      },
    )
    ;(smStub as unknown as { subscribePluginFrames: unknown }).subscribePluginFrames = subscribePluginFrames
    ;(globalThis as { __sessionEvents?: unknown[] }).__sessionEvents = []
    const dir = buildV2PluginDir(
      stateDir,
      id,
      `export default {
        activate(ctx) {
          globalThis.__lateCtx = ctx
          ctx.session.subscribe('s1', (ev) => { globalThis.__sessionEvents.push(ev) })
          ctx.commands.register('run', (c) => ({ type: 'none', invocationId: c.invocationId }))
        },
      }`,
      [],
      {},
      ['sessions.read'],
    )
    await manager.install({ type: 'local', path: dir })
    await manager.enable(id)
    await manager.executeCommand({
      pluginId: id,
      commandId: 'run',
      context: { invocationId: 'x', commandId: 'run', invokedAt: 1, source: 'global' },
    })
    expect(subscribePluginFrames).toHaveBeenCalledTimes(1)

    handlers[0]({ type: 'assistant', uuid: 'a1' })
    expect((globalThis as { __sessionEvents?: unknown[] }).__sessionEvents).toEqual([
      { kind: 'message', sessionId: 's1', message: { type: 'assistant', uuid: 'a1' } },
    ])
    onEnds[0]() // session teardown ends the subscriber
    expect((globalThis as { __sessionEvents?: unknown[] }).__sessionEvents).toEqual([
      { kind: 'message', sessionId: 's1', message: { type: 'assistant', uuid: 'a1' } },
      { kind: 'session-ended', sessionId: 's1' },
    ])

    await manager.disable(id)
    expect(unsubscribe).toHaveBeenCalledTimes(1)

    // Late subscribe on the captured ctx is refused before reaching the manager.
    const ctx = (globalThis as { __lateCtx?: PluginCtx }).__lateCtx!
    expect(ctx.session.subscribe('s1', () => {})).toEqual({ ok: false, error: 'plugin is not active' })
    expect(subscribePluginFrames).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[app-plugins:v2-pool]'),
      expect.stringContaining("session.subscribe('s1')"),
    )

    delete (smStub as unknown as { subscribePluginFrames?: unknown }).subscribePluginFrames
    delete (globalThis as { __lateCtx?: PluginCtx }).__lateCtx
    delete (globalThis as { __sessionEvents?: unknown[] }).__sessionEvents
    warn.mockRestore()
  })

  it('pushes declared session badges, dedupes, clears on disable and refuses late calls', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const id = 'com.example.v2badges'
    const dir = buildV2PluginDir(
      stateDir,
      id,
      `export default {
        activate(ctx) {
          globalThis.__lateCtx = ctx
          ctx.sessionBadges.set('feishu', 's1')
          ctx.sessionBadges.set('${id}.feishu', 's1')
          ctx.commands.register('run', (c) => ({ type: 'none', invocationId: c.invocationId }))
        },
      }`,
      [],
      { sessionBadges: [{ id: 'feishu', title: { en: 'Feishu', zh: '飞书' }, icon: 'icon.svg', order: 10 }] },
      [],
    )
    const sub = manager.subscribeSessionBadges()
    const iter = sub.iterable[Symbol.asyncIterator]()
    expect((await iter.next()).value).toEqual({ kind: 'snapshot', badges: [] })

    await manager.install({ type: 'local', path: dir })
    await manager.enable(id)
    await manager.executeCommand({
      pluginId: id,
      commandId: 'run',
      context: { invocationId: 'x', commandId: 'run', invokedAt: 1, source: 'global' },
    })

    expect((await iter.next()).value).toEqual({
      kind: 'changed',
      badge: { pluginId: id, badgeId: `${id}.feishu`, sessionId: 's1' },
      present: true,
    })

    await manager.disable(id)
    expect((await iter.next()).value).toEqual({
      kind: 'changed',
      badge: { pluginId: id, badgeId: `${id}.feishu`, sessionId: 's1' },
      present: false,
    })

    const ctx = (globalThis as { __lateCtx?: PluginCtx }).__lateCtx!
    ctx.sessionBadges.set('feishu', 's1')
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[app-plugins:v2-pool]'),
      expect.stringContaining('sessionBadges.set after teardown'),
    )

    delete (globalThis as { __lateCtx?: PluginCtx }).__lateCtx
    warn.mockRestore()
  })

  it('rejects an undeclared session badge from the plugin', async () => {
    const id = 'com.example.v2badgeundeclared'
    const dir = buildV2PluginDir(
      stateDir,
      id,
      `export default {
        activate(ctx) {
          ctx.sessionBadges.set('rogue', 's1')
          ctx.commands.register('run', (c) => ({ type: 'none', invocationId: c.invocationId }))
        },
      }`,
    )
    await manager.install({ type: 'local', path: dir })
    await manager.enable(id)
    await expect(
      manager.executeCommand({
        pluginId: id,
        commandId: 'run',
        context: { invocationId: 'x', commandId: 'run', invokedAt: 1, source: 'global' },
      }),
    ).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('undeclared session badge'),
    })
  })
})

describe('AppPluginManager — connector mcpServers', () => {
  let dir: string
  let manager: AppPluginManager
  let registry: ManagedMcpRegistry

  beforeEach(async () => {
    connectorContextRegistry.clear()
    dir = mkdtempSync(join(tmpdir(), 'apm-mcp-'))
    const mcpStore = new ManagedMcpStore({ stateDir: dir })
    await mcpStore.load()
    registry = new ManagedMcpRegistry({ store: mcpStore })
    manager = new AppPluginManager({
      store: new AppPluginStore({ stateDir: dir }),
      stateDir: dir,
      hostVersion: '0.8.0',
      hostNodeMajor: 22,
      sm: {} as SessionManager,
      managedMcpRegistry: registry,
    })
  })

  afterEach(async () => {
    await manager.shutdown().catch(() => {})
    delete (globalThis as { __mcpConnectorHandle?: ManagedMcpServerHandle }).__mcpConnectorHandle
    connectorContextRegistry.clear()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('registers a managed MCP server from a connector plugin and releases it on disable', async () => {
    const id = 'com.example.mcpconnector'
    const pluginDir = buildV2PluginDir(
      dir,
      id,
      `export default {
        activate(ctx) {
          globalThis.__mcpConnectorHandle = ctx.mcpServers.register({
            server: 'acme-linear',
            transport: { type: 'http', url: 'https://mcp.acme.example/mcp' },
            oauth: {},
          })
          ctx.commands.register('run', (c) => ({ type: 'none', invocationId: c.invocationId }))
        },
      }`,
      [],
      { connector: { kind: 'mcp', title: 'Acme Linear' } },
      ['mcp.register'],
    )
    await manager.install({ type: 'local', path: pluginDir })
    await manager.enable(id)
    await manager.executeCommand({
      pluginId: id,
      commandId: 'run',
      context: { invocationId: 'x', commandId: 'run', invokedAt: 1, source: 'global' },
    })

    const handle = (globalThis as { __mcpConnectorHandle?: ManagedMcpServerHandle }).__mcpConnectorHandle
    expect(handle?.serverName).toBe('acme-linear')
    expect(registry.get('acme-linear')).toBe(true)
    expect(registry.list()).toEqual([{ server: 'acme-linear', ownerPluginId: id, status: 'needs-auth' }])
    expect(connectorContextRegistry.list()).toEqual([
      expect.objectContaining({ id: 'mcp:acme-linear' }),
    ])
    expect(connectorContextRegistry.list()[0].text).toContain('mcp__acme-linear__*')
    expect(connectorContextRegistry.list()[0].text).toContain('Acme Linear')

    await manager.disable(id)
    expect(registry.get('acme-linear')).toBe(false)
    expect(connectorContextRegistry.list()).toEqual([])
  })
})
