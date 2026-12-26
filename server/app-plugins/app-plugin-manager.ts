// AppPluginManager — the single orchestration entry point for App Plugins.
//
// Coordinates the store (persistence), manifest-loader (validation),
// contribution-registry (static UI surface), and event-bus (WS broadcast).
// It does NOT duplicate SessionManager's responsibilities and does NOT talk
// to the SDK.
//
// Stage B1 scope: the static state machine — initialize / list / install /
// enable / disable / uninstall — plus WS snapshot+state+contributions
// broadcast. Command execution (subprocess + Host API), configuration,
// storage, and secrets are Stage B2; their methods are present but stubbed
// so the REST surface compiles and the management UI can land against a
// stable shape.

import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { createLogger } from '../log.js'
import { HttpError } from '../errors.js'
import { acquireFileWriteLease, type FileWriteLease } from '../file-lease.js'
import { AppPluginStore } from './app-plugin-store.js'
import { PluginStore } from './plugin-store.js'
import { OperationQueue } from './operation-queue.js'
import { appPluginHostRoot } from './host-paths.js'
import { collectAppPluginArtifacts, type ArtifactGcOptions, type ArtifactGcResult } from './artifact-gc.js'
import { BUNDLED_PLUGIN_IDS, BUILTIN_MARKETPLACE_ID } from './builtin-marketplace.js'
import { ContributionRegistry } from './contribution-registry.js'
import type { ContributionRegistry as SessionContributionRegistry } from '../session-contributions/registry.js'
import { AppPluginEventBus, type AppPluginBroadcaster } from './event-bus.js'
import { loadManifest, resolvePluginDir } from './manifest-loader.js'
import { AppPluginMarketplaceStore } from './marketplace-store.js'
import { pluginDirInClone } from './marketplace-parser.js'
import { InProcessRuntimePool } from './runtime-v2/pool.js'
import { PluginRuntimeError } from './runtime-v2/types.js'
import { ConfigurationStore } from './configuration-store.js'
import { memoryProviderRegistry, type MemoryProviderRegistry } from '../memory-providers/registry.js'
import { diffPermissions, normalisePermissions, type NormalisedPermission, type PermissionSpec } from '../../shared/app-plugins/permissions.js'
import { canTransition, EPHEMERAL_RUNTIME_STATES, type AppPluginClientInfo, type AppPluginRecord, type PluginRuntimeState, type PluginSourceMode, type PluginSourceBase } from '../../shared/app-plugins/runtime-state.js'
import type { DesiredPlugin, DesiredSource } from '../../shared/app-plugins/desired.js'
import { isPathInside } from '../../shared/app-plugins/path-security.js'
import type { PluginManifest } from '../../shared/app-plugins/manifest.js'
import type { ResolvedPluginContributions, PluginSessionSettingsContribution } from '../../shared/app-plugins/contributions.js'
import type { PluginCommandContext, SessionCommandContext } from '../../shared/app-plugins/command-context.js'
import {
  effectivePluginSessionSettings,
  type PluginSessionSettingValue,
} from '../../shared/app-plugins/session-settings.js'
import type { PluginCommandResult, PluginCommandErrorCode } from '../../shared/app-plugins/command-result.js'
import type { MentionsCandidatesParams, MentionsResolveParams } from '../../shared/app-plugins/rpc-protocol.js'
import type { PluginMentionSourceContribution } from '../../shared/app-plugins/mention-sources.js'
import type { PluginMentionHost } from '../plugin-mentions.js'
import type { SessionManager } from '../session-manager.js'
import type { ManagedMcpRegistry } from '../mcp/managed-registry.js'
import type { ConnectorAccountRegistry } from '../connector-accounts/registry.js'
import { SessionBadgeRegistry } from './session-badges.js'
import { AppPluginMediaHub, type PanelMediaSend } from './media-hub.js'

const log = createLogger('app-plugins')

/** Bundled plugins installed by default. The marker file records which ids
 *  have had their one install pass, so uninstall is a durable user decision
 *  (a handled plugin is NOT reinstalled), while an id added to this list in a
 *  later release still gets its first pass on an existing install. */
const DEFAULT_INSTALLED_BUNDLED = [
  { id: 'claude-plugins.claude-react-web', pluginName: 'claude-plugins' },
  { id: 'memory.claude-react-web', pluginName: 'memory' },
] as const
const DEFAULTS_MARKER = 'default-installed.json'
/** A marker written before the marker tracked ids covered exactly these. */
const LEGACY_MARKER_IDS = ['claude-adoption.claude-react-web'] as const
/** Bundled plugins removed from the app. Their installed record points at
 *  the shipped directory, which no longer exists, so it is dropped on boot
 *  instead of surfacing as a corrupted entry in the Plugin Center. */
const RETIRED_BUNDLED_PLUGIN_IDS = new Set([
  'git-panel.claude-react-web',
  'claude-adoption.claude-react-web',
  'claude-memory.claude-react-web',
])

export interface AppPluginManagerOptions {
  store: AppPluginStore
  stateDir: string
  hostVersion: string
  hostNodeMajor: number
  /** SessionManager — passed to host adapters (sessions/git/workspace). */
  sm: SessionManager
  /** Whether the host is Windows (path-security + spawn). Defaults to
   *  process.platform check. */
  isWindows?: boolean
  /** When true, the manager loads but refuses to activate any plugin
   *  (CLI --safe-mode). Static contributions still register. */
  safeMode?: boolean
  /** When true, the whole subsystem is off (CLI --disable-app-plugins):
   *  initialize is a no-op, list() is empty. */
  disabled?: boolean
  /** Marketplace store — required to resolve `marketplace` install sources
   *  (the plugin dir lives inside a cloned marketplace repo) and to find
   *  plugins by marketplace on refresh/remove. Optional so tests/local-dir
   *  use work without it. */
  marketplaceStore?: AppPluginMarketplaceStore
  /** Process-wide session-contribution registry the service halves register
   *  into. Defaults to the process-wide instance when omitted. */
  sessionContributions?: SessionContributionRegistry
  /** Host-managed MCP registry backing `ctx.mcpServers` for connector plugins. */
  managedMcpRegistry?: ManagedMcpRegistry
  /** Host connector-account registry fed by connector plugins' registrations. */
  connectorAccounts?: ConnectorAccountRegistry
  /** Memory-provider registry backing `ctx.memoryProvider` and the shadowed
   *  diagnostics. Defaults to the process-wide instance when omitted. */
  memoryProviders?: MemoryProviderRegistry
  /** Non-interactive vendor CLI command timeout (default 30 s). */
  cliCommandTimeoutMs?: number
  /** Pinned upstream skill download configuration. */
  upstreamSkillUrls?: readonly string[]
  upstreamSkillTimeoutMs?: number
  /** How long a plugin operation waits for another process's package lock. */
  operationLockWaitMs?: number
}

export type InstallSource =
  | { type: 'local'; path: string }
  | { type: 'marketplace'; marketplaceId: string; pluginName: string }

export interface InstallOptions {
  /** Copy the plugin into the store instead of linking the source directory.
   *  Default: third-party marketplace installs copy (their source is a clone
   *  that may be deleted at any time); local installs and the built-in
   *  marketplace link, which is what a developer editing a plugin wants
   *  (HMR). Pass `true` to force a copy, `false` to force a link. */
  store?: boolean
}

/** Read-only result of inspecting an install source. `ok` gates install: a
 *  source whose manifest fails validation must never be installed. */
export interface PluginInspection {
  ok: boolean
  errors: string[]
  warnings: string[]
  /** Realpath of the plugin directory, when it resolved. */
  dir?: string
  manifest?: PluginManifest
  /** Normalised permission list the user is being asked to trust. */
  permissions: NormalisedPermission[]
  /** Present when a plugin with the same id is already installed — the UI
   *  warns that installing again updates/replaces it. */
  existing?: { version: string; enabled: boolean; runtimeState: string }
}

export interface InstallResult {
  id: string
  version: string
  /** Fresh installs capture consent by the install call itself; this is
   *  always false on first install. An update that broadens permissions
   *  sets this true and leaves the new version disabled. */
  permissionRequired: boolean
}

export class AppPluginManager implements AppPluginBroadcaster {
  private readonly store: AppPluginStore
  private readonly stateDir: string
  private readonly hostVersion: string
  private readonly hostNodeMajor: number
  private readonly isWindows: boolean
  private readonly safeMode: boolean
  private readonly operations = new OperationQueue()
  private readonly operationLockWaitMs: number
  readonly disabled: boolean
  private readonly sm: SessionManager
  private readonly memoryProviders: MemoryProviderRegistry
  private readonly marketplaceStore?: AppPluginMarketplaceStore
  private readonly pluginStore: PluginStore
  private readonly contributions = new ContributionRegistry()
  private readonly bus = new AppPluginEventBus()
  /** Session badge runtime state pushed by plugin service halves. */
  private readonly sessionBadges = new SessionBadgeRegistry()
  /** Binary panel-media fan-out hub (`ctx.panelMedia` → subscribed WS/port
   *  connections). Per (pluginId, panelId, sessionId); no history. */
  private readonly mediaHub = new AppPluginMediaHub()
  /** The only runtime left after v1 retirement: in-process service modules
   *  (manifest v2 with `runtime.service`). Client-only v2 manifests have no
   *  server runtime. */
  private readonly pmV2: InProcessRuntimePool
  /** In-flight commands keyed by invocationId, for cancel-on-session-cleared
   *  and cancel-on-disable. Carries pluginId so cancellation can be scoped
   *  to the plugin being torn down (not every plugin's commands). */
  private readonly inFlight = new Map<string, { pluginId: string; sessionId?: string; controller: AbortController; proc?: { cancelCommand: (invocationId: string) => void }; cancelCode?: PluginCommandErrorCode }>()
  /** Per-plugin ConfigurationStore cache (created lazily on first access). */
  private readonly configStores = new Map<string, ConfigurationStore>()

  constructor(opts: AppPluginManagerOptions) {
    this.store = opts.store
    this.stateDir = opts.stateDir
    this.hostVersion = opts.hostVersion
    this.hostNodeMajor = opts.hostNodeMajor
    this.isWindows = opts.isWindows ?? (typeof process !== 'undefined' && process.platform === 'win32')
    this.safeMode = !!opts.safeMode
    this.disabled = !!opts.disabled
    this.operationLockWaitMs = opts.operationLockWaitMs ?? 30_000
    this.sm = opts.sm
    this.memoryProviders = opts.memoryProviders ?? memoryProviderRegistry
    this.marketplaceStore = opts.marketplaceStore
    this.pluginStore = new PluginStore(this.stateDir)
    this.pmV2 = new InProcessRuntimePool({
      stateDir: this.stateDir,
      host: this.store.host,
      sm: opts.sm,
      sessionContributions: opts.sessionContributions,
      memoryProviders: this.memoryProviders,
      managedMcpRegistry: opts.managedMcpRegistry,
      connectorAccounts: opts.connectorAccounts,
      sessionBadges: this.sessionBadges,
      cliCommandTimeoutMs: opts.cliCommandTimeoutMs,
      upstreamSkillUrls: opts.upstreamSkillUrls,
      upstreamSkillTimeoutMs: opts.upstreamSkillTimeoutMs,
      onActivated: (pluginId) => {
        this.markActive(pluginId)
        const refresh = (this.sm as { refreshToolServers?: (reason: string) => Promise<void> }).refreshToolServers
        if (refresh) {
          void refresh.call(this.sm, 'plugin-activate').catch((err) =>
            log.warn(`tool server refresh failed: ${(err as Error).message}`),
          )
        }
      },
      onActivateError: (pluginId, err) => this.handleActivateError(pluginId, err),
      onWidgetEvent: (pluginId, widgetId, payload) => this.bus.emitPluginEvent(pluginId, widgetId, payload),
      onPanelState: (pluginId, panelId, sessionId, revision, state) =>
        this.bus.emitPanelState(pluginId, panelId, sessionId, revision, state),
      onPanelMedia: (pluginId, panelId, sessionId, frame) =>
        this.mediaHub.publish(pluginId, panelId, sessionId, frame),
    })
  }

  /** A record has a server runtime iff its manifest declares a service entry.
   *  v1 manifests never load (validation rejects them), so no version check
   *  is needed here. */
  private isRuntimeV2(record: AppPluginRecord): boolean {
    const manifest = record.manifest as PluginManifest | undefined
    return !!manifest?.runtime?.service
  }

  /** Activation failure in the in-process runtime is a HOST-LOCAL condition.
   *  Keep the shared `enabled` intent untouched (a crash on the web host must
   *  not disable the plugin on the desktop host); quarantine it locally so
   *  commands stop and the settings page can offer Retry / global Disable. */
  private handleActivateError(pluginId: string, err: Error): void {
    const record = this.store.get(pluginId)
    if (!record || !record.enabled) return
    if (record.runtimeState === 'quarantined') return
    const next: AppPluginRecord = {
      ...record,
      runtimeState: 'quarantined',
      lastError: err.message,
    }
    this.store.upsertHost(next)
    void this.store.flush().catch((e) => log.warn(`activate-error flush: ${(e as Error).message}`))
    this.contributions.unregister(pluginId)
    this.refreshSnapshot()
    this.broadcastChanged(next)
    log.warn(`[${pluginId}] activation failed, quarantined on this host: ${err.message}`)
  }

  /** Activate the in-process runtime for this record (no-op for client-only). */
  private async activateRuntime(record: AppPluginRecord): Promise<void> {
    if (!this.isRuntimeV2(record)) return
    const current = this.store.get(record.id) ?? record
    if (current.runtimeState !== 'activating' && canTransition(current.runtimeState, 'activating')) {
      const activating = this.transition({ ...current }, 'activating')
      this.store.upsertHost(activating)
      this.broadcastChanged(activating)
    }
    await this.pmV2.ensureActive(current)
  }

  /** Tear the in-process runtime down for this id. */
  private async deactivateRuntime(id: string, reason: 'disable' | 'uninstall' | 'shutdown' | 'reload'): Promise<void> {
    await this.pmV2.deactivate(id, reason).catch((err) => log.warn(`[${id}] deactivate v2: ${(err as Error).message}`))
    if (reason !== 'shutdown') {
      const refresh = (this.sm as { refreshToolServers?: (reason: string) => Promise<void> }).refreshToolServers
      if (refresh) {
        void refresh.call(this.sm, `plugin-${reason}`).catch((err) =>
          log.warn(`tool server refresh failed: ${(err as Error).message}`),
        )
      }
    }
  }

  /** Transition a plugin inactive → active after its subprocess activated.
   *  No-op if the plugin was disabled/uninstalled in the meantime. */
  private markActive(pluginId: string): void {
    const record = this.store.get(pluginId)
    if (!record || !record.enabled) return
    if (record.runtimeState === 'active') return
    if (!canTransition(record.runtimeState, 'active')) return
    const next = this.transition({ ...record }, 'active', undefined)
    this.store.upsertHost(next)
    void this.store.flush().catch((err) => log.warn(`markActive flush: ${(err as Error).message}`))
    this.refreshSnapshot()
    this.broadcastChanged(next)
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  /** Load the registry and re-validate every record against its on-disk
   *  manifest. Records whose manifest vanished or no longer validates
   *  transition to `corrupted`/`incompatible`; enabled+compatible plugins
   *  get their static contributions registered (no subprocess in B1). */
  async initialize(): Promise<void> {
    if (this.disabled) return
    await this.store.load()
    if (this.store.desiredCorrupt()) {
      log.warn('app plugin desired state is corrupt; plugin management is read-only until it is fixed')
      this.refreshSnapshot()
      return
    }
    // Materialize plugins the other host selected (first desktop boot) and
    // drop this host's records that are no longer desired.
    await this.syncDesired(true, true)
    const records = this.store.list()
    let dirty = false
    for (const record of records) {
      // A bundled plugin the app no longer ships: drop the record rather
      // than revalidating a source directory that is gone.
      if (RETIRED_BUNDLED_PLUGIN_IDS.has(record.id)) {
        this.store.remove(record.id)
        dirty = true
        log.info(`retired removed bundled plugin ${record.id}`)
        continue
      }
      // No subprocess survives a restart: clamp ephemeral persisted states
      // (live-process states + crashed) back to `inactive`; the full
      // rationale — and why `quarantined` is excluded — lives on
      // EPHEMERAL_RUNTIME_STATES in runtime-state.ts.
      let r = record
      if (r.enabled && EPHEMERAL_RUNTIME_STATES.has(r.runtimeState)) {
        r = this.transition({ ...r }, 'inactive', undefined)
      }
      r = await this.revalidateRecord(r)
      if (r !== record) {
        // Revalidation is a host-local fact; it must not rewrite desired.
        this.store.upsertHost(r)
        dirty = true
      }
      this.maybeRegisterContributions(r)
    }
    if (dirty) await this.store.flush()
    await this.installDefaultBundledPlugins()
    this.refreshSnapshot()
    log.info(`initialized with ${this.store.list().length} app plugin(s)${this.safeMode ? ' (safe mode)' : ''}`)
    await this.activateStartupPlugins()
  }

// ── Desired-state reconciliation ─────────────────────────────────

  private reconciling: Promise<void> | null = null
  /** A host-side write failed after desired was updated; force a reconcile
   *  even when the desired revision is already in this store's cache. */
  private reconcileRequested = false

  /** Poll/entry point: adopt desired changes written by the other host and
   *  materialize/activate this host's copy. `force` runs the same pass after
   *  the initial load, when the revision has not changed yet. */
  async syncDesired(force = false, boot = false): Promise<void> {
    return this.runHostOperation(() => this.syncDesiredInternal(force, boot))
  }

  private async syncDesiredInternal(force = false, boot = false): Promise<void> {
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
      this.cancelPluginCommands(record.id, 'disabled')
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
      this.cancelPluginCommands(entry.id, 'disabled')
      await this.deactivateRuntime(entry.id, 'disable')
      this.contributions.unregister(entry.id)
      next = this.transition(next, 'disabled', undefined)
    }
    this.store.upsertHost(next)
    this.broadcastChanged(next)
  }
  /** One install pass per default bundled plugin. An id is recorded in the
   *  marker once handled (installed now, or already present), so a later
   *  uninstall sticks; an id that could not be resolved is retried next boot. */
  private async installDefaultBundledPlugins(): Promise<void> {
    if (!this.marketplaceStore || this.safeMode) return
    const marker = resolvePath(this.stateDir, 'app-plugins', DEFAULTS_MARKER)
    const desiredHandled = this.store.getDesired().defaultsHandled
    const handled = new Set<string>(desiredHandled)
    if (handled.size === 0) {
      // Migration/backward compatibility: the pre-split marker is the only
      // record of handled ids until desired.defaultsHandled is written.
      try {
        const parsed = JSON.parse(await fs.readFile(marker, 'utf8')) as { ids?: unknown }
        const ids = Array.isArray(parsed.ids) ? parsed.ids.filter((id): id is string => typeof id === 'string') : [...LEGACY_MARKER_IDS]
        for (const id of ids) handled.add(id)
      } catch (err) {
        // Absent = first boot. Present but unreadable = legacy semantics.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') for (const id of LEGACY_MARKER_IDS) handled.add(id)
      }
    }
    const before = handled.size
    for (const entry of DEFAULT_INSTALLED_BUNDLED) {
      if (handled.has(entry.id)) continue
      if (this.store.getDesired().plugins[entry.id] || this.store.get(entry.id)) {
        handled.add(entry.id)
        continue
      }
      const marketplace = this.marketplaceStore.get(BUILTIN_MARKETPLACE_ID)
      if (!marketplace?.manifest.plugins.some((p) => p.name === entry.pluginName)) continue
      try {
        await this.install({
          type: 'marketplace',
          marketplaceId: BUILTIN_MARKETPLACE_ID,
          pluginName: entry.pluginName,
        })
        await this.enable(entry.id)
        handled.add(entry.id)
        log.info(`installed default bundled plugin ${entry.id}`)
      } catch (err) {
        log.warn(`default bundled plugin ${entry.id} install failed: ${(err as Error).message}`)
      }
    }
    if (handled.size === before) return
    await this.store.setDefaultsHandled([...handled])
    // Mirror for an older host during a rolling upgrade; desired.defaultsHandled is authoritative.
    try {
      await fs.mkdir(resolvePath(this.stateDir, 'app-plugins'), { recursive: true })
      await fs.writeFile(marker, `${JSON.stringify({ at: Date.now(), ids: [...handled].sort() })}\n`, 'utf8')
    } catch (err) {
      log.warn(`could not write default-plugin marker: ${(err as Error).message}`)
    }
  }

  /** Activate every enabled plugin that declares `onStartup` in its
   *  activationEvents, so background watchers start without a command being
   *  invoked. Called once at boot (end of initialize()) and from enable() for
   *  newly-enabled onStartup plugins. Gated on `runtimeState === 'inactive'`:
   *  quarantined, permission-required, incompatible, or corrupted records are
   *  skipped — a quarantined plugin (3 crashes in 5 min) stays down until the
   *  user intervenes. (A stale persisted `crashed` was already clamped to
   *  `inactive` earlier in initialize().) Failures are logged, never fatal
   *  — one bad plugin must not block boot or enable. */
  private async activateStartupPlugins(): Promise<void> {
    if (this.safeMode) return
    for (const record of this.store.list()) {
      if (!record.enabled) continue
      if (record.runtimeState !== 'inactive') continue
      const manifest = record.manifest as PluginManifest | undefined
      if (!manifest?.activationEvents?.includes('onStartup')) continue
      try {
        await this.activateRuntime(record)
        log.info(`[${record.id}] activated onStartup`)
      } catch (err) {
        log.warn(`[${record.id}] onStartup activation failed: ${(err as Error).message}`)
      }
    }
  }

  /** Re-validate a record's manifest from disk. Returns the same record
   *  reference when nothing changed (so initialize doesn't spurious-flush),
   *  or a new record with updated manifest/state. Missing dir / failed
   *  parse → `corrupted`; engines/manifestVersion mismatch → `incompatible`. */
  private async revalidateRecord(record: AppPluginRecord): Promise<AppPluginRecord> {
    let dir: string
    try {
      dir = await resolvePluginDir(record.source.path)
    } catch (err) {
      if (record.runtimeState === 'corrupted' && record.lastError === (err as Error).message) return record
      return this.transition({ ...record }, 'corrupted', (err as Error).message)
    }
    let loaded
    try {
      loaded = await loadManifest(dir, { hostVersion: this.hostVersion, hostNodeMajor: this.hostNodeMajor })
    } catch (err) {
      if (record.runtimeState === 'corrupted' && record.lastError === (err as Error).message) return record
      return this.transition({ ...record }, 'corrupted', (err as Error).message)
    }
    const { manifest, hash, validation } = loaded
    const manifestChanged = hash !== record.manifestHash
    const pathChanged = dir !== record.source.path

    if (!validation.ok) {
      const msg = `manifest invalid: ${validation.errors.join('; ')}`
      if (!manifestChanged && record.runtimeState === 'incompatible' && record.lastError === msg) return record
      return this.transition({ ...record, manifest, manifestHash: hash, source: { ...record.source, path: dir } }, 'incompatible', msg)
    }
    // Compatible. Always re-check the grant against the manifest: a record
    // can carry ungranted permissions after migration, a hand edit, or a
    // manifest change pulled through a marketplace refresh. An escalation →
    // permission-required (even while disabled, so enable() stays gated);
    // a grant that now covers the manifest clears the gate.
    const escalation = diffPermissions(record.grantedPermissions, validation.permissions)
    if (escalation.isEscalation) {
      const msg = 'new version requires additional permissions'
      if (record.runtimeState === 'permission-required' && record.lastError === msg) return record
      return this.transition(
        { ...record, manifest, manifestHash: hash, source: { ...record.source, path: dir } },
        'permission-required',
        msg,
      )
    }
    // Compatible and consented. Clear incompatible/corrupted/permission-
    // required if previously set; otherwise only mutate if the manifest or
    // path actually changed.
    const wasBad = record.runtimeState === 'incompatible'
      || record.runtimeState === 'corrupted'
      || record.runtimeState === 'permission-required'
    if (!manifestChanged && !pathChanged && !wasBad) return record
    return this.transition(
      { ...record, manifest, manifestHash: hash, source: { ...record.source, path: dir } },
      record.enabled ? 'inactive' : 'disabled',
      undefined,
    )
  }

  private maybeRegisterContributions(record: AppPluginRecord): void {
    if (!record.enabled) return
    if (record.runtimeState !== 'inactive' && record.runtimeState !== 'active' && record.runtimeState !== 'crashed' && record.runtimeState !== 'quarantined') return
    const resolved = this.resolveContributions(record)
    if (resolved) this.contributions.register(record.id, resolved)
  }

  private resolveContributions(record: AppPluginRecord): ResolvedPluginContributions | null {
    const loaded = record.manifest as PluginManifest | undefined
    if (!loaded) return null
    // Resolve contributions directly from the manifest's `contributes`
    // block — independent of the engines compatibility check, so an
    // incompatible plugin still shows what it WOULD contribute in the UI.
    return resolvePluginContributions(loaded.id, loaded.contributes ?? {}, this.isWindows)
  }

  // ── Public state machine ───────────────────────────────────────────

  list(): AppPluginClientInfo[] {
    if (this.disabled) return []
    return this.store.list().map((r) => this.toClientInfo(r))
  }

  get(id: string): AppPluginClientInfo | undefined {
    if (this.disabled) return undefined
    const r = this.store.get(id)
    return r ? this.toClientInfo(r) : undefined
  }

  /** Raw record (server-internal — used by the asset route to resolve the
   *  plugin's install dir). */
  getRecord(id: string): AppPluginRecord | undefined {
    if (this.disabled) return undefined
    return this.store.get(id)
  }

  /** Manifest-declared session-settings sections for one enabled plugin, or
   *  null when the plugin is unknown/disabled or declares none. Used by
   *  SessionManager to validate plugin-settings writes. */
  getSessionSettingsContributions(pluginId: string): readonly PluginSessionSettingsContribution[] | null {
    const record = this.getRecord(pluginId)
    if (!record || !record.enabled) return null
    if (this.memoryProviderSettingsSuppressed(record)) return null
    const sections = this.resolveContributions(record)?.sessionSettings ?? []
    return sections.length > 0 ? sections : null
  }

  /** A plugin that contributes a memory provider owns session settings only
   *  while its provider is the single active (permission-allowed) one. A
   *  shadowed, revoked or not-yet-active provider's settings are hidden from
   *  Session Settings (editing them would have no effect). */
  private memoryProviderSettingsSuppressed(record: AppPluginRecord): boolean {
    const manifest = record.manifest as PluginManifest | undefined
    if (manifest?.contributes?.memoryProvider === undefined) return false
    const active = this.memoryProviders.active()
    if (!active || active.pluginId !== record.id) return true
    try {
      active.assertAllowed()
    } catch {
      return true
    }
    return false
  }

  /** Effective per-session settings for one plugin (schema defaults overlaid
   *  with the session's validated explicit overrides). Attached to
   *  SessionCommandContext so a plugin's session RPC sees its own settings. */
  getEffectiveSessionSettings(sessionId: string, pluginId: string): Record<string, PluginSessionSettingValue> {
    const sections = this.getSessionSettingsContributions(pluginId)
    if (!sections) return {}
    const explicit = this.sm.getPluginSettings(sessionId)?.[pluginId]
    return effectivePluginSessionSettings(sections, explicit)
  }

  /** Coarse session metadata for the client-safe session RPC bridge. Returns
   *  null for an unknown session or one without a cwd — both are unroutable
   *  (the plugin's trace/service state is keyed by a real workspace). */
  getSessionContext(sessionId: string): { provider: string; cwd: string; model?: string } | null {
    let info: ReturnType<SessionManager['get']>
    try {
      info = this.sm.get(sessionId)
    } catch {
      return null
    }
    if (!info?.cwd) return null
    return { provider: info.provider ?? 'unknown', cwd: info.cwd, ...(info.model ? { model: info.model } : {}) }
  }

  /** Inspect an install source without touching the store or the filesystem
   *  (beyond reading the manifest). The Add-plugin dialog uses this so the
   *  user sees what they are trusting before anything is installed. Errors are
   *  returned, not thrown, so a bad source still renders a useful preview. */
  async inspect(source: InstallSource): Promise<PluginInspection> {
    this.guardEnabled()
    let dir: string | undefined
    try {
      dir = (await this.resolveInstallSource(source)).dir
      const { manifest, validation } = await loadManifest(dir, {
        hostVersion: this.hostVersion,
        hostNodeMajor: this.hostNodeMajor,
      })
      const existing = this.store.get(manifest.id)
      return {
        ok: validation.ok,
        errors: validation.errors,
        warnings: validation.warnings,
        dir,
        manifest,
        permissions: validation.permissions,
        existing: existing
          ? {
              version: existing.installedVersion,
              enabled: existing.enabled,
              runtimeState: existing.runtimeState,
            }
          : undefined,
      }
    } catch (err) {
      return { ok: false, errors: [(err as Error).message], warnings: [], permissions: [], dir }
    }
  }

  async install(source: InstallSource, opts: InstallOptions = {}): Promise<InstallResult> {
    return this.runHostOperation(() => this.installInternal(source, opts))
  }

  /** Persist an install/update. If the host registry write fails, restore
   *  this host's previous pointer (the shared desired intent stays as the
   *  user asked; a later reconcile retries). */
  private async persistInstalled(record: AppPluginRecord, previous: AppPluginRecord | undefined): Promise<void> {
    try {
      this.store.upsert(record)
      await this.store.flush()
    } catch (err) {
      this.reconcileRequested = true
      if (previous) {
        this.store.upsertHost(previous)
        await this.store.flush().catch((e) => log.warn(`[${record.id}] rollback flush failed: ${(e as Error).message}`))
      } else {
        this.store.removeHostOnly(record.id)
        await this.store.flush().catch((e) => log.warn(`[${record.id}] rollback cleanup failed: ${(e as Error).message}`))
      }
      throw err
    }
  }

  private async installInternal(source: InstallSource, opts: InstallOptions = {}): Promise<InstallResult> {
    this.guardEnabled()
    // Resolve the on-disk plugin dir + the source record (without addedAt;
    // addedAt is filled per-branch below). `local` realpath-resolves a path
    // the caller supplied; `marketplace` looks up the cloned marketplace +
    // resolves the plugin's subdir within it.
    const { dir, sourceBase } = await this.resolveInstallSource(source)
    const { manifest, hash, validation } = await loadManifest(dir, {
      hostVersion: this.hostVersion,
      hostNodeMajor: this.hostNodeMajor,
    })
    if (!validation.ok) {
      throw new HttpError(400, `manifest invalid: ${validation.errors.join('; ')}`)
    }
    // Land the files. A marketplace install copies into the store so deleting
    // the clone later cannot break the plugin; a local install links by
    // default (a developer editing the folder wants HMR). The built-in
    // marketplace is the exception: its "clone" is the app's own bundled
    // plugins dir, which ships with each release — linking keeps an installed
    // translator on the version that came with the binary instead of freezing
    // an old store copy.
    const wantStore =
      opts.store ??
      (sourceBase.type === 'marketplace' && sourceBase.marketplaceId !== BUILTIN_MARKETPLACE_ID)
    const landed = await this.landFiles(manifest.id, manifest.version, dir, wantStore, hash)
    const sourceAt = (addedAt: number): AppPluginRecord['source'] =>
      sourceBase.type === 'local'
        ? { type: 'local', path: landed.dir, mode: landed.mode, sourceDir: dir, addedAt }
        : {
            type: 'marketplace',
            marketplaceId: sourceBase.marketplaceId,
            pluginName: sourceBase.pluginName,
            path: landed.dir,
            mode: landed.mode,
            sourceDir: dir,
            ...(sourceBase.commit ? { commit: sourceBase.commit } : {}),
            addedAt,
          }

    const existing = this.store.get(manifest.id)
    if (existing && existing.installedVersion === manifest.version) {
      // Same-version reinstall (e.g. the dir was edited without a version
      // bump, or the user re-ran install). Refresh the manifest/path WITHOUT
      // resetting enabled state or granted permissions — falling through to
      // the fresh-install path would silently disable the plugin and wipe
      // consent decisions. Preserve the existing source's provenance/type.
      const refreshed = await this.revalidateRecord({
        ...existing,
        source: sourceAt(existing.source.addedAt),
        manifest,
        manifestHash: hash,
      })
      await this.persistInstalled(refreshed, existing)
      this.maybeRegisterContributions(refreshed)
      this.refreshSnapshot()
      this.broadcastChanged(refreshed)
      return { id: manifest.id, version: manifest.version, permissionRequired: false }
    }
    if (existing && existing.installedVersion !== manifest.version) {
      // Update path: diff permissions. Escalation → permission-required,
      // new version NOT enabled. Route through transition() so the state
      // machine (and B2's deactivate-before-permission-required) stays the
      // single authority on runtimeState. Preserve the source's addedAt.
      const diff = diffPermissions(existing.grantedPermissions, validation.permissions)
      const base: AppPluginRecord = {
        ...existing,
        installedVersion: manifest.version,
        source: sourceAt(existing.source.addedAt),
        manifest,
        manifestHash: hash,
      }
      const record = diff.isEscalation
        ? this.transition(base, 'permission-required', 'new version requires additional permissions')
        : base
      await this.persistInstalled(record, existing)
      this.maybeRegisterContributions(record)
      this.refreshSnapshot()
      this.broadcastChanged(record)
      return { id: manifest.id, version: manifest.version, permissionRequired: diff.isEscalation }
    }

    // Fresh install in THIS host's registry. If the other host already made
    // the plugin desired, preserve its enabled/consent intent instead of
    // resetting the shared document; only this host's materialization is new.
    const desired = this.store.getDesired().plugins[manifest.id]
    const record: AppPluginRecord = {
      id: manifest.id,
      installedVersion: manifest.version,
      enabled: desired?.enabled ?? false,
      source: sourceAt(Date.now()),
      manifestHash: hash,
      manifest,
      grantedPermissions: desired?.grantedPermissions ?? validation.permissions,
      runtimeState: desired?.enabled ? 'inactive' : 'disabled',
    }
    this.store.upsert(record)
    await this.store.flush()
    this.refreshSnapshot()
    this.broadcastChanged(record)
    log.info(`installed ${manifest.id}@${manifest.version} from ${dir} (${landed.mode})`)
    return { id: manifest.id, version: manifest.version, permissionRequired: false }
  }

  /** Copy the plugin into the store, or leave it in place for a dev link. The
   *  copy is verified against the manifest hash we just validated, so an
   *  inspect→install window in which the source changes aborts BEFORE the
   *  previous version dir is replaced. */
  private async landFiles(
    id: string,
    version: string,
    sourceDir: string,
    wantStore: boolean,
    manifestHash: string,
  ): Promise<{ dir: string; mode: PluginSourceMode }> {
    if (!wantStore) return { dir: sourceDir, mode: 'dev-linked' }
    try {
      const staged = await this.pluginStore.stage({ id, version, sourceDir, expectManifestHash: manifestHash })
      return { dir: staged.dir, mode: 'store' }
    } catch (err) {
      const msg = (err as Error).message
      const status = msg.includes('changed since') ? 409 : 400
      throw new HttpError(status, `could not copy the plugin into the store: ${msg}`)
    }
  }

  /** Resolve an InstallSource to the on-disk plugin dir + a source record
   *  (without `addedAt`, which the install branches fill). */
  private async resolveInstallSource(source: InstallSource): Promise<{ dir: string; sourceBase: PluginSourceBase }> {
    if (source.type === 'local') {
      const dir = await resolvePluginDir(source.path)
      return { dir, sourceBase: { type: 'local', path: dir } }
    }
    // marketplace
    if (!this.marketplaceStore) throw new HttpError(400, 'marketplace install is not available (no marketplace store)')
    const mp = this.marketplaceStore.get(source.marketplaceId)
    if (!mp) throw new HttpError(404, `marketplace not found: ${source.marketplaceId}`)
    const entry = mp.manifest.plugins.find((p) => p.name === source.pluginName)
    if (!entry) throw new HttpError(404, `plugin '${source.pluginName}' not found in marketplace '${source.marketplaceId}'`)
    const dir = await resolvePluginDir(pluginDirInClone(mp.cloneDir, entry.dir, mp.subdir))
    // Defense against symlink escape: the marketplace clone is untrusted
    // (arbitrary GitHub repo, and git commits symlinks), so a plugin subdir
    // could be a symlink pointing outside the clone. resolvePluginDir
    // realpaths the target but doesn't re-check containment — do it here so
    // the plugin's manifest/code can't be loaded from an unintended path.
    const cloneReal = await fs.realpath(mp.cloneDir).catch(() => mp.cloneDir)
    if (!isPathInside(dir, cloneReal, { isWindows: this.isWindows })) {
      throw new HttpError(400, `marketplace plugin '${source.pluginName}' dir escapes the clone`)
    }
    return {
      dir,
      sourceBase: {
        type: 'marketplace',
        marketplaceId: source.marketplaceId,
        pluginName: source.pluginName,
        path: dir,
        ...(mp.lastSha ? { commit: mp.lastSha } : {}),
      },
    }
  }

  /** Re-validate a single plugin's manifest from disk + broadcast. Used by
   *  the marketplace refresh path (after a `gitPull` pulls new content into
   *  the clone, each installed plugin from that marketplace is re-validated
   *  so version/permission changes surface). */
  async revalidatePlugin(id: string): Promise<AppPluginClientInfo | undefined> {
    return this.runHostOperation(() => this.revalidatePluginInternal(id))
  }

  private async revalidatePluginInternal(id: string): Promise<AppPluginClientInfo | undefined> {
    this.guardEnabled()
    const record = this.requireRecord(id)
    const r = await this.revalidateRecord(record)
    if (r !== record) {
      this.store.upsertHost(r)
      await this.store.flush()
      this.maybeRegisterContributions(r)
    }
    this.refreshSnapshot()
    this.broadcastChanged(r)
    return this.toClientInfo(r)
  }

  /** List records installed from a given marketplace (for refresh/remove). */
  recordsForMarketplace(marketplaceId: string): AppPluginRecord[] {
    return this.store.list().filter((r) => r.source.type === 'marketplace' && r.source.marketplaceId === marketplaceId)
  }

  async enable(id: string): Promise<void> {
    return this.runHostOperation(() => this.enableInternal(id))
  }

  private async enableInternal(id: string): Promise<void> {
    this.guardEnabled()
    const record = this.requireRecord(id)
    if (record.enabled) return
    // Re-validate before flipping on — the dir may have changed since install.
    const revalidated = await this.revalidateRecord(record)
    if (revalidated.runtimeState === 'incompatible' || revalidated.runtimeState === 'corrupted') {
      this.store.upsertHost(revalidated)
      await this.store.flush()
      this.refreshSnapshot()
      this.broadcastChanged(revalidated)
      throw new HttpError(409, `cannot enable: ${revalidated.runtimeState} (${revalidated.lastError})`)
    }
    if (revalidated.runtimeState === 'permission-required') {
      throw new HttpError(409, 'new version requires re-consent; grant permissions first')
    }
    const next = this.transition({ ...revalidated, enabled: true }, 'inactive', undefined)
    this.store.upsert(next)
    await this.store.flush()
    this.maybeRegisterContributions(next)
    this.refreshSnapshot()
    this.broadcastChanged(next)
    log.info(`enabled ${id}`)
    // onStartup plugins activate immediately on enable (no command needed) so
    // background watchers start without user interaction. Fire-and-forget:
    // activation is async and must not block the enable HTTP response; failures
    // are logged, and ensureActive's own teardown-race handling covers disable
    // landing while activation is in flight.
    const manifest = next.manifest as PluginManifest | undefined
    if (manifest?.activationEvents?.includes('onStartup')) {
      void this.activateRuntime(next).catch((err) =>
        log.warn(`[${id}] onStartup activation after enable failed: ${(err as Error).message}`),
      )
    }
  }

  async disable(id: string): Promise<void> {
    return this.runHostOperation(() => this.disableInternal(id))
  }

  private async disableInternal(id: string): Promise<void> {
    this.guardEnabled()
    const record = this.requireRecord(id)
    if (!record.enabled) return
    // Teardown: stop accepting new commands (the state flip does that),
    // cancel in-flight commands for this plugin, deactivate the subprocess
    // (5s) then kill. In-flight command results are discarded as
    // CommandError('disabled').
    this.cancelPluginCommands(id, 'disabled')
    await this.deactivateRuntime(id, 'disable')
    const next = this.transition({ ...record, enabled: false }, 'disabled', undefined)
    this.store.upsert(next)
    await this.store.flush()
    this.contributions.unregister(id)
    this.bus.clearPluginEvents(id)
    this.refreshSnapshot()
    this.broadcastChanged(next)
    log.info(`disabled ${id}`)
  }

  async uninstall(id: string, opts: { deleteData?: boolean } = {}): Promise<void> {
    return this.runHostOperation(() => this.uninstallInternal(id, opts))
  }

  private async uninstallInternal(id: string, opts: { deleteData?: boolean } = {}): Promise<void> {
    this.guardEnabled()
    this.requireRecord(id)
    this.cancelPluginCommands(id, 'disabled')
    await this.pmV2.kill(id).catch((err) => log.warn(`[${id}] kill v2: ${(err as Error).message}`))
    this.contributions.unregister(id)
    this.bus.clearPluginEvents(id)
    this.store.remove(id)
    await this.store.flush()
    // Shared artifacts are immutable and may be the active version on the
    // other host; uninstall drops this host's pointer only. GC removes
    // unreferenced versions later.
    if (opts.deleteData) {
      await this.deletePluginData(id).catch((err) => log.warn(`failed to delete data for ${id}: ${(err as Error).message}`))
    }
    this.refreshSnapshot()
    // Emit a full snapshot (not a state-changed for the removed plugin) so
    // existing tabs evict the entry — a state-changed carrying a now-absent
    // plugin would leave a ghost (no `app-plugin-removed` frame in v1).
    this.bus.emitSnapshot()
    log.info(`uninstalled ${id}${opts.deleteData ? ' (data deleted)' : ''}`)
  }

  // ── Command execution (Stage B2) ───────────────────────────────────

  async executeCommand(req: { pluginId: string; commandId: string; context: PluginCommandContext }): Promise<PluginCommandResult> {
    const record = this.usableRecord(req.pluginId)

    // invocationId is ALWAYS server-generated — a client-supplied id could
    // collide across tabs and orphan an in-flight command's controller.
    const invocationId = randomUUID()
    const context = { ...req.context, invocationId } as PluginCommandContext
    if (context.source === 'session') {
      ;(context as SessionCommandContext).sessionSettings = this.getEffectiveSessionSettings(
        context.sessionId,
        req.pluginId,
      )
    }
    const sessionId = 'sessionId' in context ? (context as { sessionId?: string }).sessionId : undefined

    const controller = new AbortController()
    const entry: { pluginId: string; sessionId?: string; controller: AbortController; cancelCode?: PluginCommandErrorCode } = {
      pluginId: req.pluginId,
      sessionId,
      controller,
    }
    this.inFlight.set(invocationId, entry)

    // If the session is cleared mid-flight, cancel the command (the SDK
    // truncated the transcript; a late Popover would anchor to a dead msg).
    let clearedSub: { iterable: AsyncIterable<unknown>; unsubscribe: () => void } | null = null
    if (sessionId) {
      clearedSub = this.sm.subscribeSessionCleared(sessionId)
      if (clearedSub) {
        void (async () => {
          for await (const _ev of clearedSub!.iterable) {
            void _ev
            this.cancelInvocation(invocationId, 'session-cleared')
            clearedSub?.unsubscribe()
            clearedSub = null
            return
          }
        })()
      }
    }

    try {
      // In-process: the abort signal IS the cancel channel. v2 command ids are
      // authored as local slugs (`run`); the HTTP route carries the qualified
      // `<pluginId>.run` form — strip the prefix for the registration lookup.
      const runtime = await this.pmV2.ensureActive(record)
      const commandId = req.commandId.startsWith(`${record.id}.`)
        ? req.commandId.slice(record.id.length + 1)
        : req.commandId
      return await runtime.executeCommand(commandId, context, controller.signal)
    } catch (err) {
      // On any failure (timeout/cancel) abort the controller so the in-process
      // handler sees a cancelled signal and stops spending ai.request quota.
      controller.abort()
      throw this.mapCommandError(err, entry.cancelCode)
    } finally {
      this.inFlight.delete(invocationId)
      clearedSub?.unsubscribe()
      // The invocation settled (success OR failure) — the accepted-work quiesce
      // blocker it registered is gone. Re-evaluate a pending transcript rebuild
      // so an idle session whose only blocker was this command auto-fires promptly
      // instead of waiting for the next unrelated lifecycle event (spec §8.1,
      // Task 6 carried ruling). No-op when no rebuild is pending.
      if (sessionId) this.sm.schedulePendingRebuilds(sessionId)
    }
  }

  /** Whether an accepted (in-flight) command invocation is registered for a
   *  session. The SessionManager's quiesceEligible probe reads this (wired in
   *  bootstrap) so an ordered rebuild never quiesces over accepted plugin work
   *  (spec §8.1). Global commands (no sessionId) never block a specific session. */
  hasInFlightInvocation(sessionId: string): boolean {
    for (const entry of this.inFlight.values()) {
      if (entry.sessionId === sessionId) return true
    }
    return false
  }

  /** Abort an in-flight command and notify the child to stop. Used by
   *  session-cleared and disable/uninstall teardown. `code` is the typed
   *  error code the caller will see (vs the generic command-cancelled). */
  private cancelInvocation(invocationId: string, code: PluginCommandErrorCode): void {
    const entry = this.inFlight.get(invocationId)
    if (!entry) return
    entry.cancelCode = code
    entry.controller.abort()
    // The abort listener added in executeCommand forwards to proc.cancelCommand.
  }

  /** Cancel every in-flight command for a plugin (disable/uninstall). Scoped
   *  to the plugin being torn down — disabling plugin A must not cancel
   *  plugin B's running command. Records `code` so the caller sees a typed
   *  error instead of generic `command-cancelled`. */
  private cancelPluginCommands(pluginId: string, code: PluginCommandErrorCode): void {
    for (const [invocationId, entry] of this.inFlight) {
      if (entry.pluginId !== pluginId) continue
      entry.cancelCode = code
      entry.controller.abort()
      void invocationId
    }
  }

  private mapCommandError(err: unknown, overrideCode?: PluginCommandErrorCode): HttpError {
    const msg = err instanceof Error ? err.message : String(err)
    // A caller-supplied code (from cancelInvocation/cancelPluginCommands:
    // 'disabled' / 'session-cleared') wins over message-regex classification.
    let code: PluginCommandErrorCode = overrideCode ?? 'unknown'
    if (!overrideCode) {
      // Anchor to host-generated message prefixes so a benign error containing
      // "exited" (e.g. a plugin returning "user exited the flow") isn't
      // misclassified as a crash.
      if (err instanceof PluginRuntimeError) {
        if (err.code === 'timeout') code = 'command-timeout'
        else if (err.code === 'not-active' || err.code === 'no-activate') code = 'plugin-crashed'
        else if (/cancelled/.test(msg)) code = 'command-cancelled'
      } else if (/^rpc call .* timed out/.test(msg)) code = 'command-timeout'
      else if (/^rpc call .* cancelled/.test(msg)) code = 'command-cancelled'
      else if (/^plugin process exited/.test(msg) || /spawn|ENOENT/.test(msg)) code = 'plugin-crashed'
      else if (/^permission denied/.test(msg)) code = 'permission-denied'
    }
    return this.commandError(code, msg)
  }

  private commandError(code: PluginCommandErrorCode, message: string): HttpError {
    // 422 carries a typed PluginCommandError body (HttpError.body) the client
    // branches on by `code` — NOT a stringified JSON in `error`.
    return new HttpError(422, message, { error: { code, message } })
  }

  // ── Configuration (Stage B2) ───────────────────────────────────────

  private configStoreFor(id: string): ConfigurationStore {
    let s = this.configStores.get(id)
    if (!s) {
      s = new ConfigurationStore(id, resolvePath(this.stateDir, 'app-plugins', 'data', id))
      this.configStores.set(id, s)
    }
    return s
  }

  async getConfiguration(id: string): Promise<Record<string, unknown>> {
    this.guardEnabled()
    const record = this.requireRecord(id)
    const props = this.resolveContributions(record)?.configuration.properties ?? []
    return this.configStoreFor(id).get(props)
  }

  async putConfiguration(id: string, values: Record<string, unknown>): Promise<void> {
    return this.runHostOperation(() => this.putConfigurationInternal(id, values))
  }

  private async putConfigurationInternal(id: string, values: Record<string, unknown>): Promise<void> {
    this.guardEnabled()
    const record = this.requireRecord(id)
    const props = this.resolveContributions(record)?.configuration.properties ?? []
    const { errors, changed } = await this.configStoreFor(id).set(props, values)
    if (errors.length > 0) throw new HttpError(400, `invalid configuration: ${errors.join('; ')}`)
    // A no-op PUT (the incoming values leave the stored config identical) must
    // not tear down and respawn the subprocess — there is nothing new for it to
    // pick up. The stored config is the source of truth for the next activation,
    // so the running service already has these values.
    if (!changed) return
    // Apply the new config to a running service immediately: reload (deactivate
    // → fresh activate) so it sees the new values without a manual disable/
    // enable. `waitForActive` covers a save landing while `enable()` is still
    // activating (get() returns undefined mid-activation). The record is
    // re-read AFTER the deactivate and only re-activated if still enabled.
    const running = this.pmV2.get(id) ?? (await this.pmV2.waitForActive(id))
    if (running) {
      // Cancel in-flight commands with a typed code so a reload that tears the
      // subprocess down doesn't surface as a misleading `plugin-crashed`.
      this.cancelPluginCommands(id, 'command-cancelled')
      await this.deactivateRuntime(id, 'reload')
      const live = this.store.get(id)
      if (live?.enabled) {
        try {
          await this.activateRuntime(live)
        } catch (err) {
          log.warn(`[${id}] reload after configuration change failed: ${(err as Error).message}`)
        }
      }
    }
  }

  getPermissions(id: string): { declared: AppPluginClientInfo['declaredPermissions']; granted: AppPluginClientInfo['grantedPermissions'] } {
    const record = this.requireRecord(id)
    return { declared: this.declaredPermissions(record), granted: record.grantedPermissions }
  }

  async setPermissions(id: string, granted: PermissionSpec[]): Promise<void> {
    return this.runHostOperation(() => this.setPermissionsInternal(id, granted))
  }

  private async setPermissionsInternal(id: string, granted: PermissionSpec[]): Promise<void> {
    this.guardEnabled()
    const record = this.requireRecord(id)
    // Re-normalise the incoming grant so a hand-crafted or stale payload
    // (unknown permissions, malformed hosts) is cleaned before it's stored —
    // the registry file is hand-editable, and consent should only ever
    // honour well-formed permissions the host recognises.
    const { permissions } = normalisePermissions(granted)
    // Clear the consent gate once the new grant covers the manifest. A
    // disabled plugin goes to `disabled` (not `inactive`, which would imply
    // enabled); this also clears the shared `pendingConsent` derived from the
    // record, so the other host stops showing the prompt.
    const declared = this.declaredPermissions(record)
    const stillEscalated = diffPermissions(permissions, declared).isEscalation
    const next =
      record.runtimeState === 'permission-required' && !stillEscalated
        ? this.transition(
            { ...record, grantedPermissions: permissions },
            record.enabled ? 'inactive' : 'disabled',
            undefined,
          )
        : { ...record, grantedPermissions: permissions }
    this.store.upsert(next)
    await this.store.flush()
    this.maybeRegisterContributions(next)
    // Push the new grants to the live in-process runtime so Host API checks
    // see them immediately (no re-activate needed).
    this.pmV2.refreshGrants(id, permissions)
    this.refreshSnapshot()
    this.broadcastChanged(next)
  }

  /** Scheduled/manual artifact GC. Shared by both hosts through
   *  `<artifacts>/.gc.lock`; safe to call while another host is running. */
  async collectArtifacts(options: Omit<ArtifactGcOptions, 'stateDir'> = {}): Promise<ArtifactGcResult> {
    return collectAppPluginArtifacts({ stateDir: this.stateDir, ...options })
  }

  /** Retained for the CLI shutdown path. v1 subprocesses are gone, so there is
   *  no "expected teardown" flag to set; kept as a no-op to avoid changing the
   *  signal-handler ordering contract. */
  prepareForShutdown(): void {}

  async shutdown(): Promise<void> {
    // Tear down the in-process runtime, then flush + close the event bus.
    // Runs before sessionManager.shutdown() in cli.ts.
    try {
      await this.pmV2.shutdown()
    } catch (err) {
      log.warn(`in-process runtime shutdown error: ${(err as Error).message}`)
    }
    try {
      // close(), not flush(): a write that lands during the final flush must
      // be drained, and the debounce timer must not re-arm after shutdown —
      // otherwise it recreates the state dir after the caller deletes it.
      await this.store.close()
    } catch (err) {
      log.warn(`shutdown flush failed: ${(err as Error).message}`)
    }
    this.bus.closeAll()
    this.sessionBadges.dispose()
  }

  // ── Broadcaster (consumed by ws.ts) ────────────────────────────────

  subscribeAppPlugins() {
    return this.bus.subscribeAppPlugins()
  }

  subscribeSessionBadges() {
    return this.sessionBadges.subscribeSessionBadges()
  }

  subscribePanelMedia(pluginId: string, panelId: string, sessionId: string, send: PanelMediaSend) {
    return this.mediaHub.subscribe(pluginId, panelId, sessionId, send)
  }

  // ── Internals ──────────────────────────────────────────────────────

  /** Declared mention sources of every ENABLED plugin (phase 5.3), prefix-
   *  unique and ordered. Empty when plugins are disabled entirely. */
  mentionSources(): Array<PluginMentionSourceContribution & { pluginId: string }> {
    if (this.disabled) return []
    return this.contributions.mentionSources()
  }

  /** The narrow surface the mention pipeline is wired to (phase 5.3). Exists so
   *  the router never holds a reference to the whole manager, and so tests can
   *  hand the same object to the pipeline they exercise. */
  mentionHost(): PluginMentionHost {
    return {
      sources: () => this.mentionSources(),
      candidates: (pluginId, params, signal) => this.mentionCandidates(pluginId, params, signal),
      resolve: (pluginId, params, signal) => this.mentionResolve(pluginId, params, signal),
    }
  }

  /** Candidates for one declared mention source. Same runtime-state guards as
   *  a command invocation, but no invocation registry: a candidate list is a
   *  read, it never mutates a session and never blocks a rebuild.
   *
   *  Errors are normalised to this module's typed `HttpError`, but fail-open
   *  stays the CALLER's job: both the route (empty menu) and the send pipeline
   *  (token stays literal) already swallow them. */
  async mentionCandidates(pluginId: string, params: MentionsCandidatesParams, signal?: AbortSignal): Promise<unknown> {
    const record = this.usableRecord(pluginId)
    try {
      const runtime = await this.pmV2.ensureActive(record)
      return await runtime.mentionCandidates(params.sourceId, params, signal)
    } catch (err) {
      throw mapMentionError(err)
    }
  }

  /** Resolved text for one mention token. Fail-open is the CALLER's job (a
   *  thrown error must leave the token literal), so this only translates the
   *  runtime state into typed errors. */
  async mentionResolve(pluginId: string, params: MentionsResolveParams, signal?: AbortSignal): Promise<unknown> {
    const record = this.usableRecord(pluginId)
    try {
      const runtime = await this.pmV2.ensureActive(record)
      return await runtime.mentionResolve(params.sourceId, params, signal)
    } catch (err) {
      throw mapMentionError(err)
    }
  }

  /** Serialize host mutations in this process (queue) and across processes
   *  (the host's package-ops file lease). Package operations, runtime
   *  activation, desired reconciliation and configuration reloads all use the
   *  same lock so a pointer flip cannot race an uninstall or another install. */
  private runHostOperation<T>(operation: () => Promise<T>): Promise<T> {
    return this.operations.run(async () => {
      const lease = await this.acquireHostOperationLock()
      try {
        return await operation()
      } finally {
        lease.release()
      }
    })
  }

  private async acquireHostOperationLock(): Promise<FileWriteLease> {
    const lockPath = join(this.stateDir, 'app-plugins', 'hosts', this.store.host, 'package-ops.lock')
    await fs.mkdir(dirname(lockPath), { recursive: true })
    const deadline = Date.now() + this.operationLockWaitMs
    for (;;) {
      try {
        return acquireFileWriteLease(lockPath, () => new Error('app plugin operation is in progress'))
      } catch (err) {
        if (Date.now() >= deadline) {
          throw new HttpError(
            409,
            `another app plugin operation is in progress (${(err as Error).message})`,
          )
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }
  }

  private guardEnabled(): void {
    if (this.disabled) throw new HttpError(503, 'app plugins are disabled (--disable-app-plugins)')
    if (this.store.desiredCorrupt()) throw new HttpError(503, 'app plugin desired state is corrupt')
  }

  /** The runtime-state gate shared by commands and mention calls: the plugin
   *  must be enabled, past crash quarantine and past re-consent, and the host
   *  must not be in safe mode (which forbids subprocess activation). */
  private usableRecord(pluginId: string): AppPluginRecord {
    this.guardEnabled()
    if (this.safeMode) throw new HttpError(503, 'app plugins are in safe mode (no subprocess activation)')
    const record = this.requireRecord(pluginId)
    if (!record.enabled) throw this.commandError('plugin-not-enabled', 'plugin is not enabled')
    if (record.runtimeState === 'quarantined') throw this.commandError('plugin-quarantined', 'plugin is quarantined after repeated crashes')
    if (record.runtimeState === 'permission-required') throw this.commandError('plugin-not-enabled', 'plugin requires re-consent')
    if (record.runtimeState === 'incompatible' || record.runtimeState === 'corrupted') {
      throw this.commandError('plugin-not-enabled', `plugin is ${record.runtimeState}`)
    }
    return record
  }

  private requireRecord(id: string): AppPluginRecord {
    const r = this.store.get(id)
    if (!r) throw new HttpError(404, `app plugin not found: ${id}`)
    return r
  }

  /** Validate + apply a state transition. Throws on illegal transitions
   *  (a programming error — the state machine should make them impossible). */
  private transition(record: AppPluginRecord, to: PluginRuntimeState, lastError?: string): AppPluginRecord {
    if (!canTransition(record.runtimeState, to)) {
      // Don't crash the server over a stale persisted state; log and force.
      log.warn(`illegal transition ${record.runtimeState}→${to} for ${record.id}; forcing`)
    }
    return { ...record, runtimeState: to, lastError }
  }

  private declaredPermissions(record: AppPluginRecord): AppPluginClientInfo['declaredPermissions'] {
    const m = record.manifest as PluginManifest | undefined
    if (!m) return []
    // Re-normalise from the manifest so `declared` reflects the current
    // manifest, not a stale snapshot.
    return normaliseFromManifest(m)
  }

  private toClientInfo(record: AppPluginRecord): AppPluginClientInfo {
    const m = record.manifest as PluginManifest | undefined
    const declared = m ? normaliseFromManifest(m) : []
    const diff = diffPermissions(record.grantedPermissions, declared)
    const compatible = record.runtimeState !== 'incompatible' && record.runtimeState !== 'corrupted'
    const desired = this.store.getDesired().plugins[record.id]
    const desiredVersion = desired?.version.kind === 'pinned' ? desired.version.version : undefined
    // Resolve contributions from the manifest directly — the registry only
    // holds ENABLED plugins, but the client info must show contributions for
    // disabled/incompatible plugins too (so the UI can preview what enabling
    // would add).
    const resolvedRaw = this.resolveContributions(record) ?? emptyContributions()
    const resolved = this.memoryProviderSettingsSuppressed(record)
      ? { ...resolvedRaw, sessionSettings: [] }
      : resolvedRaw
    // Add the host-side runtime diagnostics collected by the transcript
    // importer registry and the memory-provider registry (shadowed providers).
    // Static manifest diagnostics are already attached by
    // resolvePluginContributions; this is the runtime half shown on the same
    // plugin card.
    const runtimeDiagnostics = [
      ...this.transcriptDiagnostics(record.id),
      ...this.memoryProviders.diagnosticsForPlugin(record.id),
    ]
    const contributions = runtimeDiagnostics.length > 0
      ? { ...resolved, diagnostics: [...resolved.diagnostics, ...runtimeDiagnostics] }
      : resolved
    return {
      id: record.id,
      name: m?.name ?? record.id,
      description: m?.description,
      ...(m?.icon !== undefined ? { icon: m.icon } : {}),
      host: this.store.host,
      desiredVersion,
      pendingUpdate: desiredVersion !== undefined && desiredVersion !== record.installedVersion,
      ...(desired?.pendingConsent
        ? {
            pendingConsent: {
              version: desired.pendingConsent.version,
              declaredPermissions: desired.pendingConsent.declaredPermissions,
            },
          }
        : {}),
      version: record.installedVersion,
      publisher: m?.publisher,
      license: m?.license,
      enabled: record.enabled,
      runtimeState: record.runtimeState,
      lastError: record.lastError,
      declaredPermissions: declared,
      grantedPermissions: record.grantedPermissions,
      permissionRequired: diff.isEscalation || record.runtimeState === 'permission-required',
      bundled: BUNDLED_PLUGIN_IDS.has(record.id),
      compatible,
      hasClientRuntime: !!m?.runtime?.client,
      sourceMode: record.source.mode,
      secretsBackend: 'none', // B2: 'plaintext' | 'keychain'
      contributions,
    }
  }

  private transcriptDiagnostics(pluginId: string): string[] {
    // Test stubs may omit the SessionManager seam; production always has it.
    const registry = this.sm.getTranscriptImporterRegistry?.()
    return registry?.diagnosticsForPlugin?.(pluginId) ?? []
  }

  private refreshSnapshot(): void {
    this.bus.setSnapshot(this.list())
  }

  private broadcastChanged(record: AppPluginRecord): void {
    this.bus.emitStateChanged(this.toClientInfo(record))
  }

  private async deletePluginData(id: string): Promise<void> {
    const dataDir = resolvePath(this.stateDir, 'app-plugins', 'data', id)
    const cacheDir = join(appPluginHostRoot(this.stateDir, this.store.host), 'data', id)
    const secretsFile = resolvePath(this.stateDir, 'app-plugins', 'secrets', `${id}.json`)
    await Promise.allSettled([
      fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
      fs.rm(cacheDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
      fs.rm(secretsFile, { force: true, maxRetries: 3, retryDelay: 100 }),
    ])
  }
}

// ── Module-level helpers (kept out of the class to avoid import cycles) ──

import { resolvePluginContributions } from '../../shared/app-plugins/manifest-validator.js'

function normaliseFromManifest(m: PluginManifest): AppPluginClientInfo['declaredPermissions'] {
  return normalisePermissions(m.permissions).permissions
}

function emptyContributions(): ResolvedPluginContributions {
  return {
    commands: [],
    contextMenus: [],
    actions: [],
    configuration: { properties: [] },
    statusIndicators: [],
    widgets: [],
    mentionSources: [],
    panels: [],
    headerChips: [],
    sessionBadges: [],
    transcriptImporters: [],
    memorySources: [],
    memoryStores: [],
    sessionSettings: [],
    settingsPages: [],
    toolServers: [],
    contributionSources: [],
    diagnostics: [],
  }
}

/** Translate a runtime-v2 mention failure into the HTTP shape the route and the
 *  send pipeline expect. Both swallow it (empty menu / literal token), so the
 *  status only has to be diagnosable, not actionable. */
function mapMentionError(err: unknown): HttpError {
  const msg = err instanceof Error ? err.message : String(err)
  if (err instanceof PluginRuntimeError) {
    if (err.code === 'timeout') return new HttpError(504, msg)
    if (err.code === 'not-active' || err.code === 'no-activate') return new HttpError(503, msg)
  }
  if (/permission denied/i.test(msg)) return new HttpError(403, msg)
  return new HttpError(502, msg)
}
