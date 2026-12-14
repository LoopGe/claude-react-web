// Shared bare Git cache and per-host working checkouts for App Plugin
// marketplaces.
//
//   app-plugins/market-cache/<hash>.git          shared, bare, locked
//   hosts/<host>/marketplace-checkouts/<id>/     per host, disposable
//
// The bare cache is the only shared mutable Git object store; fetches are
// serialized by `<cache>.lock`. A host materializes plugin content by cloning
// the cache locally and checking out an exact commit, so one host never reads
// or resets another host's working tree.

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { acquireFileWriteLease, type FileWriteLease } from '../file-lease.js'
import { createLogger } from '../log.js'
import { HttpError } from '../errors.js'
import {
  gitCloneBare,
  gitFetchBareCommit,
  gitFetchBareHead,
  gitGetHeadSha,
  gitHasCommit,
  gitLocalCloneCheckout,
} from '../git-clone.js'
import { appPluginHostRoot } from './host-paths.js'
import type { AppPluginHostId } from './host-paths.js'
import type { AppPluginMarketplaceSource } from '../../shared/app-plugins/marketplace.js'

const log = createLogger('app-plugins:mp-cache')
const LOCK_ATTEMPTS = 200

export function marketCacheRoot(stateDir: string): string {
  return join(stateDir, 'app-plugins', 'market-cache')
}

export function marketCacheKey(source: Extract<AppPluginMarketplaceSource, { type: 'https' }>): string {
  return createHash('sha256')
    .update(`${source.url}\0${source.ref ?? ''}`)
    .digest('hex')
    .slice(0, 24)
}

export function marketCacheDir(
  stateDir: string,
  source: Extract<AppPluginMarketplaceSource, { type: 'https' }>,
): string {
  return join(marketCacheRoot(stateDir), `${marketCacheKey(source)}.git`)
}

export function marketplaceCheckoutDir(stateDir: string, host: AppPluginHostId, id: string): string {
  return join(appPluginHostRoot(stateDir, host), 'marketplace-checkouts', id)
}

async function exists(path: string): Promise<boolean> {
  try {
    await fs.stat(path)
    return true
  } catch {
    return false
  }
}

async function withLease<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  let lease: FileWriteLease | null = null
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      lease = acquireFileWriteLease(lockPath, () => new Error('marketplace cache is locked'))
      break
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  if (!lease) throw new HttpError(409, 'another host is updating the marketplace cache')
  try {
    return await fn()
  } finally {
    lease.release()
  }
}

export interface CheckoutResult {
  dir: string
  sha: string
  updated: boolean
}

/** Ensure the shared bare cache exists; optionally refresh its tip or fetch
 *  one exact commit. Returns the cache dir and the commit to materialize. */
export async function ensureMarketplaceCache(
  stateDir: string,
  source: Extract<AppPluginMarketplaceSource, { type: 'https' }>,
  opts: { fetch?: boolean; commit?: string } = {},
): Promise<{ cacheDir: string; sha: string }> {
  const cacheDir = marketCacheDir(stateDir, source)
  await fs.mkdir(marketCacheRoot(stateDir), { recursive: true })
  return withLease(`${cacheDir}.lock`, async () => {
    if (!(await exists(cacheDir))) {
      await gitCloneBare(source.url, cacheDir, source.ref ? { ref: source.ref } : {})
      const head = await gitGetHeadSha(cacheDir)
      if (opts.commit && opts.commit !== head && !(await gitHasCommit(cacheDir, opts.commit))) {
        await gitFetchBareCommit(cacheDir, opts.commit, source.ref)
      }
      return { cacheDir, sha: opts.commit ?? head }
    }
    if (opts.commit) {
      // Skip the network when the pinned commit is already present.
      const sha = opts.commit
      if (!(await gitHasCommit(cacheDir, sha))) await gitFetchBareCommit(cacheDir, sha, source.ref)
      return { cacheDir, sha }
    }
    if (opts.fetch) {
      const sha = await gitFetchBareHead(cacheDir, source.ref)
      return { cacheDir, sha }
    }
    const sha = await gitGetHeadSha(cacheDir)
    return { cacheDir, sha }
  })
}

/** Ensure this host's working checkout is at the requested commit. The
 *  checkout is recreated rather than reset in place: a failed checkout never
 *  leaves a half-updated tree, and the cache keeps the object data. */
export async function ensureMarketplaceCheckout(opts: {
  stateDir: string
  host: AppPluginHostId
  id: string
  source: AppPluginMarketplaceSource
  fetch?: boolean
  commit?: string
}): Promise<CheckoutResult> {
  if (opts.source.type === 'local') {
    return { dir: opts.source.path, sha: '', updated: false }
  }
  const { cacheDir, sha } = await ensureMarketplaceCache(opts.stateDir, opts.source, {
    fetch: opts.fetch,
    ...(opts.commit === undefined ? {} : { commit: opts.commit }),
  })
  const dir = marketplaceCheckoutDir(opts.stateDir, opts.host, opts.id)
  let current = ''
  try {
    current = await gitGetHeadSha(dir)
  } catch {
    current = ''
  }
  if (current === sha) return { dir, sha, updated: false }
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 })
  await fs.mkdir(appPluginHostRoot(opts.stateDir, opts.host), { recursive: true })
  await gitLocalCloneCheckout(cacheDir, dir, sha)
  log.info(`materialized marketplace ${opts.id} at ${sha.slice(0, 12)} on ${opts.host}`)
  return { dir, sha, updated: true }
}

/** Remove a host's working checkout. The shared cache is kept. */
export async function removeMarketplaceCheckout(
  stateDir: string,
  host: AppPluginHostId,
  id: string,
): Promise<void> {
  await fs.rm(marketplaceCheckoutDir(stateDir, host, id), { recursive: true, force: true, maxRetries: 3 })
}