import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { AppPluginStore } from './app-plugin-store.js'
import { AppPluginManager } from './app-plugin-manager.js'
import { AppPluginDesiredStore } from './desired-store.js'
import { AppPluginMarketplaceStore } from './marketplace-store.js'
import { migrateAppPluginState } from './migrate.js'
import { BUILTIN_MARKETPLACE_ID } from './builtin-marketplace.js'
import type { SessionManager } from '../session-manager.js'

const smStub = { subscribeSessionCleared: () => null } as unknown as SessionManager

function buildPlugin(
  root: string,
  id: string,
  opts: { version?: string; service?: string; onStartup?: boolean } = {},
): string {
  const dir = join(root, id.replace(/\./g, '_'))
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(join(dir, 'dist', 'service.mjs'), opts.service ?? 'export default { activate() {}, deactivate() {} }\n')
  writeFileSync(join(dir, 'crw-plugin.json'), JSON.stringify({
    manifestVersion: 2,
    id,
    name: id,
    version: opts.version ?? '1.0.0',
    engines: { claudeReactWeb: '^0.8.0', pluginApi: '^2.0.0', node: '>=20' },
    runtime: { service: 'dist/service.mjs' },
    activationEvents: opts.onStartup ? ['onStartup'] : undefined,
    permissions: ['storage'],
    contributes: {
      commands: [{ id: `${id}.run`, title: 'Run' }],
      contextMenus: [],
      actions: [],
      configuration: { properties: [] },
    },
  }))
  return dir
}

function manager(stateDir: string, host: 'web' | 'desktop'): AppPluginManager {
  return new AppPluginManager({
    store: new AppPluginStore({ stateDir, host }),
    stateDir,
    hostVersion: '0.8.0',
    hostNodeMajor: 22,
    sm: smStub,
  })
}


describe('App Plugin desired-state split (web + desktop)', () => {
  let stateDir: string
  const managers: AppPluginManager[] = []

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'ap-split-'))
    managers.length = 0
  })
  afterEach(async () => {
    for (const m of managers.reverse()) await m.shutdown().catch(() => undefined)
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('shares desired state but materializes a separate pointer per host', async () => {
    const dir = buildPlugin(stateDir, 'com.example.split')
    const web = manager(stateDir, 'web')
    managers.push(web)
    await web.initialize()
    await web.install({ type: 'local', path: dir }, { store: true })
    await web.enable('com.example.split')

    const desktop = manager(stateDir, 'desktop')
    managers.push(desktop)
    await desktop.initialize()

    const webInfo = web.get('com.example.split')!
    const desktopInfo = desktop.get('com.example.split')!
    expect(webInfo.enabled).toBe(true)
    expect(desktopInfo.enabled).toBe(true)
    expect(desktopInfo.version).toBe('1.0.0')

    // One shared artifact, one pointer per host.
    expect(existsSync(join(stateDir, 'app-plugins', 'artifacts', 'com.example.split', '1.0.0'))).toBe(true)
    const webHost = JSON.parse(readFileSync(join(stateDir, 'app-plugins', 'hosts', 'web', 'registry.json'), 'utf8')) as {
      records: Record<string, { installedVersion?: string; enabled?: boolean; runtimeState?: string }>
    }
    const desktopHost = JSON.parse(readFileSync(join(stateDir, 'app-plugins', 'hosts', 'desktop', 'registry.json'), 'utf8')) as {
      records: Record<string, { installedVersion?: string; enabled?: boolean; runtimeState?: string }>
    }
    expect(webHost.records['com.example.split']?.installedVersion).toBe('1.0.0')
    expect(desktopHost.records['com.example.split']?.installedVersion).toBe('1.0.0')
    expect(webHost.records['com.example.split']).not.toHaveProperty('enabled')
    expect(desktopHost.records['com.example.split']).not.toHaveProperty('runtimeState')

    const desired = JSON.parse(readFileSync(join(stateDir, 'app-plugins', 'desired.json'), 'utf8')) as {
      plugins: Record<string, { enabled: boolean }>
    }
    expect(desired.plugins['com.example.split']?.enabled).toBe(true)
    expect(JSON.stringify(desired)).not.toContain('runtimeState')
  })

  it("propagates disable and uninstall without touching the other host's runtime", async () => {
    const dir = buildPlugin(stateDir, 'com.example.toggle')
    const web = manager(stateDir, 'web')
    managers.push(web)
    await web.initialize()
    await web.install({ type: 'local', path: dir }, { store: true })
    await web.enable('com.example.toggle')

    const desktop = manager(stateDir, 'desktop')
    managers.push(desktop)
    await desktop.initialize()
    expect(desktop.get('com.example.toggle')?.enabled).toBe(true)

    await desktop.disable('com.example.toggle')
    await web.syncDesired()
    expect(web.get('com.example.toggle')?.enabled).toBe(false)
    expect(web.get('com.example.toggle')?.runtimeState).toBe('disabled')

    await web.uninstall('com.example.toggle')
    await desktop.syncDesired()
    expect(desktop.get('com.example.toggle')).toBeUndefined()
    // The shared immutable artifact is retained for the other host / rollback;
    // GC is a later phase.
    expect(existsSync(join(stateDir, 'app-plugins', 'artifacts', 'com.example.toggle', '1.0.0'))).toBe(true)
  })

  it('materializes a desired local marketplace and its plugin on the other host', async () => {
    const id = 'com.example.market-plugin'
    const marketDir = join(stateDir, 'market')
    mkdirSync(marketDir, { recursive: true })
    const pluginDir = buildPlugin(marketDir, id)
    writeFileSync(join(marketDir, 'app-plugins-marketplace.json'), JSON.stringify({
      name: 'Local Market',
      appPlugins: [{ name: id, dir: pluginDir.slice(marketDir.length + 1) }],
    }))
    const desired = new AppPluginDesiredStore({ stateDir })
    await desired.load()
    await desired.putMarketplace({
      id: 'local-market',
      displayName: 'Local Market',
      source: { type: 'local', path: marketDir },
      addedAt: 1,
      updatedAt: 1,
    })

    const webMp = new AppPluginMarketplaceStore({ stateDir, host: 'web' })
    await webMp.load()
    const web = new AppPluginManager({
      store: new AppPluginStore({ stateDir, host: 'web' }),
      stateDir,
      hostVersion: '0.8.0',
      hostNodeMajor: 22,
      sm: smStub,
      marketplaceStore: webMp,
    })
    managers.push(web)
    await web.initialize()
    await web.install({ type: 'marketplace', marketplaceId: 'local-market', pluginName: id })
    await web.enable(id)

    const desktopMp = new AppPluginMarketplaceStore({ stateDir, host: 'desktop' })
    await desktopMp.load()
    const desktop = new AppPluginManager({
      store: new AppPluginStore({ stateDir, host: 'desktop' }),
      stateDir,
      hostVersion: '0.8.0',
      hostNodeMajor: 22,
      sm: smStub,
      marketplaceStore: desktopMp,
    })
    managers.push(desktop)
    await desktop.initialize()
    expect(desktop.get(id)?.enabled).toBe(true)
    expect(desktop.get(id)?.version).toBe('1.0.0')
    expect(desktopMp.get('local-market')?.cloneDir).toBe(marketDir)
  })

  it('gates materialization on the shared grant even without a pendingConsent entry', async () => {
    const id = 'com.example.gate'
    const sourceDir = buildPlugin(stateDir, id)
    const desired = new AppPluginDesiredStore({ stateDir })
    await desired.load()
    await desired.applyBatch({
      patches: [{
        id,
        create: true,
        source: { type: 'local', path: sourceDir, mode: 'linked' },
        version: { kind: 'linked' },
        enabled: true,
        grantedPermissions: [],
      }],
    })

    const desktop = manager(stateDir, 'desktop')
    managers.push(desktop)
    await desktop.initialize()
    expect(desktop.get(id)?.runtimeState).toBe('permission-required')

    await desktop.setPermissions(id, ['storage'])
    expect(desktop.get(id)?.runtimeState).toBe('inactive')
  })

  it('keeps an activation crash host-local (does not disable the other host)', async () => {
    const id = 'com.example.crash'
    const dir = buildPlugin(stateDir, id, {
      service: "export default { activate() { throw new Error('boom on web') }, deactivate() {} }\n",
    })
    const web = manager(stateDir, 'web')
    managers.push(web)
    await web.initialize()
    await web.install({ type: 'local', path: dir }, { store: true })
    await web.enable(id)

    const desktop = manager(stateDir, 'desktop')
    managers.push(desktop)
    await desktop.initialize()
    expect(desktop.get(id)?.enabled).toBe(true)

    await expect(web.executeCommand({
      pluginId: id,
      commandId: 'run',
      context: { invocationId: 'x', commandId: 'run', invokedAt: 1, source: 'global' },
    })).rejects.toThrow()
    const webInfo = web.get(id)!
    expect(webInfo.enabled).toBe(true)
    expect(webInfo.runtimeState).toBe('quarantined')
    expect(webInfo.lastError).toContain('boom on web')

    await desktop.syncDesired()
    const desktopInfo = desktop.get(id)!
    expect(desktopInfo.enabled).toBe(true)
    expect(desktopInfo.runtimeState).not.toBe('quarantined')

    const desired = JSON.parse(readFileSync(join(stateDir, 'app-plugins', 'desired.json'), 'utf8')) as {
      plugins: Record<string, { enabled: boolean }>
    }
    expect(desired.plugins[id]?.enabled).toBe(true)
  })

  it('migrates the legacy shared registry into desired + the web host root', async () => {
    const id = 'com.example.legacy'
    const sourceDir = buildPlugin(stateDir, id)
    const manifestRaw = readFileSync(join(sourceDir, 'crw-plugin.json'), 'utf8')
    const manifestHash = createHash('sha256').update(manifestRaw).digest('hex')
    mkdirSync(join(stateDir, 'app-plugins'), { recursive: true })
    mkdirSync(join(stateDir, 'plugin-store', id, '1.0.0'), { recursive: true })
    mkdirSync(join(stateDir, 'plugin-store', id, '1.0.0', 'dist'), { recursive: true })
    writeFileSync(join(stateDir, 'plugin-store', id, '1.0.0', 'crw-plugin.json'), manifestRaw)
    writeFileSync(join(stateDir, 'plugin-store', id, '1.0.0', 'dist', 'service.mjs'), 'export default { activate() {}, deactivate() {} }\n')
    writeFileSync(join(stateDir, 'app-plugins', 'registry.json'), JSON.stringify({
      version: 1,
      plugins: {
        [id]: {
          id,
          installedVersion: '1.0.0',
          enabled: true,
          source: {
            type: 'local',
            path: join(stateDir, 'plugin-store', id, '1.0.0'),
            mode: 'store',
            sourceDir,
            addedAt: 1,
          },
          manifestHash,
          manifest: JSON.parse(manifestRaw),
          grantedPermissions: [{ permission: 'storage', params: {} }],
          runtimeState: 'inactive',
        },
      },
    }))
    writeFileSync(join(stateDir, 'app-plugins', 'default-installed.json'), JSON.stringify({ ids: [id] }))
    writeFileSync(join(stateDir, 'app-plugins', 'marketplaces.json'), JSON.stringify({
      version: 1,
      marketplaces: {
        [BUILTIN_MARKETPLACE_ID]: { id: BUILTIN_MARKETPLACE_ID, displayName: 'Built-in', source: { type: 'local', path: 'x' } },
        'my-market': {
          id: 'my-market',
          displayName: 'My Market',
          source: { type: 'https', url: 'https://example.com/market.git' },
          cloneDir: 'ignored',
          addedAt: 2,
          lastRefreshedAt: 3,
          lastSha: 'sha',
          manifest: { plugins: [] },
        },
      },
    }))

    const result = await migrateAppPluginState(stateDir)
    expect(result.migrated).toBe(true)
    expect(existsSync(join(stateDir, 'app-plugins', 'artifacts', id, '1.0.0', 'crw-plugin.json'))).toBe(true)
    expect(existsSync(join(stateDir, 'app-plugins', 'hosts', 'web', 'registry.legacy.json'))).toBe(true)

    const desired = JSON.parse(readFileSync(join(stateDir, 'app-plugins', 'desired.json'), 'utf8')) as {
      plugins: Record<string, { enabled: boolean; version: { kind: string; version?: string } }>
      marketplaces: Record<string, unknown>
      defaultsHandled: string[]
    }
    expect(desired.plugins[id]?.enabled).toBe(true)
    expect(desired.plugins[id]?.version).toMatchObject({ kind: 'pinned', version: '1.0.0' })
    expect(desired.marketplaces).toHaveProperty('my-market')
    expect(desired.marketplaces).not.toHaveProperty(BUILTIN_MARKETPLACE_ID)
    expect(desired.defaultsHandled).toContain(id)

    const booted = manager(stateDir, 'web')
    managers.push(booted)
    await booted.initialize()
    expect(booted.get(id)?.enabled).toBe(true)
    expect(booted.get(id)?.version).toBe('1.0.0')
    // Re-running migration is a no-op.
    expect((await migrateAppPluginState(stateDir)).migrated).toBe(false)
  })
})
