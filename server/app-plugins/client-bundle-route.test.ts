import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppPluginStore } from './app-plugin-store.js'
import { AppPluginManager } from './app-plugin-manager.js'
import { buildAppPluginRouter } from './routes.js'
import type { SessionManager } from '../session-manager.js'

const smStub = { subscribeSessionCleared: () => null } as unknown as SessionManager

describe('app-plugins client bundle route', () => {
  let stateDir: string
  let pluginDir: string
  let manager: AppPluginManager
  let app: Hono

  beforeEach(async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'client-route-'))
    pluginDir = mkdtempSync(join(tmpdir(), 'client-plugin-'))
    mkdirSync(join(pluginDir, 'dist'), { recursive: true })
    writeFileSync(join(pluginDir, 'dist', 'client.mjs'), 'export default { activate() {} }\n')
    writeFileSync(
      join(pluginDir, 'crw-plugin.json'),
      JSON.stringify({
        manifestVersion: 2,
        id: 'test.client',
        name: 'test',
        version: '1.0.0',
        engines: { claudeReactWeb: '^0.8.0', pluginApi: '^2.0.0', node: '>=20' },
        runtime: { client: 'dist/client.mjs' },
        permissions: [],
        contributes: { commands: [], contextMenus: [], actions: [], configuration: { properties: [] } },
      }),
    )
    manager = new AppPluginManager({
      store: new AppPluginStore({ stateDir }),
      stateDir,
      hostVersion: '0.8.0',
      hostNodeMajor: 22,
      sm: smStub,
    })
    await manager.install({ type: 'local', path: pluginDir })
    app = new Hono()
    app.route('/', buildAppPluginRouter(manager))
  })

  afterEach(async () => {
    await manager.shutdown().catch(() => {})
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    rmSync(pluginDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('serves the declared client bundle as JavaScript with no-store', async () => {
    const res = await app.request('/test.client/client.js')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await res.text()).toContain('activate()')
  })

  it('404s when the manifest declares no runtime.client', async () => {
    writeFileSync(join(pluginDir, 'crw-plugin.json'), JSON.stringify({
      manifestVersion: 2,
      id: 'test.noclient',
      name: 'test',
      version: '1.0.0',
      engines: { claudeReactWeb: '^0.8.0', pluginApi: '^2.0.0', node: '>=20' },
      runtime: { service: 'dist/client.mjs' },
      permissions: [],
      contributes: { commands: [], contextMenus: [], actions: [], configuration: { properties: [] } },
    }))
    await manager.install({ type: 'local', path: pluginDir })
    const res = await app.request('/test.noclient/client.js')
    expect(res.status).toBe(404)
  })

  it('404s for an unknown plugin', async () => {
    const res = await app.request('/nope/client.js')
    expect(res.status).toBe(404)
  })
})
