import { describe, expect, it, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  ensureMarketplaceCheckout,
  marketCacheDir,
  marketplaceCheckoutDir,
} from './marketplace-cache.js'
import type { AppPluginMarketplaceSource } from '../../shared/app-plugins/marketplace.js'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim()
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  git(dir, ['config', 'user.name', 'Test'])
}

function writeMarket(dir: string, marker: string): void {
  writeFileSync(join(dir, 'app-plugins-marketplace.json'), JSON.stringify({
    name: 'Acme Market',
    appPlugins: [{ name: 'plugin', dir: 'plugin', version: '1.0.0' }],
  }))
  mkdirSync(join(dir, 'plugin'), { recursive: true })
  writeFileSync(join(dir, 'plugin', 'marker.txt'), marker)
}

describe('marketplace shared cache and per-host checkout', () => {
  let stateDir: string
  let sourceDir: string
  const source: AppPluginMarketplaceSource = { type: 'https', url: 'https://example.com/acme/market.git' }

  afterEach(() => {
    // Windows can briefly hold a directory a child git process just used;
    // cleanup must not turn a passing assertion into a failure.
    try {
      if (stateDir) rmSync(stateDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    } catch { /* temp dir will be reaped by the OS */ }
    try {
      if (sourceDir) rmSync(sourceDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    } catch { /* temp dir will be reaped by the OS */ }
  })

  it('materializes independent web/desktop checkouts from one bare cache', { timeout: 60_000 }, async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'mp-cache-'))
    sourceDir = mkdtempSync(join(tmpdir(), 'mp-source-'))
    initRepo(sourceDir)
    writeMarket(sourceDir, 'head')
    git(sourceDir, ['add', '.'])
    git(sourceDir, ['commit', '-qm', 'one'])

    const cache = marketCacheDir(stateDir, source as Extract<AppPluginMarketplaceSource, { type: 'https' }>)
    mkdirSync(join(cache, '..'), { recursive: true })
    git(sourceDir, ['clone', '-q', '--bare', '--depth', '1', '--single-branch', '--', sourceDir, cache])
    const head = git(cache, ['rev-parse', 'HEAD'])

    const web = await ensureMarketplaceCheckout({
      stateDir,
      host: 'web',
      id: 'acme',
      source,
    })
    const desktop = await ensureMarketplaceCheckout({
      stateDir,
      host: 'desktop',
      id: 'acme',
      source,
    })
    expect(web.dir).toBe(marketplaceCheckoutDir(stateDir, 'web', 'acme'))
    expect(desktop.dir).toBe(marketplaceCheckoutDir(stateDir, 'desktop', 'acme'))
    expect(web.dir).not.toBe(desktop.dir)
    expect(web.sha).toBe(head)
    expect(desktop.sha).toBe(head)
    expect(readFileSync(join(web.dir, 'plugin', 'marker.txt'), 'utf8')).toBe('head')
    expect(readFileSync(join(desktop.dir, 'plugin', 'marker.txt'), 'utf8')).toBe('head')
  })

  it('fetches and checks out a pinned commit that is not the cache tip', { timeout: 60_000 }, async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'mp-cache-pin-'))
    sourceDir = mkdtempSync(join(tmpdir(), 'mp-source-pin-'))
    initRepo(sourceDir)
    writeMarket(sourceDir, 'one')
    git(sourceDir, ['add', '.'])
    git(sourceDir, ['commit', '-qm', 'one'])
    const first = git(sourceDir, ['rev-parse', 'HEAD'])
    writeMarket(sourceDir, 'two')
    git(sourceDir, ['add', '.'])
    git(sourceDir, ['commit', '-qm', 'two'])

    // Shallow bare cache at the second commit: the first commit must be
    // fetched by SHA on demand.
    const cache = marketCacheDir(stateDir, source as Extract<AppPluginMarketplaceSource, { type: 'https' }>)
    mkdirSync(join(cache, '..'), { recursive: true })
    git(sourceDir, ['clone', '-q', '--bare', '--depth', '1', '--single-branch', '--', sourceDir, cache])

    const pinned = await ensureMarketplaceCheckout({
      stateDir,
      host: 'web',
      id: 'acme',
      source,
      commit: first,
    })
    expect(pinned.sha).toBe(first)
    expect(readFileSync(join(pinned.dir, 'plugin', 'marker.txt'), 'utf8')).toBe('one')
  })

  it('materializes a freshly refreshed tip when the cache branch ref is stale', { timeout: 60_000 }, async () => {
    stateDir = mkdtempSync(join(tmpdir(), 'mp-cache-stale'))
    sourceDir = mkdtempSync(join(tmpdir(), 'mp-source-stale'))
    initRepo(sourceDir)
    writeMarket(sourceDir, 'one')
    git(sourceDir, ['add', '.'])
    git(sourceDir, ['commit', '-qm', 'one'])

    // The shared bare cache was cloned shallowly at commit one. A later
    // commit lands upstream; refresh fetches it into refs/crw/<sha> but the
    // cache's branch ref stays at the old tip.
    const cache = marketCacheDir(stateDir, source as Extract<AppPluginMarketplaceSource, { type: 'https' }>)
    mkdirSync(join(cache, '..'), { recursive: true })
    git(sourceDir, ['clone', '-q', '--bare', '--depth', '1', '--single-branch', '--', sourceDir, cache])
    writeMarket(sourceDir, 'two')
    git(sourceDir, ['add', '.'])
    git(sourceDir, ['commit', '-qm', 'two'])
    const two = git(sourceDir, ['rev-parse', 'HEAD'])
    const branchRef = git(cache, ['symbolic-ref', 'HEAD'])
    const staleTip = git(cache, ['rev-parse', branchRef])
    expect(staleTip).not.toBe(two)

    const refreshed = await ensureMarketplaceCheckout({
      stateDir,
      host: 'web',
      id: 'acme',
      source,
      fetch: true,
    })
    expect(refreshed.sha).toBe(two)
    expect(readFileSync(join(refreshed.dir, 'plugin', 'marker.txt'), 'utf8')).toBe('two')
    expect(git(cache, ['rev-parse', `refs/crw/${two}`])).toBe(two)
    expect(git(cache, ['rev-parse', branchRef])).toBe(two)

    // The refresh advanced the cache HEAD ref too: a later fetch:false
    // materialization on another host must not revert to the stale tip.
    const desktop = await ensureMarketplaceCheckout({
      stateDir,
      host: 'desktop',
      id: 'acme',
      source,
    })
    expect(desktop.sha).toBe(two)
    expect(readFileSync(join(desktop.dir, 'plugin', 'marker.txt'), 'utf8')).toBe('two')
  })
})