// One-shot migration from the pre-split shared App Plugin registry to the
// desired-state + per-host layout:
//
//   app-plugins/registry.json      -> desired.json + hosts/web/registry.json
//   app-plugins/marketplaces.json  -> desired.marketplaces (legacy store stays
//                                     in place until the marketplace phase)
//   plugin-store/                  -> app-plugins/artifacts/
//
// The legacy tree is adopted by the web host; a desktop host starts with an
// empty registry and materializes the desired plugins on its next boot.

import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { acquireFileWriteLease } from '../file-lease.js'
import { writeAtomic } from '../json-file-store.js'
import { createLogger } from '../log.js'
import { BUILTIN_MARKETPLACE_ID } from './builtin-marketplace.js'
import { AppPluginDesiredStore } from './desired-store.js'
import { hostRecordFromMerged, type AppPluginHostDoc } from './host-record.js'
import {
  appPluginArtifactsRoot,
  appPluginHostRegistryFile,
  appPluginsRoot,
  defaultsMarkerFile,
  legacyMarketplacesFile,
  legacyPluginStoreRoot,
  legacyRegistryFile,
} from './host-paths.js'
import { parseLegacyRegistry } from './legacy-registry.js'
import type { AppPluginDesiredDoc, DesiredMarketplace, DesiredPlugin } from '../../shared/app-plugins/desired.js'
import type { AppPluginRecord } from '../../shared/app-plugins/runtime-state.js'

const log = createLogger('app-plugins:migrate')

export interface MigrationResult {
  migrated: boolean
  reason?: string
}

async function exists(path: string): Promise<boolean> {
  try {
    await fs.stat(path)
    return true
  } catch {
    return false
  }
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await fs.readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

function desiredFromRecord(record: AppPluginRecord): DesiredPlugin {
  const builtin = record.source.type === 'marketplace'
    && record.source.marketplaceId === BUILTIN_MARKETPLACE_ID
  const source = builtin
    ? { type: 'builtin' as const, pluginName: record.source.type === 'marketplace' ? record.source.pluginName : '' }
    : record.source.type === 'marketplace'
      ? {
          type: 'marketplace' as const,
          marketplaceId: record.source.marketplaceId,
          pluginName: record.source.pluginName,
        }
      : {
          type: 'local' as const,
          path: record.source.sourceDir ?? record.source.path,
          mode: record.source.mode === 'dev-linked' ? 'linked' as const : 'store' as const,
        }
  const version = builtin
    ? { kind: 'builtin' as const }
    : record.source.mode === 'dev-linked'
      ? { kind: 'linked' as const }
      : {
          kind: 'pinned' as const,
          version: record.installedVersion,
          ...(record.manifestHash ? { manifestHash: record.manifestHash } : {}),
          ...(record.source.type === 'marketplace' && record.source.commit
            ? { commit: record.source.commit }
            : {}),
        }
  return {
    id: record.id,
    source,
    version,
    enabled: record.enabled,
    grantedPermissions: record.grantedPermissions,
    ...(record.manifestHash ? { consentManifestHash: record.manifestHash } : {}),
    addedAt: record.source.addedAt || Date.now(),
    updatedAt: Date.now(),
  }
}

function desiredMarketplaces(raw: string | undefined): Record<string, DesiredMarketplace> {
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const marketplaces = (parsed as { marketplaces?: unknown }).marketplaces
  if (!marketplaces || typeof marketplaces !== 'object' || Array.isArray(marketplaces)) return {}
  const out: Record<string, DesiredMarketplace> = {}
  for (const [id, value] of Object.entries(marketplaces as Record<string, unknown>)) {
    if (id === BUILTIN_MARKETPLACE_ID) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const record = value as Record<string, unknown>
    const source = record.source
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue
    const sourceObj = source as Record<string, unknown>
    let desiredSource: DesiredMarketplace['source'] | null = null
    if (sourceObj.type === 'https' && typeof sourceObj.url === 'string') {
      desiredSource = {
        type: 'https',
        url: sourceObj.url,
        ...(typeof sourceObj.ref === 'string' ? { ref: sourceObj.ref } : {}),
      }
    } else if (sourceObj.type === 'local' && typeof sourceObj.path === 'string') {
      desiredSource = { type: 'local', path: sourceObj.path }
    }
    if (!desiredSource) continue
    out[id] = {
      id,
      displayName: typeof record.displayName === 'string' ? record.displayName : id,
      source: desiredSource,
      ...(typeof record.subdir === 'string' ? { subdir: record.subdir } : {}),
      addedAt: typeof record.addedAt === 'number' ? record.addedAt : Date.now(),
      updatedAt: Date.now(),
    }
  }
  return out
}

function defaultsFromMarker(raw: string | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as { ids?: unknown }
    return Array.isArray(parsed.ids) ? parsed.ids.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

async function moveArtifacts(stateDir: string): Promise<void> {
  const legacyRoot = legacyPluginStoreRoot(stateDir)
  const artifactsRoot = appPluginArtifactsRoot(stateDir)
  if (!(await exists(legacyRoot))) return
  if (!(await exists(artifactsRoot))) {
    try {
      await fs.mkdir(appPluginsRoot(stateDir), { recursive: true })
      await fs.rename(legacyRoot, artifactsRoot)
      log.info(`moved ${legacyRoot} -> ${artifactsRoot}`)
    } catch (err) {
      log.warn(`could not move plugin store to artifacts: ${(err as Error).message}`)
    }
  }
}

function rewriteStoredPath(record: AppPluginRecord, stateDir: string): AppPluginRecord {
  if (record.source.mode !== 'store') return record
  const artifactsRoot = appPluginArtifactsRoot(stateDir)
  const versionDir = join(artifactsRoot, record.id, record.installedVersion)
  return { ...record, source: { ...record.source, path: versionDir } }
}

async function writeHostWeb(stateDir: string, records: AppPluginRecord[], forcePath: boolean): Promise<void> {
  const file = appPluginHostRegistryFile(stateDir, 'web')
  if (await exists(file)) return
  const host: AppPluginHostDoc = {
    version: 1,
    host: 'web',
    records: {},
    lastUpdatedAt: Date.now(),
  }
  const now = Date.now()
  for (const record of records) {
    const rewritten = forcePath ? rewriteStoredPath(record, stateDir) : record
    host.records[rewritten.id] = hostRecordFromMerged(rewritten, undefined, now)
  }
  await fs.mkdir(join(appPluginsRoot(stateDir), 'hosts', 'web'), { recursive: true })
  await writeAtomic(join(appPluginsRoot(stateDir), 'hosts', 'web'), file, host)
}

/** Run at most once. Safe to call on every boot; a marker-free no-op after
 *  the desired file exists. */
export async function migrateAppPluginState(stateDir: string): Promise<MigrationResult> {
  const root = appPluginsRoot(stateDir)
  await fs.mkdir(root, { recursive: true })
  const lockPath = join(root, 'migration.lock')
  let lease
  try {
    lease = acquireFileWriteLease(lockPath, () => new Error('app plugin migration is locked'))
  } catch (err) {
    return { migrated: false, reason: (err as Error).message }
  }
  try {
    const desiredFile = join(root, 'desired.json')
    const desiredExists = await exists(desiredFile)
    await moveArtifacts(stateDir)
    if (desiredExists) return { migrated: false }

    const legacyRaw = await readText(legacyRegistryFile(stateDir))
    const records = legacyRaw ? parseLegacyRegistry(legacyRaw) : []
    const marketplacesRaw = await readText(legacyMarketplacesFile(stateDir))
    const markerRaw = await readText(defaultsMarkerFile(stateDir))

    const desired: AppPluginDesiredDoc = {
      version: 1,
      revision: 1,
      plugins: {},
      marketplaces: desiredMarketplaces(marketplacesRaw),
      defaultsHandled: defaultsFromMarker(markerRaw),
      updatedAt: Date.now(),
    }
    for (const record of records) {
      desired.plugins[record.id] = desiredFromRecord(record)
    }

    const store = new AppPluginDesiredStore({ stateDir })
    const wrote = await store.writeInitial(desired)
    if (!wrote) return { migrated: false }

    await writeHostWeb(stateDir, records, true)
    if (marketplacesRaw) {
      // Adopt the pre-split catalog as the web host's per-host file, then
      // archive the shared file so the new code no longer depends on it.
      const webDir = join(appPluginsRoot(stateDir), 'hosts', 'web')
      const webFile = join(webDir, 'marketplaces.json')
      if (!(await exists(webFile))) {
        try {
          const parsed = JSON.parse(marketplacesRaw) as unknown
          await writeAtomic(webDir, webFile, parsed)
        } catch (err) {
          log.warn(`could not adopt the legacy marketplace catalog: ${(err as Error).message}`)
        }
      }
    }
    if (legacyRaw) {
      const backup = join(appPluginsRoot(stateDir), 'hosts', 'web', 'registry.legacy.json')
      try {
        await fs.rename(legacyRegistryFile(stateDir), backup)
      } catch (err) {
        log.warn(`could not archive the legacy registry: ${(err as Error).message}`)
      }
    }
    if (marketplacesRaw) {
      try {
        const from = legacyMarketplacesFile(stateDir)
        const to = join(appPluginsRoot(stateDir), 'hosts', 'web', 'marketplaces.legacy.json')
        if (await exists(from)) await fs.rename(from, to)
      } catch (err) {
        log.warn(`could not archive the legacy marketplace catalog: ${(err as Error).message}`)
      }
    }
    log.info(`migrated ${records.length} plugin(s) and ${Object.keys(desired.marketplaces).length} marketplace(s) to desired state`)
    return { migrated: true }
  } finally {
    lease.release()
  }
}