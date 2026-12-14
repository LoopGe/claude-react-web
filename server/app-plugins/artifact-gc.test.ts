import { describe, expect, it, afterEach } from 'vitest'
import { mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { collectAppPluginArtifacts, DEFAULT_STALE_HOST_MS } from './artifact-gc.js'
import { AppPluginDesiredStore } from './desired-store.js'
import { marketCacheKey, marketCacheRoot } from './marketplace-cache.js'
import { tempDir } from '../__test-utils__/index.js'

const ID = 'com.example.gc'

async function artifact(stateDir: string, version: string, mtime: number): Promise<string> {
  const dir = join(stateDir, 'app-plugins', 'artifacts', ID, version)
  await mkdir(join(dir, 'dist'), { recursive: true })
  await writeFile(join(dir, 'crw-plugin.json'), JSON.stringify({ id: ID, version }))
  await writeFile(join(dir, 'dist', 'service.mjs'), 'export default {}\n')
  await utimes(dir, new Date(mtime), new Date(mtime))
  return dir
}

async function hostRegistry(
  stateDir: string,
  host: 'web' | 'desktop',
  version: string | undefined,
  mtime: number,
  lastSeenAt?: number,
): Promise<void> {
  const dir = join(stateDir, 'app-plugins', 'hosts', host)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'registry.json')
  await writeFile(file, JSON.stringify({
    version: 1,
    host,
    records: version === undefined
      ? {}
      : {
          [ID]: {
            id: ID,
            installedVersion: version,
            resolvedSourcePath: join(stateDir, 'app-plugins', 'artifacts', ID, version),
            mode: 'store',
            manifestHash: '',
            manifest: null,
            installedAt: mtime,
            updatedAt: mtime,
          },
        },
    lastUpdatedAt: mtime,
    ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
  }))
  await utimes(file, new Date(mtime), new Date(mtime))
}

async function pinDesired(stateDir: string, version: string): Promise<void> {
  const store = new AppPluginDesiredStore({ stateDir })
  await store.load()
  await store.applyBatch({
    patches: [{
      id: ID,
      create: true,
      source: { type: 'local', path: '/tmp/source', mode: 'store' },
      version: { kind: 'pinned', version },
      enabled: true,
      grantedPermissions: [],
    }],
  })
}

describe('collectAppPluginArtifacts', () => {
  let dir: string
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('keeps desired/host/young artifacts and removes expired unreferenced ones', async () => {
    dir = tempDir('ap-gc')
    const now = Date.now()
    const old = now - 5 * 60_000
    await pinDesired(dir, '1.0.0')
    await artifact(dir, '1.0.0', old) // desired pin
    await artifact(dir, '0.9.0', old) // desktop pointer
    await artifact(dir, '0.8.0', old) // unreferenced + expired
    await artifact(dir, '0.7.0', now) // unreferenced but young
    await hostRegistry(dir, 'desktop', '0.9.0', now)

    const result = await collectAppPluginArtifacts({
      stateDir: dir,
      graceMs: 60_000,
      staleHostMs: 60 * 60_000,
      now,
    })
    expect(result.busy).toBe(false)
    expect(result.removed).toEqual([`${ID}@0.8.0`])
    expect(result.kept).toBe(3)
    await expect(stat(join(dir, 'app-plugins', 'artifacts', ID, '1.0.0'))).resolves.toBeDefined()
    await expect(stat(join(dir, 'app-plugins', 'artifacts', ID, '0.9.0'))).resolves.toBeDefined()
    await expect(stat(join(dir, 'app-plugins', 'artifacts', ID, '0.8.0'))).rejects.toThrow()
    await expect(stat(join(dir, 'app-plugins', 'artifacts', ID, '0.7.0'))).resolves.toBeDefined()
  })

  it('ignores a stale host registry but still keeps desired references', async () => {
    dir = tempDir('ap-gc-stale')
    const now = Date.now()
    const old = now - 5 * 60_000
    await pinDesired(dir, '1.0.0')
    await artifact(dir, '1.0.0', old)
    await artifact(dir, '0.9.0', old)
    await hostRegistry(dir, 'desktop', '0.9.0', now - DEFAULT_STALE_HOST_MS - 1_000)

    const result = await collectAppPluginArtifacts({
      stateDir: dir,
      graceMs: 60_000,
      staleHostMs: DEFAULT_STALE_HOST_MS,
      now,
    })
    expect(result.removed).toEqual([`${ID}@0.9.0`])
    await expect(stat(join(dir, 'app-plugins', 'artifacts', ID, '1.0.0'))).resolves.toBeDefined()
    await expect(stat(join(dir, 'app-plugins', 'artifacts', ID, '0.9.0'))).rejects.toThrow()
  })

  it('a fresh lastSeenAt heartbeat protects a host whose registry mtime is old', async () => {
    dir = tempDir('ap-gc-heartbeat')
    const now = Date.now()
    const old = now - 5 * 60_000
    await pinDesired(dir, '1.0.0')
    await artifact(dir, '1.0.0', old)
    await artifact(dir, '0.9.0', old)
    // Heartbeat says the host is live even though its registry file is old.
    await hostRegistry(dir, 'desktop', '0.9.0', now - DEFAULT_STALE_HOST_MS - 1_000, now)

    const result = await collectAppPluginArtifacts({
      stateDir: dir,
      graceMs: 60_000,
      staleHostMs: DEFAULT_STALE_HOST_MS,
      now,
    })
    expect(result.removed).toEqual([])
    expect(result.kept).toBe(2)
    await expect(stat(join(dir, 'app-plugins', 'artifacts', ID, '0.9.0'))).resolves.toBeDefined()
  })

  it('keeps caches referenced by desired marketplaces and removes expired unreferenced ones', async () => {
    dir = tempDir('ap-gc-cache')
    const now = Date.now()
    const source = { type: 'https' as const, url: 'https://example.com/acme/market.git' }
    const desired = new AppPluginDesiredStore({ stateDir: dir })
    await desired.load()
    await desired.putMarketplace({
      id: 'acme',
      displayName: 'Acme',
      source,
      addedAt: 1,
      updatedAt: 1,
    })
    const root = marketCacheRoot(dir)
    await mkdir(root, { recursive: true })
    const kept = join(root, `${marketCacheKey(source)}.git`)
    const gone = join(root, 'orphan.git')
    await mkdir(kept, { recursive: true })
    await mkdir(gone, { recursive: true })
    const old = new Date(now - 5 * 60_000)
    await utimes(kept, old, old)
    await utimes(gone, old, old)

    const result = await collectAppPluginArtifacts({
      stateDir: dir,
      graceMs: 60_000,
      staleHostMs: 60 * 60_000,
      now,
    })
    expect(result.removedCaches).toEqual(['orphan.git'])
    await expect(stat(kept)).resolves.toBeDefined()
    await expect(stat(gone)).rejects.toThrow()
  })

  it('removes the empty id directory after its last version', async () => {
    dir = tempDir('ap-gc-empty')
    const now = Date.now()
    await artifact(dir, '0.1.0', now - 5 * 60_000)
    const result = await collectAppPluginArtifacts({
      stateDir: dir,
      graceMs: 60_000,
      staleHostMs: 60 * 60_000,
      now,
    })
    expect(result.removed).toEqual([`${ID}@0.1.0`])
    await expect(stat(join(dir, 'app-plugins', 'artifacts', ID))).rejects.toThrow()
  })

  it('does not delete anything when a host registry is corrupt', async () => {
    dir = tempDir('ap-gc-corrupt-host')
    const now = Date.now()
    await artifact(dir, '0.1.0', now - 5 * 60_000)
    const hostDir = join(dir, 'app-plugins', 'hosts', 'desktop')
    await mkdir(hostDir, { recursive: true })
    await writeFile(join(hostDir, 'registry.json'), '{ broken', 'utf8')
    const result = await collectAppPluginArtifacts({
      stateDir: dir,
      graceMs: 60_000,
      staleHostMs: 60 * 60_000,
      now,
    })
    expect(result.removed).toEqual([])
    await expect(stat(join(dir, 'app-plugins', 'artifacts', ID, '0.1.0'))).resolves.toBeDefined()
  })

  it('does not delete anything when desired.json is corrupt', async () => {
    dir = tempDir('ap-gc-corrupt')
    const now = Date.now()
    await artifact(dir, '0.1.0', now - 5 * 60_000)
    await mkdir(join(dir, 'app-plugins'), { recursive: true })
    await writeFile(join(dir, 'app-plugins', 'desired.json'), '{ nope', 'utf8')
    const result = await collectAppPluginArtifacts({
      stateDir: dir,
      graceMs: 60_000,
      staleHostMs: 60 * 60_000,
      now,
    })
    expect(result.removed).toEqual([])
    await expect(stat(join(dir, 'app-plugins', 'artifacts', ID, '0.1.0'))).resolves.toBeDefined()
    expect(await readFile(join(dir, 'app-plugins', 'desired.json'), 'utf8')).toBe('{ nope')
  })
})