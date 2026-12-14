import { describe, expect, it, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppPluginMarketplaceStore } from './marketplace-store.js'
import { AppPluginDesiredStore } from './desired-store.js'
import { BUILTIN_MARKETPLACE_ID } from './builtin-marketplace.js'
import type { AppPluginMarketplaceRecord } from '../../shared/app-plugins/marketplace.js'

function writeMarket(dir: string): void {
  mkdirSync(join(dir, 'plugin'), { recursive: true })
  writeFileSync(join(dir, 'app-plugins-marketplace.json'), JSON.stringify({
    name: 'Local Market',
    appPlugins: [{ name: 'plugin', dir: 'plugin', version: '1.0.0' }],
  }))
}

function record(over: Partial<AppPluginMarketplaceRecord>): AppPluginMarketplaceRecord {
  return {
    id: 'local',
    displayName: 'Local Market',
    source: { type: 'local', path: '/tmp/local' },
    cloneDir: '/tmp/local',
    addedAt: 1,
    lastRefreshedAt: 1,
    lastSha: '',
    manifest: { plugins: [] },
    ...over,
  }
}

describe('AppPluginMarketplaceStore desired synchronization', () => {
  let stateDir: string
  let marketDir: string

  afterEach(() => {
    if (stateDir) rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    if (marketDir) rmSync(marketDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  it('materializes a desired local marketplace on both hosts and removes it from both', async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'mp-desired-'))
    marketDir = mkdtempSync(join(tmpdir(), 'mp-desired-src-'))
    writeMarket(marketDir)

    const desired = new AppPluginDesiredStore({ stateDir })
    await desired.load()
    await desired.putMarketplace({
      id: 'local-market',
      displayName: 'Local Market',
      source: { type: 'local', path: marketDir },
      addedAt: 1,
      updatedAt: 1,
    })

    const web = new AppPluginMarketplaceStore({ stateDir, host: 'web' })
    const desktop = new AppPluginMarketplaceStore({ stateDir, host: 'desktop' })
    await web.load()
    await desktop.load()
    await web.syncDesired()
    await desktop.syncDesired()

    expect(web.get('local-market')?.cloneDir).toBe(marketDir)
    expect(desktop.get('local-market')?.cloneDir).toBe(marketDir)
    expect(web.get('local-market')?.manifest.plugins).toHaveLength(1)
    expect(desktop.get('local-market')?.manifest.plugins).toHaveLength(1)
    // Per-host catalog files.
    expect(readFileSync(join(stateDir, 'app-plugins', 'hosts', 'web', 'marketplaces.json'), 'utf8'))
      .toContain('local-market')
    expect(readFileSync(join(stateDir, 'app-plugins', 'hosts', 'desktop', 'marketplaces.json'), 'utf8'))
      .toContain('local-market')

    await desired.removeMarketplace('local-market')
    await web.syncDesired()
    await desktop.syncDesired()
    expect(web.get('local-market')).toBeUndefined()
    expect(desktop.get('local-market')).toBeUndefined()
    // A local source dir is never deleted.
    expect(readFileSync(join(marketDir, 'app-plugins-marketplace.json'), 'utf8')).toContain('Local Market')
  })

  it('keeps the built-in marketplace across a desired sync', async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'mp-desired-builtin-'))
    marketDir = mkdtempSync(join(tmpdir(), 'mp-desired-builtin-src-'))
    writeMarket(marketDir)

    const store = new AppPluginMarketplaceStore({ stateDir, host: 'web' })
    await store.load()
    store.upsert(record({
      id: BUILTIN_MARKETPLACE_ID,
      source: { type: 'local', path: marketDir },
      cloneDir: marketDir,
    }))
    await store.flush()
    await store.syncDesired()
    expect(store.get(BUILTIN_MARKETPLACE_ID)).toBeDefined()
  })
})