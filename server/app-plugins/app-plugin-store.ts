// App Plugin state store.
//
// The in-memory view is still AppPluginRecord because the manager and runtime
// pool consume it, but the durable state is split:
//
//   desired.json                 shared intent (enabled, grants, version/source)
//   hosts/<host>/registry.json   this host's materialized version + diagnostics
//
// Runtime state and crash timestamps never reach desired.json; they are
// host-local (or memory-only). A store instance reads the shared desired
// document and merges each host record with its desired entry.

import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import { JsonFileStore, DEFAULT_DIR_NAME, DEBOUNCE_MS, writeAtomic } from '../json-file-store.js'
import type { JsonFileStoreOptions } from '../json-file-store.js'
import { acquireFileWriteLease, type FileWriteLease } from '../file-lease.js'
import { createLogger } from '../log.js'
import { BUILTIN_MARKETPLACE_ID } from './builtin-marketplace.js'
import { AppPluginDesiredStore } from './desired-store.js'
import { resolveAppPluginHostId, type AppPluginHostId } from './host-paths.js'
import {
  hostRecordFromMerged,
  parseHostDoc,
  type AppPluginHostDoc,
  type AppPluginHostRecord,
} from './host-record.js'
import { normalisePermissions, type PermissionSpec } from '../../shared/app-plugins/permissions.js'
import {
  type AppPluginDesiredDoc,
  type DesiredPlugin,
  type DesiredPluginPatch,
  type DesiredSource,
  type DesiredVersion,
} from '../../shared/app-plugins/desired.js'
import type { AppPluginRecord, PluginRuntimeState } from '../../shared/app-plugins/runtime-state.js'

const log = createLogger('app-plugins')
const HOST_LOCK_ATTEMPTS = 200

export interface AppPluginStoreOptions extends JsonFileStoreOptions {
  /** Which host root this store materializes. Defaults to web. */
  host?: 'web' | 'desktop'
  /** Shared desired store; a private one is created when omitted. */
  desiredStore?: AppPluginDesiredStore
}

export class AppPluginStore extends JsonFileStore<AppPluginRecord> {
  readonly host: AppPluginHostId
  readonly desiredStore: AppPluginDesiredStore
  private readonly hostMeta = new Map<string, AppPluginHostRecord>()
  private pendingDesired = new Map<string, DesiredPluginPatch>()
  private pendingRemove = new Set<string>()
  private pendingDefaultsHandled: string[] | null = null

  constructor(opts: AppPluginStoreOptions = {}) {
    const host = resolveAppPluginHostId(opts.host)
    super(opts, `app-plugins/hosts/${host}/registry.json`, DEFAULT_DIR_NAME, 'app-plugins')
    this.host = host
    this.desiredStore = opts.desiredStore ?? new AppPluginDesiredStore({ stateDir: opts.stateDir })
  }

  /** Load desired + this host's materialization records. Desired-only plugins
   *  (e.g. the desktop host's first boot) are left for the manager's
   *  reconcile; host-only records are dropped from the view and removed from
   *  the host file on the next flush. */
  async load(): Promise<AppPluginRecord[]> {
    await this.desiredStore.load()
    let hostRecords: AppPluginHostRecord[] = []
    let raw: string | undefined
    try {
      raw = await fs.readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`failed to read ${this.file}: ${(err as Error).message}`)
      }
    }
    if (raw !== undefined) hostRecords = parseHostDoc(raw)
    this.hostMeta.clear()
    const merged: AppPluginRecord[] = []
    for (const hostRecord of hostRecords) {
      this.hostMeta.set(hostRecord.id, hostRecord)
      const desired = this.desiredStore.get(hostRecord.id)
      if (!desired) continue
      merged.push(this.merge(hostRecord, desired))
    }
    this.initEntries(merged)
    this.pendingDesired.clear()
    this.pendingRemove.clear()
    this.pendingDefaultsHandled = null
    return this.list()
  }

  /** Public mutation: updates the merged view and queues a shared desired
   *  write when the intent fields changed. Runtime fields stay host-local. */
  override upsert(record: AppPluginRecord): void {
    super.upsert(record)
    const patch = this.desiredPatchFor(record)
    if (patch) {
      this.pendingDesired.set(record.id, patch)
      this.pendingRemove.delete(record.id)
    }
    this.hostMeta.set(record.id, hostRecordFromMerged(record, this.hostMeta.get(record.id), Date.now()))
  }

  /** Host-only mutation (activation state, revalidation, errors). Never
   *  writes desired; reconcile owns the shared intent. */
  upsertHost(record: AppPluginRecord): void {
    super.upsert(record)
    this.hostMeta.set(record.id, hostRecordFromMerged(record, this.hostMeta.get(record.id), Date.now()))
  }

  override remove(key: string): void {
    super.remove(key)
    this.pendingDesired.delete(key)
    this.pendingRemove.add(key)
    this.hostMeta.delete(key)
  }

  /** Remove from this host without touching the shared desired document. */
  removeHostOnly(key: string): void {
    super.remove(key)
    this.hostMeta.delete(key)
  }

  getDesired(): AppPluginDesiredDoc {
    return this.desiredStore.getState()
  }

  desiredCorrupt(): boolean {
    return this.desiredStore.isCorrupt()
  }

  async reloadDesired(): Promise<boolean> {
    return this.desiredStore.reload()
  }

  /** Mark bundled ids whose first-install pass is done. Writes desired and
   *  flushes immediately (the caller may then write the legacy marker mirror). */
  async setDefaultsHandled(ids: string[]): Promise<void> {
    this.pendingDefaultsHandled = [...new Set(ids)].sort()
    await this.flush()
  }

  override async flush(): Promise<void> {
    await this.flushDesired()
    await this.writeHostRegistry()
  }

  /** Host-registry write only. Kept separate so tests (and future recovery
   *  code) can observe a host write failing after the desired patch landed. */
  protected async writeHostRegistry(): Promise<void> {
    try {
      await fs.mkdir(dirname(this.file), { recursive: true })
    } catch {
      /* super.flush reports the write failure */
    }
    const lease = await this.acquireHostLock()
    if (!lease) {
      log.warn('app plugin host registry is locked; retrying')
      setTimeout(() => { void this.flush().catch(() => undefined) }, DEBOUNCE_MS).unref?.()
      return
    }
    try {
      await super.flush()
    } finally {
      lease.release()
    }
  }

  protected getKey(record: AppPluginRecord): string {
    return record.id
  }

  protected parseItems(raw: string): AppPluginRecord[] {
    const out: AppPluginRecord[] = []
    for (const hostRecord of parseHostDoc(raw)) {
      const desired = this.desiredStore.get(hostRecord.id)
      if (desired) out.push(this.merge(hostRecord, desired))
    }
    return out
  }

  protected serializeForWrite(items: AppPluginRecord[]): unknown {
    return this.hostDoc(items, Date.now())
  }

  private hostDoc(items: AppPluginRecord[], now: number): AppPluginHostDoc {
    const records: Record<string, AppPluginHostRecord> = {}
    for (const record of items) {
      records[record.id] = hostRecordFromMerged(record, this.hostMeta.get(record.id), now)
    }
    return {
      version: 1,
      host: this.host,
      records,
      lastUpdatedAt: now,
      lastSeenAt: now,
    }
  }

  /** Refresh this host's GC heartbeat without waiting for a plugin mutation. */
  async heartbeat(): Promise<void> {
    await fs.mkdir(dirname(this.file), { recursive: true })
    const lease = await this.acquireHostLock()
    if (!lease) return
    try {
      await writeAtomic(dirname(this.file), this.file, this.hostDoc(this.list(), Date.now()))
    } finally {
      lease.release()
    }
  }

  private async flushDesired(): Promise<void> {
    if (this.pendingDesired.size === 0 && this.pendingRemove.size === 0 && this.pendingDefaultsHandled === null) {
      return
    }
    const patches = [...this.pendingDesired.values()]
    const remove = [...this.pendingRemove]
    const defaultsHandled = this.pendingDefaultsHandled
    try {
      await this.desiredStore.applyBatch({
        ...(patches.length > 0 ? { patches } : {}),
        ...(remove.length > 0 ? { remove } : {}),
        ...(defaultsHandled === null ? {} : { defaultsHandled }),
      })
      this.pendingDesired.clear()
      this.pendingRemove.clear()
      this.pendingDefaultsHandled = null
    } catch (err) {
      // Same retry policy as the keyed stores: keep the pending batch and
      // retry on the debounce; a timer-driven flush must not reject.
      log.warn(`could not write shared desired state: ${(err as Error).message}`)
      setTimeout(() => { void this.flush().catch(() => undefined) }, DEBOUNCE_MS).unref?.()
    }
  }

  private async acquireHostLock(): Promise<FileWriteLease | null> {
    for (let attempt = 0; attempt < HOST_LOCK_ATTEMPTS; attempt += 1) {
      try {
        return acquireFileWriteLease(`${this.file}.lock`, () => new Error('host registry is locked'))
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    return null
  }

  private merge(hostRecord: AppPluginHostRecord, desired: DesiredPlugin): AppPluginRecord {
    const pendingConsent = desired.pendingConsent !== undefined
    const runtimeState: PluginRuntimeState = pendingConsent
      ? 'permission-required'
      : desired.enabled ? 'inactive' : 'disabled'
    return {
      id: desired.id,
      installedVersion: hostRecord.installedVersion ?? '',
      enabled: desired.enabled,
      source: this.sourceFor(desired, hostRecord),
      manifestHash: hostRecord.manifestHash,
      manifest: hostRecord.manifest,
      grantedPermissions: desired.grantedPermissions,
      runtimeState,
      ...(hostRecord.lastError === undefined ? {} : { lastError: hostRecord.lastError }),
      ...(hostRecord.crashTimestamps === undefined ? {} : { crashTimestamps: hostRecord.crashTimestamps }),
    }
  }

  private sourceFor(desired: DesiredPlugin, hostRecord: AppPluginHostRecord): AppPluginRecord['source'] {
    if (desired.source.type === 'marketplace' || desired.source.type === 'builtin') {
      const marketplaceId = desired.source.type === 'builtin' ? BUILTIN_MARKETPLACE_ID : desired.source.marketplaceId
      const commit = desired.version.kind === 'pinned' ? desired.version.commit : undefined
      return {
        type: 'marketplace',
        marketplaceId,
        pluginName: desired.source.pluginName,
        path: hostRecord.resolvedSourcePath,
        mode: hostRecord.mode,
        ...(hostRecord.sourceDir === undefined ? {} : { sourceDir: hostRecord.sourceDir }),
        ...(commit === undefined ? {} : { commit }),
        addedAt: desired.addedAt,
      }
    }
    return {
      type: 'local',
      path: hostRecord.resolvedSourcePath,
      mode: hostRecord.mode,
      ...(hostRecord.sourceDir === undefined ? {} : { sourceDir: hostRecord.sourceDir }),
      addedAt: desired.addedAt,
    }
  }

  /** Compute a field-scoped desired patch from a merged record. Only fields
   *  that differ from the shared document are written; a local runtime or
   *  revalidation change produces no desired write at all. */
  private desiredPatchFor(record: AppPluginRecord): DesiredPluginPatch | null {
    const next = this.desiredEntryFromRecord(record)
    const current = this.desiredStore.get(record.id)
    if (!current) {
      return {
        id: next.id,
        create: true,
        source: next.source,
        version: next.version,
        enabled: next.enabled,
        grantedPermissions: next.grantedPermissions,
        ...(next.pendingConsent ? { pendingConsent: next.pendingConsent } : {}),
        ...(next.consentManifestHash ? { consentManifestHash: next.consentManifestHash } : {}),
        addedAt: next.addedAt,
      }
    }
    const patch: DesiredPluginPatch = { id: record.id }
    let changed = false
    for (const field of ['source', 'version', 'enabled', 'grantedPermissions'] as const) {
      if (JSON.stringify(current[field]) !== JSON.stringify(next[field])) {
        Object.assign(patch, { [field]: next[field] })
        changed = true
      }
    }
    if (JSON.stringify(current.pendingConsent ?? null) !== JSON.stringify(next.pendingConsent ?? null)) {
      patch.pendingConsent = next.pendingConsent ?? null
      changed = true
    }
    if ((current.consentManifestHash ?? null) !== (next.consentManifestHash ?? null)) {
      patch.consentManifestHash = next.consentManifestHash ?? null
      changed = true
    }
    return changed ? patch : null
  }

  private desiredEntryFromRecord(record: AppPluginRecord): DesiredPlugin {
    const source = this.desiredSourceFromRecord(record)
    const version = this.desiredVersionFromRecord(record, source)
    const pendingConsent = record.runtimeState === 'permission-required'
      ? this.pendingConsentFromRecord(record)
      : undefined
    return {
      id: record.id,
      source,
      version,
      enabled: record.enabled,
      grantedPermissions: record.grantedPermissions,
      ...(record.manifestHash ? { consentManifestHash: record.manifestHash } : {}),
      ...(pendingConsent ? { pendingConsent } : {}),
      addedAt: record.source.addedAt || Date.now(),
      updatedAt: Date.now(),
    }
  }

  private desiredSourceFromRecord(record: AppPluginRecord): DesiredSource {
    const source = record.source
    if (source.type === 'marketplace') {
      if (source.marketplaceId === BUILTIN_MARKETPLACE_ID) {
        return { type: 'builtin', pluginName: source.pluginName }
      }
      return {
        type: 'marketplace',
        marketplaceId: source.marketplaceId,
        pluginName: source.pluginName,
      }
    }
    return {
      type: 'local',
      path: source.sourceDir ?? source.path,
      mode: source.mode === 'dev-linked' ? 'linked' : 'store',
    }
  }

  private desiredVersionFromRecord(record: AppPluginRecord, source: DesiredSource): DesiredVersion {
    if (source.type === 'builtin') return { kind: 'builtin' }
    if (source.type === 'local' && source.mode === 'linked') {
      return {
        kind: 'linked',
        ...(record.manifestHash ? { manifestHash: record.manifestHash } : {}),
      }
    }
    return {
      kind: 'pinned',
      version: record.installedVersion,
      ...(record.manifestHash ? { manifestHash: record.manifestHash } : {}),
      ...(record.source.type === 'marketplace' && record.source.commit
        ? { commit: record.source.commit }
        : {}),
    }
  }

  private pendingConsentFromRecord(record: AppPluginRecord): DesiredPlugin['pendingConsent'] | undefined {
    const manifest = record.manifest as { permissions?: unknown } | undefined
    if (!Array.isArray(manifest?.permissions)) return undefined
    const { permissions } = normalisePermissions(manifest.permissions as PermissionSpec[])
    if (permissions.length === 0) return undefined
    return {
      version: record.installedVersion,
      manifestHash: record.manifestHash,
      declaredPermissions: permissions,
    }
  }
}