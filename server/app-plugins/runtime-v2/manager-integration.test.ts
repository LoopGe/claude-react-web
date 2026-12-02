import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppPluginStore } from '../app-plugin-store.js'
import { AppPluginManager } from '../app-plugin-manager.js'
import type { SessionManager } from '../../session-manager.js'

const smStub = {} as unknown as SessionManager

function buildV2PluginDir(root: string, id: string, serviceBody: string, widgets: unknown[] = []): string {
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
      permissions: [],
      contributes: {
        commands: [{ id: 'run', title: 'Run' }],
        contextMenus: [],
        actions: [],
        widgets,
        configuration: { properties: [] },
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

  it('disables the plugin and records lastError when activate() throws', async () => {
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
    expect(info?.enabled).toBe(false)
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
})
