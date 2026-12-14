// Garbage collection for shared App Plugin artifacts.
//
// A version directory is immutable and may be referenced by:
//   - the shared desired document (a pinned version not yet materialized);
//   - any live host's registry (its active pointer);
// Hosts whose registry has not been written for a long time are treated as
// offline, so their stale pointers cannot pin disk forever. Unreferenced
// versions younger than a grace period are kept (a publish may be in flight
// before the host registry is written).
//
// GC is serialized by `<artifacts>/.gc.lock`; a held lock makes this a no-op
// (the next scheduled run retries). An in-use version that Windows refuses to
// delete is reported as skipped and retried later.

import { promises as fs } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { acquireFileWriteLease, type FileWriteLease } from '../file-lease.js'
import { createLogger } from '../log.js'
import { AppPluginDesiredStore } from './desired-store.js'
import { parseHostDoc } from './host-record.js'
import {
  appPluginArtifactsRoot,
  appPluginHostRegistryFile,
  type AppPluginHostId,
} from './host-paths.js'
import { isStoreVersion } from './plugin-store.js'
import { marketCacheKey, marketCacheRoot } from './marketplace-cache.js'

const log = createLogger('app-plugins:gc')

export const DEFAULT_ARTIFACT_GRACE_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_STALE_HOST_MS = 30 * 24 * 60 * 60 * 1000
const GC_LOCK_WAIT_ATTEMPTS = 200
const HOST_IDS: readonly AppPluginHostId[] = ['web', 'desktop']

export interface ArtifactGcOptions {
  stateDir: string
  /** Unreferenced versions newer than this are kept. */
  graceMs?: number
  /** A host registry older than this no longer pins artifacts. */
  staleHostMs?: number
  /** Test seam for deterministic ages. */
  now?: number
}

export interface ArtifactGcResult {
  /** Another GC holds the lock; nothing was scanned. */
  busy: boolean
  removed: string[]
  /** Bare marketplace caches removed because no desired source references them. */
  removedCaches: string[]
  kept: number
  skipped: Array<{ artifact: string; reason: string }>
}

interface Reference {
  id: string
  version: string
}

function refKey(id: string, version: string): string {
  return `${id}\u0000${version}`
}

function isUnder(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

async function acquireGcLock(lockPath: string): Promise<FileWriteLease | null> {
  for (let attempt = 0; attempt < GC_LOCK_WAIT_ATTEMPTS; attempt += 1) {
    try {
      return acquireFileWriteLease(lockPath, () => new Error('artifact GC is running'))
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  return null
}

async function referencedByHosts(
  stateDir: string,
  artifactsRoot: string,
  now: number,
  staleHostMs: number,
): Promise<Reference[] | null> {
  const refs: Reference[] = []
  for (const host of HOST_IDS) {
    const file = appPluginHostRegistryFile(stateDir, host)
    let raw: string
    try {
      const info = await fs.stat(file)
      raw = await fs.readFile(file, 'utf8')
      let lastSeen = info.mtimeMs
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        // A corrupt registry may still reference artifacts; deleting them
        // would break a running/repairable host. Abort this GC pass.
        log.warn(`skipping artifact GC: ${file} is unreadable`)
        return null
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const seen = (parsed as { lastSeenAt?: unknown }).lastSeenAt
        if (typeof seen === 'number') lastSeen = seen
      }
      if (now - lastSeen > staleHostMs) continue
    } catch {
      continue
    }
    for (const record of parseHostDoc(raw)) {
      if (!record.installedVersion) continue
      if (record.mode !== 'store' && !isUnder(artifactsRoot, record.resolvedSourcePath)) continue
      refs.push({ id: record.id, version: record.installedVersion })
    }
  }
  return refs
}

/** Delete unreferenced, expired version directories. */
export async function collectAppPluginArtifacts(opts: ArtifactGcOptions): Promise<ArtifactGcResult> {
  const now = opts.now ?? Date.now()
  const graceMs = opts.graceMs ?? DEFAULT_ARTIFACT_GRACE_MS
  const staleHostMs = opts.staleHostMs ?? DEFAULT_STALE_HOST_MS
  const artifactsRoot = appPluginArtifactsRoot(opts.stateDir)
  await fs.mkdir(artifactsRoot, { recursive: true })
  const lease = await acquireGcLock(join(artifactsRoot, '.gc.lock'))
  if (!lease) return { busy: true, removed: [], removedCaches: [], kept: 0, skipped: [] }

  const result: ArtifactGcResult = { busy: false, removed: [], removedCaches: [], kept: 0, skipped: [] }
  try {
    const desired = new AppPluginDesiredStore({ stateDir: opts.stateDir })
    await desired.load()
    if (desired.isCorrupt()) {
      // An unreadable desired document proves nothing about which artifacts
      // are still wanted; deleting here would destroy an installed version.
      log.warn('skipping artifact GC: desired state is corrupt')
      return result
    }
    const referenced = new Set<string>()
    for (const [id, plugin] of Object.entries(desired.getState().plugins)) {
      if (plugin.version.kind === 'pinned') referenced.add(refKey(id, plugin.version.version))
    }
    const hostRefs = await referencedByHosts(opts.stateDir, artifactsRoot, now, staleHostMs)
    if (hostRefs === null) return result
    for (const ref of hostRefs) referenced.add(refKey(ref.id, ref.version))

    const ids = await fs.readdir(artifactsRoot, { withFileTypes: true })
    for (const idEntry of ids) {
      if (!idEntry.isDirectory() || idEntry.name.startsWith('.')) continue
      const idDir = join(artifactsRoot, idEntry.name)
      let versions
      try {
        versions = await fs.readdir(idDir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of versions) {
        const abs = join(idDir, entry.name)
        if (entry.isDirectory() && (entry.name.startsWith('.tmp-') || entry.name.startsWith('.old-'))) {
          // A crashed stage/backup directory; only old ones are safe to drop.
          try {
            const info = await fs.stat(abs)
            if (now - info.mtimeMs >= graceMs) await fs.rm(abs, { recursive: true, force: true })
          } catch {
            /* retried on the next run */
          }
          continue
        }
        if (!entry.isDirectory() || !isStoreVersion(entry.name)) continue
        const artifact = `${idEntry.name}@${entry.name}`
        if (referenced.has(refKey(idEntry.name, entry.name))) {
          result.kept += 1
          continue
        }
        let info
        try {
          info = await fs.stat(abs)
        } catch {
          continue
        }
        if (now - info.mtimeMs < graceMs) {
          result.kept += 1
          continue
        }
        try {
          await fs.rm(abs, { recursive: true, force: true, maxRetries: 3 })
          result.removed.push(artifact)
        } catch (err) {
          // Windows keeps a loaded/in-use file open; keep the dir and retry.
          result.skipped.push({ artifact, reason: (err as Error).message })
        }
      }
      try {
        const left = await fs.readdir(idDir)
        if (left.length === 0) await fs.rmdir(idDir)
      } catch {
        /* non-empty or already removed */
      }
    }
    // Shared bare marketplace caches are referenced by desired https
    // sources. A removed marketplace leaves its cache until this sweep; a
    // recent cache is kept for the same in-flight-publication reason as
    // artifacts.
    const cacheRoot = marketCacheRoot(opts.stateDir)
    const desiredCaches = new Set<string>()
    for (const marketplace of Object.values(desired.getState().marketplaces)) {
      if (marketplace.source.type === 'https') desiredCaches.add(`${marketCacheKey(marketplace.source)}.git`)
    }
    try {
      const entries = await fs.readdir(cacheRoot, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.endsWith('.git')) continue
        if (desiredCaches.has(entry.name)) continue
        const abs = join(cacheRoot, entry.name)
        let info
        try {
          info = await fs.stat(abs)
        } catch {
          continue
        }
        if (now - info.mtimeMs < graceMs) continue
        try {
          await fs.rm(abs, { recursive: true, force: true, maxRetries: 3 })
          result.removedCaches.push(entry.name)
        } catch (err) {
          result.skipped.push({ artifact: `cache:${entry.name}`, reason: (err as Error).message })
        }
      }
    } catch {
      /* no marketplace cache root yet */
    }
    if (result.removed.length > 0 || result.removedCaches.length > 0 || result.skipped.length > 0) {
      log.info(`artifact GC removed ${result.removed.length} artifact(s), ${result.removedCaches.length} cache(s), kept ${result.kept}, skipped ${result.skipped.length}`)
    }
    return result
  } finally {
    lease.release()
  }
}