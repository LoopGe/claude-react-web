import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppPluginStore } from './app-plugin-store.js'
import { AppPluginManager } from './app-plugin-manager.js'
import { MemoryProviderRegistry } from '../memory-providers/registry.js'
import type { AppPluginRecord } from '../../shared/app-plugins/runtime-state.js'
import type { SessionManager } from '../session-manager.js'

// Minimal SessionManager stub — the B1 static tests don't execute commands,
// so the host adapters (which need a real sm) are never exercised.
const smStub = {} as unknown as SessionManager

// Read the record's source straight off disk (the in-memory store of a test
// instance can be stale after another manager flushed the same file).
function readRegistrySource(stateDir: string): { type: string; path: string; mode?: string } {
  const file = join(stateDir, 'app-plugins', 'hosts', 'web', 'registry.json')
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
    records: Record<string, { resolvedSourcePath: string; mode?: string }>
  }
  const record = parsed.records['com.example.legacy']!
  return { type: 'local', path: record.resolvedSourcePath, mode: record.mode }
}

// Build a minimal plugin directory with a valid manifest. `claudeReactWeb`
// must satisfy the host version passed to the manager (0.6.0 here), so the
// range is `^0.6.0` — real fixtures (Stage D) use the same host version.
function buildPluginDir(root: string, id: string, overrides?: Record<string, unknown>): string {
  const dir = join(root, id.replace(/\./g, '_'))
  mkdirSync(join(dir, 'dist'), { recursive: true })
  writeFileSync(join(dir, 'dist', 'service.mjs'), `export function activate(){}\n`)
  const manifest = {
    manifestVersion: 2,
    id,
    name: id,
    version: '1.0.0',
    engines: { claudeReactWeb: '^0.6.0', pluginApi: '^2.0.0', node: '>=20' },
    runtime: { service: 'dist/service.mjs' },
    permissions: ['storage'],
    contributes: {
      commands: [{ id: `${id}.run`, title: 'Run' }],
      contextMenus: [
        { id: `${id}.sel`, location: 'message.selectionContextMenu', commandId: `${id}.run`, title: 'On selection' },
      ],
      actions: [],
      configuration: { properties: [] },
    },
    ...overrides,
  }
  writeFileSync(join(dir, 'crw-plugin.json'), JSON.stringify(manifest))
  return dir
}

describe('AppPluginManager — static state machine (B1)', () => {
  let stateDir: string
  let store: AppPluginStore
  let manager: AppPluginManager

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'apm-test-'))
    store = new AppPluginStore({ stateDir })
    manager = new AppPluginManager({
      store,
      stateDir,
      hostVersion: '0.6.0',
      hostNodeMajor: 20,
      sm: smStub,
    })
  })

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('install registers a disabled plugin with declared permissions', async () => {
    const dir = buildPluginDir(stateDir, 'com.example.alpha')
    const result = await manager.install({ type: 'local', path: dir })
    expect(result.id).toBe('com.example.alpha')
    expect(result.permissionRequired).toBe(false)

    const info = manager.get('com.example.alpha')!
    expect(info.enabled).toBe(false)
    expect(info.runtimeState).toBe('disabled')
    expect(info.declaredPermissions.map((p) => p.permission)).toContain('storage')
    expect(info.grantedPermissions.map((p) => p.permission)).toContain('storage')
    // Contributions resolve even while disabled (UI shows what it'd add).
    expect(info.contributions.commands).toHaveLength(1)
  })

  it('enable flips to inactive and registers contributions', async () => {
    const dir = buildPluginDir(stateDir, 'com.example.beta')
    await manager.install({ type: 'local', path: dir })
    await manager.enable('com.example.beta')

    const info = manager.get('com.example.beta')!
    expect(info.enabled).toBe(true)
    expect(info.runtimeState).toBe('inactive')
    // Contributions are non-empty on the client info (registry-backed).
    expect(info.contributions.commands.map((c) => c.id)).toEqual(['com.example.beta.run'])
    expect(info.contributions.contextMenus.map((m) => m.location)).toContain('message.selectionContextMenu')
  })

  it('disable returns to disabled and the list reflects it', async () => {
    const dir = buildPluginDir(stateDir, 'com.example.gamma')
    await manager.install({ type: 'local', path: dir })
    await manager.enable('com.example.gamma')
    await manager.disable('com.example.gamma')

    const info = manager.get('com.example.gamma')!
    expect(info.enabled).toBe(false)
    expect(info.runtimeState).toBe('disabled')
  })

  it('uninstall removes the plugin from the list', async () => {
    const dir = buildPluginDir(stateDir, 'com.example.delta')
    await manager.install({ type: 'local', path: dir })
    await manager.uninstall('com.example.delta', { deleteData: true })
    expect(manager.get('com.example.delta')).toBeUndefined()
    expect(manager.list()).toHaveLength(0)
  })

  it('appends transcript importer runtime diagnostics to the plugin card', async () => {
    const smWithDiagnostics = {
      getTranscriptImporterRegistry: () => ({
        diagnosticsForPlugin: (id: string) => id === 'com.example.diag'
          ? ["root 'claude.projects' is unavailable"]
          : [],
      }),
    } as unknown as SessionManager
    const diagManager = new AppPluginManager({
      store,
      stateDir,
      hostVersion: '0.6.0',
      hostNodeMajor: 20,
      sm: smWithDiagnostics,
    })
    const dir = buildPluginDir(stateDir, 'com.example.diag')
    await diagManager.install({ type: 'local', path: dir })

    expect(diagManager.get('com.example.diag')!.contributions.diagnostics)
      .toContain("root 'claude.projects' is unavailable")
  })

  it('appends memory-provider shadow diagnostics to the plugin card', async () => {
    const registry = new MemoryProviderRegistry()
    const handler = { resolve: async () => null, section: async () => null, recall: async () => null, turnEnd: () => {} }
    registry.register({
      pluginId: 'com.example.winner',
      providerId: 'com.example.winner.auto-memory',
      priority: 100,
      handler,
      assertAllowed: () => {},
    })
    registry.register({
      pluginId: 'com.example.shadowed',
      providerId: 'com.example.shadowed.auto-memory',
      priority: 1000,
      handler,
      assertAllowed: () => {},
    })
    const shadowManager = new AppPluginManager({
      store,
      stateDir,
      hostVersion: '0.6.0',
      hostNodeMajor: 20,
      sm: smStub,
      memoryProviders: registry,
    })
    const dir = buildPluginDir(stateDir, 'com.example.shadowed')
    await shadowManager.install({ type: 'local', path: dir })

    expect(shadowManager.get('com.example.shadowed')!.contributions.diagnostics.join())
      .toContain("shadowed by 'com.example.winner.auto-memory'")
  })

  it('hides sessionSettings of a shadowed memory-provider plugin', async () => {
    const registry = new MemoryProviderRegistry()
    const handler = { resolve: async () => null, section: async () => null, recall: async () => null, turnEnd: () => {} }
    registry.register({
      pluginId: 'com.example.winner',
      providerId: 'com.example.winner.auto-memory',
      priority: 100,
      handler,
      assertAllowed: () => {},
    })
    const shadowedManager = new AppPluginManager({
      store,
      stateDir,
      hostVersion: '0.6.0',
      hostNodeMajor: 20,
      sm: smStub,
      memoryProviders: registry,
    })
    const dir = buildPluginDir(stateDir, 'com.example.memp', {
      engines: { claudeReactWeb: '^0.6.0', pluginApi: '^2.6.0', node: '>=20' },
      permissions: ['memory.provider'],
      contributes: {
        memoryProvider: { id: 'auto-memory', title: 'Auto-memory' },
        sessionSettings: [{
          id: 'memory',
          title: 'Memory',
          properties: [{ key: 'autoMemoryEnabled', type: 'boolean', title: 'Auto-memory', default: true }],
        }],
      },
    })
    await shadowedManager.install({ type: 'local', path: dir })
    await shadowedManager.enable('com.example.memp')
    const info = shadowedManager.get('com.example.memp')!
    expect(info.contributions.memoryProvider?.id).toBe('com.example.memp.auto-memory')
    expect(info.contributions.sessionSettings).toEqual([])
    expect(shadowedManager.getSessionSettingsContributions('com.example.memp')).toBeNull()
  })

  it('resolves effective session settings from the manifest schema and session overrides', async () => {
    const smWithSettings = {
      get: () => ({ id: 's1', provider: 'native', cwd: '/work' }),
      getPluginSettings: (id: string) => id === 's1' ? { 'com.example.mem': { autoMemoryEnabled: false } } : undefined,
    } as unknown as SessionManager
    const settingsManager = new AppPluginManager({
      store,
      stateDir,
      hostVersion: '0.6.0',
      hostNodeMajor: 20,
      sm: smWithSettings,
    })
    const dir = buildPluginDir(stateDir, 'com.example.mem', {
      contributes: {
        sessionSettings: [{
          id: 'memory',
          title: 'Memory',
          properties: [
            { key: 'autoMemoryEnabled', type: 'boolean', title: 'Auto-memory', default: true },
            { key: 'mode', type: 'enum', title: 'Mode', enum: ['a', 'b'], default: 'a' },
          ],
        }],
      },
    })
    await settingsManager.install({ type: 'local', path: dir })
    await settingsManager.enable('com.example.mem')

    expect(settingsManager.getSessionSettingsContributions('com.example.mem')?.map((s) => s.id))
      .toEqual(['com.example.mem.memory'])
    expect(settingsManager.getSessionSettingsContributions('unknown.plugin')).toBeNull()
    expect(settingsManager.getEffectiveSessionSettings('s1', 'com.example.mem')).toEqual({
      autoMemoryEnabled: false,
      mode: 'a',
    })
    expect(settingsManager.getEffectiveSessionSettings('s1', 'unknown.plugin')).toEqual({})
  })

  it('attaches effective session settings to the SessionCommandContext of a session command', async () => {
    const smWithSettings = {
      get: () => ({ id: 's1', provider: 'native', cwd: '/work' }),
      getPluginSettings: () => ({ 'com.example.ctx': { autoMemoryEnabled: false } }),
      subscribeSessionCleared: () => null,
      schedulePendingRebuilds: () => {},
    } as unknown as SessionManager
    const ctxManager = new AppPluginManager({
      store,
      stateDir,
      hostVersion: '0.6.0',
      hostNodeMajor: 20,
      sm: smWithSettings,
    })
    const dir = buildPluginDir(stateDir, 'com.example.ctx', {
      contributes: {
        commands: [{ id: 'com.example.ctx.echo', title: 'Echo' }],
        sessionSettings: [{
          id: 'memory',
          title: 'Memory',
          properties: [
            { key: 'autoMemoryEnabled', type: 'boolean', title: 'Auto-memory', default: true },
          ],
        }],
      },
    })
    writeFileSync(
      join(dir, 'dist', 'service.mjs'),
      `export function activate(ctx) {
  ctx.commands.register('echo', async (context) => ({
    type: 'notification',
    invocationId: context.invocationId,
    level: 'info',
    content: { kind: 'text', text: JSON.stringify(context.sessionSettings ?? null) },
  }))
}
`,
    )
    await ctxManager.install({ type: 'local', path: dir })
    await ctxManager.enable('com.example.ctx')

    const result = await ctxManager.executeCommand({
      pluginId: 'com.example.ctx',
      commandId: 'com.example.ctx.echo',
      context: {
        invocationId: 'ignored',
        commandId: 'com.example.ctx.echo',
        invokedAt: 1,
        source: 'session',
        sessionId: 's1',
        session: { provider: 'native', cwd: '/work' },
      },
    })
    expect(JSON.stringify(result)).toContain('{\\"autoMemoryEnabled\\":false}')
  })

  it('install with an invalid manifest is rejected', async () => {
    const dir = buildPluginDir(stateDir, 'com.example.bad', { id: 'Not Reverse DNS' })
    await expect(manager.install({ type: 'local', path: dir })).rejects.toThrow(/manifest invalid/)
  })

  it('update with broadened permissions enters permission-required', async () => {
    const dir = buildPluginDir(stateDir, 'com.example.up', {
      permissions: ['storage'],
      version: '1.0.0',
    })
    await manager.install({ type: 'local', path: dir })
    await manager.enable('com.example.up')

    // Rewrite the manifest to a new version that asks for a NEW permission.
    const dir2 = buildPluginDir(stateDir, 'com.example.up', {
      permissions: ['storage', 'ai.request'],
      version: '1.1.0',
    })
    const result = await manager.install({ type: 'local', path: dir2 }, { store: true })
    expect(result.permissionRequired).toBe(true)
    const info = manager.get('com.example.up')!
    expect(info.runtimeState).toBe('permission-required')
    expect(info.host).toBe('web')
    expect(info.desiredVersion).toBe('1.1.0')
    expect(info.pendingUpdate).toBe(false)
    expect(info.pendingConsent?.version).toBe('1.1.0')
    expect(info.pendingConsent?.declaredPermissions.map((p) => p.permission))
      .toEqual(expect.arrayContaining(['storage', 'ai.request']))
    // The consent path is granting the broadened permission set (not enable —
    // the plugin is still `enabled`; permission-required gates execution).
    const { declared } = manager.getPermissions('com.example.up')
    await manager.setPermissions('com.example.up', declared)
    const cleared = manager.get('com.example.up')!
    expect(cleared.runtimeState).toBe('inactive')
    expect(cleared.permissionRequired).toBe(false)
    expect(cleared.pendingConsent).toBeUndefined()
  })

  it('client info carries host, desired version and no pending state on a fresh install', async () => {
    const dir = buildPluginDir(stateDir, 'com.example.meta')
    await manager.install({ type: 'local', path: dir }, { store: true })
    const info = manager.get('com.example.meta')!
    expect(info.host).toBe('web')
    expect(info.desiredVersion).toBe('1.0.0')
    expect(info.pendingUpdate).toBe(false)
    expect(info.pendingConsent).toBeUndefined()
  })

  it('granting permissions on a disabled escalated plugin clears the gate for later enable', async () => {
    const id = 'com.example.escalated-off'
    const first = buildPluginDir(stateDir, id, { version: '1.0.0' })
    await manager.install({ type: 'local', path: first })
    const second = buildPluginDir(stateDir, id, { version: '1.1.0', permissions: ['storage', 'ai.request'] })
    const result = await manager.install({ type: 'local', path: second })
    expect(result.permissionRequired).toBe(true)
    expect(manager.get(id)?.runtimeState).toBe('permission-required')

    const { declared } = manager.getPermissions(id)
    await manager.setPermissions(id, declared)
    expect(manager.get(id)?.runtimeState).toBe('disabled')
    // The gate is cleared, so enable no longer refuses with "re-consent".
    await manager.enable(id)
    expect(manager.get(id)?.enabled).toBe(true)
    expect(manager.get(id)?.runtimeState).toBe('inactive')
  })

  it('rolls the host pointer back when an update flush fails, then retries from desired', async () => {
    class FlakyStore extends AppPluginStore {
      failNextFlush = false
      protected override async writeHostRegistry(): Promise<void> {
        if (this.failNextFlush) {
          this.failNextFlush = false
          throw new Error('flush boom')
        }
        return super.writeHostRegistry()
      }
    }
    const flakyStore = new FlakyStore({ stateDir })
    const flaky = new AppPluginManager({
      store: flakyStore,
      stateDir,
      hostVersion: '0.6.0',
      hostNodeMajor: 20,
      sm: smStub,
    })
    await flaky.initialize()
    const id = 'com.example.rollback'
    const v1 = buildPluginDir(stateDir, id, { version: '1.0.0' })
    await flaky.install({ type: 'local', path: v1 })
    await flaky.enable(id)
    expect(flaky.getRecord(id)?.installedVersion).toBe('1.0.0')

    const v2 = buildPluginDir(stateDir, id, { version: '1.1.0' })
    flakyStore.failNextFlush = true
    await expect(flaky.install({ type: 'local', path: v2 })).rejects.toThrow('flush boom')
    // The host pointer was restored; the shared desired update remains and
    // the next reconcile retries it.
    expect(flaky.getRecord(id)?.installedVersion).toBe('1.0.0')
    await flaky.syncDesired()
    expect(flaky.getRecord(id)?.installedVersion).toBe('1.1.0')
    await flaky.shutdown().catch(() => undefined)
  })

  it('deleteData removes shared config/storage, secrets and this host cache', async () => {
    const id = 'com.example.cleanup'
    const dir = buildPluginDir(stateDir, id)
    await manager.install({ type: 'local', path: dir })
    const shared = join(stateDir, 'app-plugins', 'data', id)
    const cache = join(stateDir, 'app-plugins', 'hosts', 'web', 'data', id)
    const secrets = join(stateDir, 'app-plugins', 'secrets', `${id}.json`)
    mkdirSync(join(shared, 'storage'), { recursive: true })
    writeFileSync(join(shared, 'config.json'), '{}')
    writeFileSync(join(shared, 'storage', 'global.json'), '{}')
    mkdirSync(join(cache, 'storage'), { recursive: true })
    writeFileSync(join(cache, 'storage', 'cache.json'), '{}')
    mkdirSync(join(stateDir, 'app-plugins', 'secrets'), { recursive: true })
    writeFileSync(secrets, '{}')

    await manager.uninstall(id, { deleteData: true })
    expect(existsSync(shared)).toBe(false)
    expect(existsSync(cache)).toBe(false)
    expect(existsSync(secrets)).toBe(false)
  })

  it('persists across a re-initialize (restart) and clamps active→inactive', async () => {
    const dir = buildPluginDir(stateDir, 'com.example.persist')
    await manager.install({ type: 'local', path: dir })
    await manager.enable('com.example.persist')
    // Simulate a stale persisted 'active' state (as if B2 ran before restart).
    const record = store.get('com.example.persist')!
    store.upsert({ ...record, runtimeState: 'active' })
    await store.flush()

    const manager2 = new AppPluginManager({
      store: new AppPluginStore({ stateDir }),
      stateDir,
      hostVersion: '0.6.0',
      hostNodeMajor: 20,
      sm: smStub,
    })
    await manager2.initialize()
    const info = manager2.get('com.example.persist')!
    expect(info.enabled).toBe(true)
    // No subprocess survives restart → clamped to inactive.
    expect(info.runtimeState).toBe('inactive')
  })

  it('WS snapshot broadcast emits snapshot then state-changed', async () => {
    const sub = manager.subscribeAppPlugins()
    const events: string[] = []
    const iter = sub.iterable[Symbol.asyncIterator]()
    // Drain the initial snapshot synchronously-ish.
    const first = await iter.next()
    expect(first.value).toMatchObject({ kind: 'snapshot' })
    void (async () => {
      for await (const ev of sub.iterable) events.push(ev.kind)
    })()

    const dir = buildPluginDir(stateDir, 'com.example.ws')
    await manager.install({ type: 'local', path: dir })
    await manager.enable('com.example.ws')

    // Give the async drain a tick.
    await new Promise((r) => setTimeout(r, 20))
    expect(events).toContain('state-changed')
    sub.unsubscribe()
  })

  it('disabled manager reports empty list and refuses install', async () => {
    const m = new AppPluginManager({
      store,
      stateDir,
      hostVersion: '0.6.0',
      hostNodeMajor: 20,
      sm: smStub,
      disabled: true,
    })
    await m.initialize()
    expect(m.list()).toEqual([])
    const dir = buildPluginDir(stateDir, 'com.example.disabled')
    await expect(m.install({ type: 'local', path: dir })).rejects.toThrow(/disabled/)
  })

  it('same-version reinstall preserves enabled state + granted permissions', async () => {
    const dir = buildPluginDir(stateDir, 'com.example.samever')
    await manager.install({ type: 'local', path: dir })
    await manager.enable('com.example.samever')
    // User re-runs install on the same dir (no version bump).
    const before = manager.get('com.example.samever')!
    expect(before.enabled).toBe(true)

    const result = await manager.install({ type: 'local', path: dir })
    expect(result.permissionRequired).toBe(false)
    const after = manager.get('com.example.samever')!
    // State + consent survive — not reset to disabled/fresh-grants.
    expect(after.enabled).toBe(true)
    expect(after.runtimeState).toBe('inactive')
    expect(after.grantedPermissions.map((p) => p.permission)).toContain('storage')
  })

  it('setPermissions on a disabled plugin does not flip it to inactive', async () => {
    const dir = buildPluginDir(stateDir, 'com.example.setperm')
    await manager.install({ type: 'local', path: dir })
    // Plugin is disabled (fresh install). Granting permissions must NOT
    // produce the inconsistent `enabled:false + runtimeState:'inactive'`.
    await manager.setPermissions('com.example.setperm', ['storage', 'ai.request'])
    const info = manager.get('com.example.setperm')!
    expect(info.enabled).toBe(false)
    expect(info.runtimeState).toBe('disabled')
    expect(info.grantedPermissions.map((p) => p.permission)).toContain('ai.request')
  })

  it('a legacy record (source without mode) boots in place and repairs into the store', async () => {
    const dir = buildPluginDir(stateDir, 'com.example.legacy')
    await manager.install({ type: 'local', path: dir })
    await manager.enable('com.example.legacy')
    // Rewrite the record the way the pre-store registry looked: source points
    // straight at the author's dir and carries no `mode` at all.
    const legacy = store.get('com.example.legacy')!
    const legacySource = { type: 'local' as const, path: dir, addedAt: legacy.source.addedAt }
    // Cast: the on-disk shape predates `mode`; that is exactly what we test.
    store.upsert({ ...legacy, source: legacySource as unknown as AppPluginRecord['source'] })
    await store.flush()

    const booted = new AppPluginManager({
      store: new AppPluginStore({ stateDir }),
      stateDir,
      hostVersion: '0.6.0',
      hostNodeMajor: 20,
      sm: smStub,
    })
    await booted.initialize()
    const before = booted.get('com.example.legacy')!
    expect(before.enabled).toBe(true)
    // The coercion lives in memory (coerceSource); boot does not rewrite an
    // unchanged record, so assert the loaded source rather than the file.
    expect(booted.getRecord('com.example.legacy')!.source.mode).toBe('legacy')

    // Repair = re-install the same version, but ask for a copy this time.
    const result = await booted.install({ type: 'local', path: dir }, { store: true })
    expect(result.permissionRequired).toBe(false)
    const repaired = booted.get('com.example.legacy')!
    expect(repaired.enabled).toBe(true) // consent + enabled state survive
    const stored = readRegistrySource(stateDir)
    expect(stored.mode).toBe('store')
    expect(stored.path).not.toBe(dir)
    await booted.shutdown().catch(() => {})
  })
})
