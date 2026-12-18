import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, access, mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { AppPluginStore } from './app-plugin-store.js'
import { AppPluginMarketplaceStore } from './marketplace-store.js'
import { seedBuiltinMarketplace } from './builtin-marketplace.js'
import { AppPluginManager } from './app-plugin-manager.js'
import type { SessionManager } from '../session-manager.js'
import { TranscriptImporterRegistry } from '../transcript-importers/registry.js'
import { memorySourceRegistry } from '../memory-sources/registry.js'
import { memoryStoreRegistry } from '../memory-stores/registry.js'
import { memoryProviderRegistry } from '../memory-providers/registry.js'
import { toolServerRegistry } from '../tool-servers/registry.js'
import { projectSlug } from '../../shared/project-slug.js'

const PLUGIN_ID = 'claude-plugins.claude-react-web'
const IMPORTER_ID = `${PLUGIN_ID}.claude-cli`
const MEMORY_SOURCE_ID = `${PLUGIN_ID}.claude-md`
const MEMORY_STORE_ID = `${PLUGIN_ID}.claude`
const OLD_IDS = ['claude-adoption.claude-react-web', 'claude-memory.claude-react-web'] as const
const CONFIG_KEYS = {
  marketplace: `${PLUGIN_ID}.marketplace`,
  adoption: `${PLUGIN_ID}.adoption`,
  memory: `${PLUGIN_ID}.memory`,
} as const
const pluginsDir = resolve(process.cwd(), 'plugins')

let stateDir: string
let registry: TranscriptImporterRegistry
const managers: AppPluginManager[] = []

function smStub(): SessionManager {
  return {
    getTranscriptImporterRegistry: () => registry,
    getTranscriptRootPaths: () => ({ 'claude.projects': join(stateDir, 'claude-projects') }),
  } as unknown as SessionManager
}

async function manager(): Promise<AppPluginManager> {
  const mp = new AppPluginMarketplaceStore({ stateDir })
  await mp.load()
  await seedBuiltinMarketplace(mp, pluginsDir)
  const m = new AppPluginManager({
    store: new AppPluginStore({ stateDir }),
    stateDir,
    hostVersion: '0.8.0',
    hostNodeMajor: 22,
    sm: smStub(),
    marketplaceStore: mp,
  })
  await m.initialize()
  managers.push(m)
  return m
}

async function writeConfig(values: Record<string, unknown>): Promise<void> {
  const dir = join(stateDir, 'app-plugins', 'data', PLUGIN_ID)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'config.json')
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(values)}\n`, 'utf8')
  await rename(tmp, file)
}

function hasImporter(): boolean {
  return registry.list().some((i) => i.id === IMPORTER_ID)
}
function hasMemorySource(): boolean {
  return memorySourceRegistry.list().some((s) => s.id === MEMORY_SOURCE_ID)
}
function hasMemoryStore(): boolean {
  return memoryStoreRegistry.resolve('/repo').some((s) => s.id === MEMORY_STORE_ID)
}
function hasMarketplaceTools(): boolean {
  return toolServerRegistry.list().some((s) => s.serverId === 'marketplace-tools')
}

/** A minimal local plugin dir for seeding a retired bundled id into the store. */
async function legacyPluginDir(id: string): Promise<string> {
  const dir = join(stateDir, 'legacy-plugins', id)
  await mkdir(join(dir, 'dist'), { recursive: true })
  await writeFile(join(dir, 'dist', 'service.mjs'), 'export function activate() {}\n', 'utf8')
  await writeFile(join(dir, 'crw-plugin.json'), JSON.stringify({
    manifestVersion: 2,
    id,
    name: id,
    version: '1.0.0',
    engines: { claudeReactWeb: '^0.8.0', pluginApi: '^2.3.0', node: '>=20' },
    runtime: { service: 'dist/service.mjs' },
    permissions: [],
    contributes: {},
  }), 'utf8')
  return dir
}

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'default-install-'))
  registry = new TranscriptImporterRegistry()
  managers.length = 0
})
afterEach(async () => {
  for (const m of managers.reverse()) await m.shutdown().catch(() => {})
  await rm(stateDir, { recursive: true, force: true })
})

describe('default bundled plugin install', () => {
  it('installs the combined Claude plugin and activates all three capabilities', async () => {
    const m = await manager()
    await vi.waitFor(() => {
      expect(m.list().map((p) => p.id)).toContain(PLUGIN_ID)
      expect(hasImporter()).toBe(true)
      expect(hasMemorySource()).toBe(true)
      expect(hasMemoryStore()).toBe(true)
      expect(hasMarketplaceTools()).toBe(true)
    })
    const marker = JSON.parse(await readFile(join(stateDir, 'app-plugins', 'default-installed.json'), 'utf8')) as { ids: string[] }
    expect(marker.ids).toEqual([PLUGIN_ID, 'memory.claude-react-web'])
  })

  it('installs the bundled memory plugin enabled and registers its provider', async () => {
    const m = await manager()
    await vi.waitFor(() => {
      expect(m.get('memory.claude-react-web')?.enabled).toBe(true)
      expect(memoryProviderRegistry.active()?.pluginId).toBe('memory.claude-react-web')
    })
    expect(memoryProviderRegistry.diagnosticsForPlugin('memory.claude-react-web')).toEqual([])
  })

  it('imports a real Claude transcript through the combined plugin', async () => {
    const projects = join(stateDir, 'claude-projects', 'project-alpha')
    await mkdir(projects, { recursive: true })
    await writeFile(join(projects, 'session-a.jsonl'), `${JSON.stringify({
      type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z',
      cwd: '/repo', message: { role: 'user', content: 'hello' },
    })}\n`, 'utf8')
    await manager()
    const scan = await registry.scan({ cwd: '/repo' })
    expect(scan.sessions).toHaveLength(1)
    expect(scan.sessions[0].importerId).toBe(IMPORTER_ID)
    const imported = await registry.import({ importerId: scan.sessions[0].importerId, ref: scan.sessions[0].ref })
    expect(imported.ok).toBe(true)
  })

  it('exposes the read-only Claude project memory store', async () => {
    await manager()
    const store = memoryStoreRegistry.resolve('/repo').find((s) => s.id === MEMORY_STORE_ID)
    expect(store).toBeDefined()
    expect(store?.title).toEqual({ en: 'Claude Code · read-only', zh: 'Claude Code · 只读' })
    expect(store?.dir.endsWith(join('projects', projectSlug('/repo'), 'memory'))).toBe(true)
  })

  it('gives a plugin added after a legacy marker its first install pass only', async () => {
    await mkdir(join(stateDir, 'app-plugins'), { recursive: true })
    await writeFile(join(stateDir, 'app-plugins', 'default-installed.json'), `${JSON.stringify({ at: 1 })}\n`, 'utf8')
    const m = await manager()
    await vi.waitFor(() => expect(m.list().map((p) => p.id)).toContain(PLUGIN_ID))
    // The legacy marker covered the retired adoption plugin; the combined
    // plugin was added later, so it still gets its first install pass.
    expect(m.list().map((p) => p.id)).not.toContain(OLD_IDS[0])
    expect(m.list().map((p) => p.id)).not.toContain(OLD_IDS[1])
  })

  it('does not reinstall the default plugin after the user uninstalls it', async () => {
    const first = await manager()
    await vi.waitFor(() => expect(first.list().map((p) => p.id)).toContain(PLUGIN_ID))
    await first.uninstall(PLUGIN_ID)
    expect(first.list().map((p) => p.id)).not.toContain(PLUGIN_ID)
    const second = await manager()
    expect(second.list().map((p) => p.id)).not.toContain(PLUGIN_ID)
    expect(registry.list()).toHaveLength(0)
    expect(hasMemorySource()).toBe(false)
    expect(hasMarketplaceTools()).toBe(false)
  })

  it('drops installed records for retired bundled plugins on boot', async () => {
    const dirs = await Promise.all(OLD_IDS.map((id) => legacyPluginDir(id)))
    const first = await manager()
    for (let i = 0; i < OLD_IDS.length; i++) await first.install({ type: 'local', path: dirs[i] })
    await first.shutdown()
    const second = await manager()
    await vi.waitFor(() => expect(second.list().map((p) => p.id)).toContain(PLUGIN_ID))
    const ids = second.list().map((p) => p.id)
    for (const oldId of OLD_IDS) expect(ids).not.toContain(oldId)
    const desired = JSON.parse(await readFile(join(stateDir, 'app-plugins', 'desired.json'), 'utf8')) as {
      plugins: Record<string, unknown>
    }
    for (const oldId of OLD_IDS) expect(desired.plugins).not.toHaveProperty(oldId)
    await expect(access(join(stateDir, 'app-plugins', 'default-installed.json'))).resolves.toBeUndefined()
  })

  it('honors per-capability switches and applies config edits live', async () => {
    await writeConfig({
      [CONFIG_KEYS.marketplace]: false,
      [CONFIG_KEYS.adoption]: false,
      [CONFIG_KEYS.memory]: false,
    })
    const m = await manager()
    await vi.waitFor(() => expect(m.get(PLUGIN_ID)?.runtimeState).toBe('active'))
    expect(hasImporter()).toBe(false)
    expect(hasMemorySource()).toBe(false)
    expect(hasMemoryStore()).toBe(false)
    expect(hasMarketplaceTools()).toBe(false)

    await m.putConfiguration(PLUGIN_ID, {
      [CONFIG_KEYS.marketplace]: true,
      [CONFIG_KEYS.adoption]: true,
      [CONFIG_KEYS.memory]: true,
    })
    await vi.waitFor(() => {
      expect(hasImporter()).toBe(true)
      expect(hasMemorySource()).toBe(true)
      expect(hasMemoryStore()).toBe(true)
      expect(hasMarketplaceTools()).toBe(true)
    })

    // A config edit from the other host (same shared file, no local runtime
    // reload) is picked up by the plugin's 2 s config sync.
    await writeConfig({
      [CONFIG_KEYS.marketplace]: true,
      [CONFIG_KEYS.adoption]: false,
      [CONFIG_KEYS.memory]: true,
    })
    await vi.waitFor(() => expect(hasImporter()).toBe(false), { timeout: 5000, interval: 100 })
    expect(hasMemorySource()).toBe(true)
    expect(hasMarketplaceTools()).toBe(true)

    await writeConfig({
      [CONFIG_KEYS.marketplace]: true,
      [CONFIG_KEYS.adoption]: true,
      [CONFIG_KEYS.memory]: true,
    })
    await vi.waitFor(() => expect(hasImporter()).toBe(true), { timeout: 5000, interval: 100 })
  })
})
