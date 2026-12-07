import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppPluginStore } from './app-plugin-store.js'
import { AppPluginManager } from './app-plugin-manager.js'
import { buildAppPluginRouter } from './routes.js'
import type { SessionManager } from '../session-manager.js'

const smStub = { subscribeSessionCleared: () => null } as unknown as SessionManager

const MANIFEST = {
  manifestVersion: 2,
  id: 'test.consent',
  name: 'Consent test',
  description: 'A plugin used to exercise the inspect-first install.',
  version: '1.0.0',
  engines: { claudeReactWeb: '^0.6.0', pluginApi: '^2.0.0', node: '>=20' },
  runtime: { service: 'dist/service.mjs' },
  permissions: ['storage', 'ui.notifications'],
  contributes: { commands: [], contextMenus: [], actions: [], configuration: { properties: [] } },
}

describe('app-plugins inspect + install consent routes', () => {
  let stateDir: string
  let pluginDir: string
  let manager: AppPluginManager
  let app: Hono

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'inspect-route-'))
    pluginDir = mkdtempSync(join(tmpdir(), 'inspect-plugin-'))
    writeFileSync(join(pluginDir, 'crw-plugin.json'), JSON.stringify(MANIFEST))
    const store = new AppPluginStore({ stateDir })
    manager = new AppPluginManager({ store, stateDir, hostVersion: '0.6.0', hostNodeMajor: 20, sm: smStub })
    app = new Hono()
    app.route('/', buildAppPluginRouter(manager))
  })

  afterEach(async () => {
    await manager.shutdown().catch(() => {})
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    rmSync(pluginDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('inspects a valid source without installing it', async () => {
    const res = await app.request('/inspect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: { type: 'local', path: pluginDir } }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { inspection: { ok: boolean; permissions: unknown[]; manifest: { id: string } } }
    expect(body.inspection.ok).toBe(true)
    expect(body.inspection.manifest.id).toBe('test.consent')
    expect(body.inspection.permissions).toHaveLength(2)
    expect(manager.list()).toHaveLength(0)
  })

  it('reports a source without a manifest as not installable', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'inspect-empty-'))
    try {
      const res = await app.request('/inspect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: { type: 'local', path: empty } }),
      })
      const body = await res.json() as { inspection: { ok: boolean; errors: string[] } }
      expect(body.inspection.ok).toBe(false)
      expect(body.inspection.errors.join(' ')).toMatch(/crw-plugin\.json/)
    } finally {
      rmSync(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })

  it('refuses install without an explicit trust acknowledgement', async () => {
    const res = await app.request('/install', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: { type: 'local', path: pluginDir } }),
    })
    expect(res.status).toBe(400)
    expect(manager.list()).toHaveLength(0)
  })

  it('installs with acceptTrust and honours an explicit permission subset', async () => {
    const res = await app.request('/install', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        source: { type: 'local', path: pluginDir },
        consent: { acceptTrust: true, granted: ['storage'] },
      }),
    })
    expect(res.status).toBe(200)
    expect(manager.list()).toHaveLength(1)
    expect(manager.list()[0].bundled).toBe(false)
    const perms = manager.getPermissions('test.consent')
    expect(perms.granted.map((p) => p.permission)).toEqual(['storage'])
  })
})
