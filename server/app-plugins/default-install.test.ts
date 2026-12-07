import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { AppPluginStore } from './app-plugin-store.js'
import { AppPluginMarketplaceStore } from './marketplace-store.js'
import { seedBuiltinMarketplace } from './builtin-marketplace.js'
import { AppPluginManager } from './app-plugin-manager.js'
import type { SessionManager } from '../session-manager.js'
import { TranscriptImporterRegistry } from '../transcript-importers/registry.js'
import { memorySourceRegistry } from '../memory-sources/registry.js'

const CLAUDE_ID = 'claude-adoption.claude-react-web'
const MEMORY_ID = 'claude-memory.claude-react-web'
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
  it('installs and activates the Claude adoption importer on first boot', async () => {
    const m = await manager()
    await vi.waitFor(() => {
      expect(m.list().map((p) => p.id)).toContain(CLAUDE_ID)
      expect(registry.list().map((i) => i.id)).toContain('claude-adoption.claude-react-web.claude-cli')
    })
    await expect(access(join(stateDir, 'app-plugins', 'default-installed.json'))).resolves.toBeUndefined()
  })

  it('lets the activated plugin import a real Claude transcript', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises')
    const projects = join(stateDir, 'claude-projects', 'project-alpha')
    await mkdir(projects, { recursive: true })
    await writeFile(join(projects, 'session-a.jsonl'), `${JSON.stringify({
      type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00.000Z',
      cwd: '/repo', message: { role: 'user', content: 'hello' },
    })}\n`, 'utf8')
    await manager()
    const scan = await registry.scan({ cwd: '/repo' })
    expect(scan.sessions).toHaveLength(1)
    const imported = await registry.import({ importerId: scan.sessions[0].importerId, ref: scan.sessions[0].ref })
    expect(imported.ok).toBe(true)
  })

  it('installs claude-memory and registers its CLAUDE.md source', async () => {
    const m = await manager()
    await vi.waitFor(() => {
      expect(m.list().map((p) => p.id)).toContain(MEMORY_ID)
      expect(memorySourceRegistry.list().map((s) => s.id)).toContain(`${MEMORY_ID}.claude-md`)
    })
    const marker = JSON.parse(await readFile(join(stateDir, 'app-plugins', 'default-installed.json'), 'utf8')) as { ids: string[] }
    expect(marker.ids).toEqual(expect.arrayContaining([CLAUDE_ID, MEMORY_ID]))
  })

  it('gives a plugin added after a legacy marker its first install pass only', async () => {
    await mkdir(join(stateDir, 'app-plugins'), { recursive: true })
    await writeFile(join(stateDir, 'app-plugins', 'default-installed.json'), `${JSON.stringify({ at: 1 })}\n`, 'utf8')
    const m = await manager()
    await vi.waitFor(() => expect(m.list().map((p) => p.id)).toContain(MEMORY_ID))
    // The legacy marker already covered the adoption plugin: it stays absent.
    expect(m.list().map((p) => p.id)).not.toContain(CLAUDE_ID)
  })

  it('does not reinstall claude-memory after the user uninstalls it', async () => {
    const first = await manager()
    await vi.waitFor(() => expect(first.list().map((p) => p.id)).toContain(MEMORY_ID))
    await first.uninstall(MEMORY_ID)
    const second = await manager()
    expect(second.list().map((p) => p.id)).not.toContain(MEMORY_ID)
  })

  it('does not reinstall after the user uninstalls it', async () => {
    const first = await manager()
    await first.uninstall(CLAUDE_ID)
    expect(first.list().map((p) => p.id)).not.toContain(CLAUDE_ID)
    const second = await manager()
    expect(second.list().map((p) => p.id)).not.toContain(CLAUDE_ID)
    expect(registry.list()).toHaveLength(0)
  })
})
