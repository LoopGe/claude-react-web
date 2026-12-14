import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppPluginStore } from './app-plugin-store.js'
import { AppPluginMarketplaceStore } from './marketplace-store.js'
import { AppPluginManager } from './app-plugin-manager.js'
import { BUILTIN_MARKETPLACE_ID } from './builtin-marketplace.js'
import type { AppPluginMarketplaceRecord } from '../../shared/app-plugins/marketplace.js'
import type { SessionManager } from '../session-manager.js'

const smStub = { subscribeSessionCleared: () => null } as unknown as SessionManager

function writePlugin(dir: string, id: string, version = '1.0.0') {
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(join(dir, 'dist', 'service.mjs'), `export function activate(){}`)
  writeFileSync(join(dir, 'crw-plugin.json'), JSON.stringify({
    manifestVersion: 2, id, name: id, version,
    engines: { claudeReactWeb: '^0.6.0', pluginApi: '^2.0.0', node: '>=20' },
    runtime: { service: 'dist/service.mjs' },
    permissions: ['storage'],
    contributes: { commands: [{ id: `${id}.run`, title: 'Run' }], contextMenus: [], actions: [], configuration: { properties: [] } },
  }))
}

describe('AppPluginManager — marketplace install', () => {
  let stateDir: string
  let cloneDir: string
  let store: AppPluginStore
  let mpStore: AppPluginMarketplaceStore
  let manager: AppPluginManager

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'mp-inst-'))
    cloneDir = mkdtempSync(join(tmpdir(), 'mp-clone-'))
    // Build a fake marketplace clone: a plugin subdir + a catalog manifest.
    writePlugin(join(cloneDir, 'translator'), 'translator.claude-react-web')
    writeFileSync(join(cloneDir, 'app-plugins-marketplace.json'), JSON.stringify({
      name: 'Test Market',
      appPlugins: [{ name: 'translator', dir: 'translator', description: 'translate', version: '1.0.0' }],
    }))
    store = new AppPluginStore({ stateDir })
    mpStore = new AppPluginMarketplaceStore({ stateDir })
    manager = new AppPluginManager({ store, stateDir, hostVersion: '0.6.0', hostNodeMajor: 20, sm: smStub, marketplaceStore: mpStore })
    // Pre-populate the marketplace store with a record pointing at the clone
    // (bypasses gitClone — the route does that in production).
    const now = Date.now()
    const record: AppPluginMarketplaceRecord = {
      id: 'test-mp',
      displayName: 'Test Market',
      source: { type: 'https', url: 'https://example.com/test.git' },
      cloneDir,
      addedAt: now,
      lastRefreshedAt: now,
      lastSha: 'abc123',
      manifest: { name: 'Test Market', plugins: [{ name: 'translator', dir: 'translator' }] },
    }
    mpStore.upsert(record)
  })

  afterEach(async () => {
    await manager.shutdown().catch(() => {})
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    rmSync(cloneDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('installs a plugin from a marketplace with marketplace source provenance', async () => {
    const result = await manager.install({ type: 'marketplace', marketplaceId: 'test-mp', pluginName: 'translator' })
    expect(result.id).toBe('translator.claude-react-web')
    expect(result.permissionRequired).toBe(false)

    const installed = manager.list()
    expect(installed).toHaveLength(1)
    expect(installed[0].id).toBe('translator.claude-react-web')
    // Source provenance is marketplace, not local.
    const rec = store.get('translator.claude-react-web')!
    expect(rec.source.type).toBe('marketplace')
    if (rec.source.type === 'marketplace') {
      expect(rec.source.marketplaceId).toBe('test-mp')
      expect(rec.source.pluginName).toBe('translator')
      expect(rec.source.commit).toBe('abc123')
      expect(store.getDesired().plugins[rec.id]?.version).toMatchObject({
        kind: 'pinned',
        commit: 'abc123',
      })
    }
  })

  it('recordsForMarketplace lists installed plugins from a marketplace', async () => {
    await manager.install({ type: 'marketplace', marketplaceId: 'test-mp', pluginName: 'translator' })
    const recs = manager.recordsForMarketplace('test-mp')
    expect(recs).toHaveLength(1)
    expect(recs[0].id).toBe('translator.claude-react-web')
  })

  it("an update lands a new version dir and moves this host's pointer", async () => {
    await manager.install({ type: 'marketplace', marketplaceId: 'test-mp', pluginName: 'translator' })
    // The clone moves to 1.1.0 with the SAME permissions (no escalation gate).
    writePlugin(join(cloneDir, 'translator'), 'translator.claude-react-web', '1.1.0')
    const result = await manager.install({ type: 'marketplace', marketplaceId: 'test-mp', pluginName: 'translator' })
    expect(result.permissionRequired).toBe(false)
    const rec = store.get('translator.claude-react-web')!
    expect(rec.installedVersion).toBe('1.1.0')
    expect(rec.source.path).toContain(`${join('app-plugins', 'artifacts', 'translator.claude-react-web', '1.1.0')}`)
    const storeRoot = join(stateDir, 'app-plugins', 'artifacts', 'translator.claude-react-web')
    expect(existsSync(join(storeRoot, '1.0.0'))).toBe(true) // kept for rollback
    expect(existsSync(join(storeRoot, '1.1.0'))).toBe(true)
    const hostRegistry = JSON.parse(readFileSync(join(stateDir, 'app-plugins', 'hosts', 'web', 'registry.json'), 'utf8')) as {
      records: Record<string, { installedVersion?: string }>
    }
    expect(hostRegistry.records['translator.claude-react-web']?.installedVersion).toBe('1.1.0')
  })

  it("uninstall drops this host's pointer and leaves the shared artifact", async () => {
    await manager.install({ type: 'marketplace', marketplaceId: 'test-mp', pluginName: 'translator' })
    await manager.uninstall('translator.claude-react-web', {})
    // Shared immutable artifacts are GC'd only after no host references them.
    expect(existsSync(join(stateDir, 'app-plugins', 'artifacts', 'translator.claude-react-web'))).toBe(true)
    expect(existsSync(join(cloneDir, 'translator', 'crw-plugin.json'))).toBe(true)

    await manager.install({ type: 'marketplace', marketplaceId: 'test-mp', pluginName: 'translator' }, { store: false })
    await manager.uninstall('translator.claude-react-web', {})
    expect(existsSync(join(cloneDir, 'translator', 'crw-plugin.json'))).toBe(true)
  })

  it('the built-in marketplace stays dev-linked so releases keep flowing', async () => {
    const now = Date.now()
    mpStore.upsert({
      id: BUILTIN_MARKETPLACE_ID,
      displayName: 'Bundled',
      source: { type: 'local', path: cloneDir },
      cloneDir,
      addedAt: now,
      lastRefreshedAt: now,
      lastSha: '',
      manifest: { name: 'Bundled', plugins: [{ name: 'translator', dir: 'translator' }] },
    })
    await manager.install({ type: 'marketplace', marketplaceId: BUILTIN_MARKETPLACE_ID, pluginName: 'translator' })
    const rec = store.get('translator.claude-react-web')!
    expect(rec.source.mode).toBe('dev-linked')
    expect(rec.source.path).toMatch(/translator$/)
    expect(manager.get('translator.claude-react-web')?.bundled).toBe(true)
  })

  it('rejects install when the marketplace is unknown', async () => {
    await expect(manager.install({ type: 'marketplace', marketplaceId: 'nope', pluginName: 'translator' }))
      .rejects.toThrow(/marketplace not found/)
  })

  it('rejects install when the plugin name is not in the marketplace', async () => {
    await expect(manager.install({ type: 'marketplace', marketplaceId: 'test-mp', pluginName: 'ghost' }))
      .rejects.toThrow(/not found/)
  })

  it('installs a store copy that survives the marketplace clone being deleted', async () => {
    await manager.install({ type: 'marketplace', marketplaceId: 'test-mp', pluginName: 'translator' })
    const rec = store.get('translator.claude-react-web')!
    expect(rec.source.mode).toBe('store')
    if (rec.source.type === 'marketplace') {
      expect(rec.source.path).toContain(`${join('app-plugins', 'artifacts', 'translator.claude-react-web', '1.0.0')}`)
      expect(rec.source.sourceDir).toMatch(/translator$/)
    }
    // Delete the clone: the installed copy must be untouched.
    rmSync(cloneDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    const info = await manager.revalidatePlugin('translator.claude-react-web')
    expect(info?.version).toBe('1.0.0')
    await manager.enable('translator.claude-react-web')
    expect(store.get('translator.claude-react-web')!.enabled).toBe(true)
  })

  it('revalidatePlugin re-reads the manifest from the store copy, not the clone', async () => {
    await manager.install({ type: 'marketplace', marketplaceId: 'test-mp', pluginName: 'translator' })
    const info = await manager.revalidatePlugin('translator.claude-react-web')
    expect(info?.id).toBe('translator.claude-react-web')
    const after = store.get('translator.claude-react-web')!
    expect(after.source.type).toBe('marketplace')
    expect(after.source.mode).toBe('store')

    // A `gitPull` landing a new version in the clone must NOT change the
    // installed copy: a store install is a snapshot. Updates arrive through
    // install()/update later, not by re-reading the marketplace.
    writeFileSync(join(cloneDir, 'translator', 'crw-plugin.json'), JSON.stringify({
      manifestVersion: 2, id: 'translator.claude-react-web', name: 'translator', version: '1.1.0',
      engines: { claudeReactWeb: '^0.6.0', pluginApi: '^2.0.0', node: '>=20' },
      runtime: { service: 'dist/service.mjs' },
      permissions: ['storage'],
      contributes: { commands: [], contextMenus: [], actions: [], configuration: { properties: [] } },
    }))
    const afterPull = await manager.revalidatePlugin('translator.claude-react-web')
    expect(afterPull?.version).toBe('1.0.0')
  })

  it('revalidatePlugin escalates to permission-required when a new version adds permissions (dev-linked)', async () => {
    // A dev link follows the live folder, so revalidate still sees the update.
    await manager.install({ type: 'marketplace', marketplaceId: 'test-mp', pluginName: 'translator' }, { store: false })
    await manager.enable('translator.claude-react-web')
    // Simulate a marketplace `gitPull` that lands v1.1.0 with an ADDED
    // permission the user hasn't consented to.
    const pluginDir = join(cloneDir, 'translator')
    writeFileSync(join(pluginDir, 'crw-plugin.json'), JSON.stringify({
      manifestVersion: 2, id: 'translator.claude-react-web', name: 'translator', version: '1.1.0',
      engines: { claudeReactWeb: '^0.6.0', pluginApi: '^2.0.0', node: '>=20' },
      runtime: { service: 'dist/service.mjs' },
      permissions: ['storage', 'ai.request'], // ai.request is new
      contributes: { commands: [], contextMenus: [], actions: [], configuration: { properties: [] } },
    }))
    const info = await manager.revalidatePlugin('translator.claude-react-web')
    expect(info?.runtimeState).toBe('permission-required')
    expect(info?.permissionRequired).toBe(true)
  })

  it('escalation gates a disabled plugin on enable (not just enabled ones)', async () => {
    // Install but DON'T enable. A marketplace refresh lands a version with an
    // added permission. The plugin goes permission-required; enable() must
    // refuse until the user re-consents.
    await manager.install({ type: 'marketplace', marketplaceId: 'test-mp', pluginName: 'translator' }, { store: false })
    const pluginDir = join(cloneDir, 'translator')
    writeFileSync(join(pluginDir, 'crw-plugin.json'), JSON.stringify({
      manifestVersion: 2, id: 'translator.claude-react-web', name: 'translator', version: '1.1.0',
      engines: { claudeReactWeb: '^0.6.0', pluginApi: '^2.0.0', node: '>=20' },
      runtime: { service: 'dist/service.mjs' },
      permissions: ['storage', 'ai.request'],
      contributes: { commands: [], contextMenus: [], actions: [], configuration: { properties: [] } },
    }))
    const info = await manager.revalidatePlugin('translator.claude-react-web')
    expect(info?.runtimeState).toBe('permission-required')
    // enable() must refuse (re-consent required).
    await expect(manager.enable('translator.claude-react-web')).rejects.toThrow(/re-consent|permission/i)
  })
})

describe('AppPluginManager — marketplace install with subdir', () => {
  let stateDir: string
  let cloneDir: string
  let store: AppPluginStore
  let mpStore: AppPluginMarketplaceStore
  let manager: AppPluginManager

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'mp-inst-sub-'))
    cloneDir = mkdtempSync(join(tmpdir(), 'mp-clone-sub-'))
    // Marketplace content lives under <clone>/plugins/ — the layout of the
    // official host repo (catalog is NOT at the clone root).
    writePlugin(join(cloneDir, 'plugins', 'translator'), 'translator.claude-react-web')
    writeFileSync(join(cloneDir, 'plugins', 'app-plugins-marketplace.json'), JSON.stringify({
      name: 'Nested Market',
      appPlugins: [{ name: 'translator', dir: 'translator', description: 'translate', version: '1.0.0' }],
    }))
    store = new AppPluginStore({ stateDir })
    mpStore = new AppPluginMarketplaceStore({ stateDir })
    manager = new AppPluginManager({ store, stateDir, hostVersion: '0.6.0', hostNodeMajor: 20, sm: smStub, marketplaceStore: mpStore })
    const now = Date.now()
    const record: AppPluginMarketplaceRecord = {
      id: 'sub-mp',
      displayName: 'Nested Market',
      source: { type: 'https', url: 'https://github.com/loopge/claude-react-web' },
      subdir: 'plugins',
      cloneDir,
      addedAt: now,
      lastRefreshedAt: now,
      lastSha: 'abc123',
      manifest: { name: 'Nested Market', plugins: [{ name: 'translator', dir: 'translator' }] },
    }
    mpStore.upsert(record)
  })

  afterEach(async () => {
    await manager.shutdown().catch(() => {})
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    rmSync(cloneDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('installs a plugin from a subdir marketplace (content under clone/subdir)', async () => {
    const result = await manager.install({ type: 'marketplace', marketplaceId: 'sub-mp', pluginName: 'translator' })
    expect(result.id).toBe('translator.claude-react-web')
    const rec = store.get('translator.claude-react-web')!
    expect(rec.source.type).toBe('marketplace')
    if (rec.source.type === 'marketplace') {
      expect(rec.source.marketplaceId).toBe('sub-mp')
      // `path` is now the store copy; the marketplace subdir is kept only as
      // provenance in `sourceDir` (path segments avoid Windows 8.3 name noise).
      expect(rec.source.path).toContain(`${join('app-plugins', 'artifacts', 'translator.claude-react-web', '1.0.0')}`)
      expect(rec.source.sourceDir).toMatch(/plugins[/\\]translator$/)
    }
  })
})
