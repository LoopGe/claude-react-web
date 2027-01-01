// Desired-state reconciliation for AppPluginManager: adopts the shared
// desired.json document, materializes plugin files into this host's registry,
// applies enabled/permission/consent fields, and activates/deactivates the
// in-process runtime. Host callbacks keep the manager as the composition root.

import { createLogger } from '../log.js'
import { BUILTIN_MARKETPLACE_ID } from './builtin-marketplace.js'
import { loadManifest } from './manifest-loader.js'
import { diffPermissions } from '../../shared/app-plugins/permissions.js'
import type { AppPluginStore } from './app-plugin-store.js'
import type { AppPluginMarketplaceStore } from './marketplace-store.js'
import type { InProcessRuntimePool } from './runtime-v2/pool.js'
import type { AppPluginCommandService } from './app-plugin-command-service.js'
import type { ContributionRegistry } from './contribution-registry.js'
import type { AppPluginEventBus } from './event-bus.js'
import type { AppPluginClientInfo, AppPluginRecord, PluginRuntimeState, PluginSourceMode, PluginSourceBase } from '../../shared/app-plugins/runtime-state.js'
import type { DesiredPlugin, DesiredSource } from '../../shared/app-plugins/desired.js'
import type { PluginManifest } from '../../shared/app-plugins/manifest.js'
import type { InstallSource } from './app-plugin-manager.js'

const log = createLogger('app-plugins')

export interface AppPluginDesiredStateHost {
  store: AppPluginStore
  marketplaceStore?: AppPluginMarketplaceStore
  pmV2: InProcessRuntimePool
  commands: AppPluginCommandService
  contributions: ContributionRegistry
  bus: AppPluginEventBus
  disabled: boolean
  safeMode: boolean
  hostVersion: string
  hostNodeMajor: number
  resolveInstallSource: (source: InstallSource) => Promise<{ dir: string; sourceBase: PluginSourceBase }>
  landFiles: (id: string, version: string, sourceDir: string, wantStore: boolean, manifestHash: string) => Promise<{ dir: string; mode: PluginSourceMode }>
  activateRuntime: (record: AppPluginRecord) => Promise<void>
  deactivateRuntime: (id: string, reason: 'disable') => Promise<void>
  maybeRegisterContributions: (record: AppPluginRecord) => void
  declaredPermissions: (record: AppPluginRecord) => AppPluginClientInfo['declaredPermissions']
  transition: (record: AppPluginRecord, to: PluginRuntimeState, lastError?: string) => AppPluginRecord
  broadcastChanged: (record: AppPluginRecord) => void
  refreshSnapshot: () => void
}

export class AppPluginDesiredState {
  private readonly host: AppPluginDesiredStateHost

  constructor(host: AppPluginDesiredStateHost) {
    this.host = host
  }

  private get store(): AppPluginStore { return this.host.store }
  private get marketplaceStore(): AppPluginMarketplaceStore | undefined { return this.host.marketplaceStore }
  private get pmV2(): InProcessRuntimePool { return this.host.pmV2 }
  private get commands(): AppPluginCommandService { return this.host.commands }
  private get contributions(): ContributionRegistry { return this.host.contributions }
  private get bus(): AppPluginEventBus { return this.host.bus }
  private get disabled(): boolean { return this.host.disabled }
  private get safeMode(): boolean { return this.host.safeMode }
  private get hostVersion(): string { return this.host.hostVersion }
  private get hostNodeMajor(): number { return this.host.hostNodeMajor }
  private resolveInstallSource(source: InstallSource) { return this.host.resolveInstallSource(source) }
  private landFiles(id: string, version: string, sourceDir: string, wantStore: boolean, manifestHash: string) {
    return this.host.landFiles(id, version, sourceDir, wantStore, manifestHash)
  }
  private activateRuntime(record: AppPluginRecord) { return this.host.activateRuntime(record) }
  private deactivateRuntime(id: string, reason: 'disable') { return this.host.deactivateRuntime(id, reason) }
  private maybeRegisterContributions(record: AppPluginRecord): void { this.host.maybeRegisterContributions(record) }
  private declaredPermissions(record: AppPluginRecord) { return this.host.declaredPermissions(record) }
  private transition(record: AppPluginRecord, to: PluginRuntimeState, lastError?: string) {
    return this.host.transition(record, to, lastError)
  }
  private broadcastChanged(record: AppPluginRecord): void { this.host.broadcastChanged(record) }
  private refreshSnapshot(): void { this.host.refreshSnapshot() }

  /** Mark the next sync pass as changed after a host-side write failure. */
  requestReconcile(): void {
    this.reconcileRequested = true
  }

  private reconciling: Promise<void> | null = null
  /** A host-side write failed after desired was updated; force a reconcile
   *  even when the desired revision is already in this store's cache. */
  private reconcileRequested = false

  /** Poll/entry point: adopt desired changes written by the other host and
   *  materialize/activate this host's copy. `force` runs the same pass after
   *  the initial load, when the revision has not changed yet. */
  async syncDesired(force = false, boot = false): Promise<void> {
    if (this.disabled || this.store.desiredCorrupt()) return
    if (this.reconciling) return this.reconciling
    this.reconciling = (async () => {
      const requested = force || this.reconcileRequested
      const changed = requested ? true : await this.store.reloadDesired()
      if (!changed) return
      this.reconcileRequested = false
      try {
        await this.marketplaceStore?.syncDesired()
        await this.reconcileDesired(boot)
      } catch (err) {
        this.reconcileRequested = true
        throw err
      }
    })().finally(() => {
      this.reconciling = null
    })
    return this.reconciling
  }

  private async reconcileDesired(boot: boolean): Promise<void> {
    const desired = this.store.getDesired()
    for (const record of this.store.list()) {
      if (desired.plugins[record.id]) continue
      this.commands.cancelPluginCommands(record.id, 'disabled')
      await this.pmV2.kill(record.id).catch((err) => log.warn(`[${record.id}] kill after desired removal: ${(err as Error).message}`))
      this.contributions.unregister(record.id)
      this.store.removeHostOnly(record.id)
    }
    for (const entry of Object.values(desired.plugins)) {
      await this.reconcileDesiredEntry(entry, boot)
    }
    await this.store.flush()
    this.refreshSnapshot()
    this.bus.emitSnapshot()
  }

  private async reconcileDesiredEntry(entry: DesiredPlugin, boot: boolean): Promise<void> {
    let record: AppPluginRecord | null = this.store.get(entry.id) ?? null
    if (!record || !this.recordMatchesDesired(record, entry)) {
      record = await this.materializeDesired(entry)
      if (!record) return
    }
    await this.applyDesiredFields(record, entry, boot)
  }

  private recordMatchesDesired(record: AppPluginRecord, entry: DesiredPlugin): boolean {
    if (!this.desiredSourceMatches(record.source, entry.source)) return false
    if (entry.version.kind === 'linked') {
      // A linked source is live, but its desired manifest hash changes when an
      // install lands a new version; the other host must re-read it.
      return !entry.version.manifestHash || record.manifestHash === entry.version.manifestHash
    }
    if (entry.version.kind === 'pinned') {
      if (record.installedVersion !== entry.version.version) return false
      if (entry.version.manifestHash && record.manifestHash !== entry.version.manifestHash) return false
      if (entry.version.commit
        && record.source.type === 'marketplace'
        && record.source.commit !== entry.version.commit) return false
    }
    return true
  }

  private desiredSourceMatches(recordSource: AppPluginRecord['source'], desired: DesiredSource): boolean {
    if (desired.type === 'builtin') {
      return recordSource.type === 'marketplace'
        && recordSource.marketplaceId === BUILTIN_MARKETPLACE_ID
        && recordSource.pluginName === desired.pluginName
    }
    if (desired.type === 'marketplace') {
      return recordSource.type === 'marketplace'
        && recordSource.marketplaceId === desired.marketplaceId
        && recordSource.pluginName === desired.pluginName
    }
    if (recordSource.type !== 'local') return false
    if ((recordSource.sourceDir ?? recordSource.path) !== desired.path) return false
    if (desired.mode === 'linked') return recordSource.mode === 'dev-linked'
    // A store desire accepts an existing store copy or a legacy in-place
    // record; a dev-linked record for a store desire must be recopied.
    return recordSource.mode !== 'dev-linked'
  }

  private toInstallSource(entry: DesiredPlugin): InstallSource {
    if (entry.source.type === 'local') return { type: 'local', path: entry.source.path }
    if (entry.source.type === 'builtin') {
      return { type: 'marketplace', marketplaceId: BUILTIN_MARKETPLACE_ID, pluginName: entry.source.pluginName }
    }
    return {
      type: 'marketplace',
      marketplaceId: entry.source.marketplaceId,
      pluginName: entry.source.pluginName,
    }
  }

  private async materializeDesired(entry: DesiredPlugin): Promise<AppPluginRecord | null> {
    if (entry.source.type === 'marketplace' && this.marketplaceStore) {
      const desiredMarketplace = this.store.getDesired().marketplaces[entry.source.marketplaceId]
      const local = this.marketplaceStore.get(entry.source.marketplaceId)
      if (desiredMarketplace) {
        try {
          await this.marketplaceStore.ensureForInstall(
            desiredMarketplace,
            entry.version.kind === 'pinned' ? entry.version.commit : undefined,
          )
        } catch (err) {
          return this.materializationError(entry, err as Error, undefined)
        }
      } else if (!local) {
        return this.materializationError(
          entry,
          new Error(`marketplace ${entry.source.marketplaceId} is not materialized on this host`),
          undefined,
        )
      }
    }
    let resolved: { dir: string; sourceBase: PluginSourceBase }
    try {
      resolved = await this.resolveInstallSource(this.toInstallSource(entry))
    } catch (err) {
      return this.materializationError(entry, err as Error, undefined)
    }
    const { dir, sourceBase } = resolved
    let loaded: Awaited<ReturnType<typeof loadManifest>>
    try {
      loaded = await loadManifest(dir, { hostVersion: this.hostVersion, hostNodeMajor: this.hostNodeMajor })
    } catch (err) {
      return this.materializationError(entry, err as Error, dir)
    }
    const { manifest, hash, validation } = loaded
    if (!validation.ok) {
      const err = new Error(`manifest invalid: ${validation.errors.join('; ')}`)
      return this.materializationError(entry, err, dir, manifest, hash)
    }
    if (entry.version.kind === 'pinned') {
      if (manifest.version !== entry.version.version) {
        return this.materializationError(
          entry,
          new Error(`desired version ${entry.version.version} is not available at the source (found ${manifest.version})`),
          dir,
          manifest,
          hash,
        )
      }
      if (entry.version.manifestHash && hash !== entry.version.manifestHash) {
        return this.materializationError(
          entry,
          new Error('the source manifest does not match the desired content hash'),
          dir,
          manifest,
          hash,
        )
      }
    }
    const wantStore = entry.source.type === 'local'
      ? entry.source.mode === 'store'
      : entry.source.type === 'marketplace' && entry.source.marketplaceId !== BUILTIN_MARKETPLACE_ID
    let landed: { dir: string; mode: PluginSourceMode }
    try {
      landed = await this.landFiles(manifest.id, manifest.version, dir, wantStore, hash)
    } catch (err) {
      return this.materializationError(
        entry,
        new Error(`could not land plugin files: ${(err as Error).message}`),
        dir,
        manifest,
        hash,
      )
    }
    // Gate even when the shared pendingConsent is missing (e.g. migration):
    // the grants must cover what this manifest declares before activation.
    const needsConsent = entry.pendingConsent !== undefined
      || diffPermissions(entry.grantedPermissions, validation.permissions).isEscalation
    const record: AppPluginRecord = {
      id: manifest.id,
      installedVersion: manifest.version,
      enabled: entry.enabled,
      source: this.recordSource(sourceBase, landed, dir, entry.addedAt),
      manifestHash: hash,
      manifest,
      grantedPermissions: entry.grantedPermissions,
      runtimeState: needsConsent ? 'permission-required' : entry.enabled ? 'inactive' : 'disabled',
      ...(needsConsent ? { lastError: 'new version requires additional permissions' } : {}),
    }
    // A linked source's manifest hash is part of the desired content signal;
    // publishing it from the materialization stops every later sync from
    // re-reading an unchanged directory. Pinned versions keep their shared
    // pin and only this host's pointer moves.
    if (entry.version.kind === 'linked') this.store.upsert(record)
    else this.store.upsertHost(record)
    log.info(`materialized ${record.id}@${record.installedVersion} on the ${this.store.host} host`)
    return record
  }

  private recordSource(
    sourceBase: PluginSourceBase,
    landed: { dir: string; mode: PluginSourceMode },
    sourceDir: string,
    addedAt: number,
  ): AppPluginRecord['source'] {
    if (sourceBase.type === 'marketplace') {
      return {
        type: 'marketplace',
        marketplaceId: sourceBase.marketplaceId,
        pluginName: sourceBase.pluginName,
        path: landed.dir,
        mode: landed.mode,
        sourceDir,
        ...(sourceBase.commit ? { commit: sourceBase.commit } : {}),
        addedAt: addedAt || Date.now(),
      }
    }
    return {
      type: 'local',
      path: landed.dir,
      mode: landed.mode,
      sourceDir,
      addedAt: addedAt || Date.now(),
    }
  }

  private materializationError(
    entry: DesiredPlugin,
    err: Error,
    dir: string | undefined,
    manifest?: unknown,
    hash?: string,
  ): AppPluginRecord {
    const path = dir ?? (entry.source.type === 'local' ? entry.source.path : '')
    const source: AppPluginRecord['source'] = entry.source.type === 'builtin'
      ? { type: 'marketplace', marketplaceId: BUILTIN_MARKETPLACE_ID, pluginName: entry.source.pluginName, path, mode: 'legacy', addedAt: entry.addedAt }
      : entry.source.type === 'marketplace'
        ? { type: 'marketplace', marketplaceId: entry.source.marketplaceId, pluginName: entry.source.pluginName, path, mode: 'legacy', addedAt: entry.addedAt }
        : { type: 'local', path, mode: 'legacy', addedAt: entry.addedAt }
    const record: AppPluginRecord = {
      id: entry.id,
      installedVersion: (manifest as { version?: string } | undefined)?.version ?? '',
      enabled: entry.enabled,
      source,
      manifestHash: hash ?? '',
      manifest: manifest ?? null,
      grantedPermissions: entry.grantedPermissions,
      runtimeState: manifest ? 'incompatible' : 'corrupted',
      lastError: err.message,
    }
    this.store.upsertHost(record)
    log.warn(`[${entry.id}] desired materialization failed: ${err.message}`)
    return record
  }

  private async applyDesiredFields(record: AppPluginRecord, entry: DesiredPlugin, boot = false): Promise<void> {
    let next: AppPluginRecord = {
      ...record,
      enabled: entry.enabled,
      grantedPermissions: entry.grantedPermissions,
    }
    const pending = entry.pendingConsent !== undefined
    if (pending && next.runtimeState !== 'permission-required') {
      next = { ...next, runtimeState: 'permission-required', lastError: 'new version requires additional permissions' }
    } else if (!pending && next.runtimeState === 'permission-required') {
      // Only clear the gate when the shared grant now covers the manifest.
      const stillEscalated = diffPermissions(next.grantedPermissions, this.declaredPermissions(next)).isEscalation
      if (!stillEscalated) {
        next = this.transition(
          { ...next, lastError: undefined },
          entry.enabled ? 'inactive' : 'disabled',
          undefined,
        )
      }
    }
    if (entry.enabled) {
      if (next.runtimeState === 'disabled') next = this.transition(next, 'inactive', undefined)
      this.pmV2.refreshGrants(entry.id, entry.grantedPermissions)
      this.maybeRegisterContributions(next)
      const manifest = next.manifest as PluginManifest | undefined
      if (!boot && !this.safeMode && next.runtimeState === 'inactive' && manifest?.activationEvents?.includes('onStartup')) {
        try {
          await this.activateRuntime(next)
        } catch (err) {
          log.warn(`[${entry.id}] onStartup activation after desired sync failed: ${(err as Error).message}`)
        }
      }
    } else if (next.runtimeState !== 'disabled') {
      this.commands.cancelPluginCommands(entry.id, 'disabled')
      await this.deactivateRuntime(entry.id, 'disable')
      this.contributions.unregister(entry.id)
      next = this.transition(next, 'disabled', undefined)
    }
    this.store.upsertHost(next)
    this.broadcastChanged(next)
  }
}
