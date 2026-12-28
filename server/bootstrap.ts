// Shared server context construction.
//
// Extracted from runServer() so the web launcher (server/cli.ts) and the
// desktop host (desktop/main.ts) build the SAME SessionManager, stores and
// Hono app from one code path. Host-specific concerns (auth token, HTTP
// listen, WS attach, browser open) stay in the host; everything here is
// transport-agnostic.

import type { Hono } from 'hono'
import pkg from '../package.json' with { type: 'json' }
import { buildApp } from './app.js'
import { loadConfig, getConfigPath, config as serverConfig } from './config.js'
import { createLogger } from './log.js'
import { SessionStore } from './persistence.js'
import { coerceHostCwd, setServerDefaultCwd } from './default-cwd.js'
import { McpConfigStore } from './mcp-config.js'
import { ManagedMcpStore } from './mcp/managed-store.js'
import { ManagedMcpRegistry } from './mcp/managed-registry.js'
import { ConnectorAccountRegistry } from './connector-accounts/registry.js'
import {
  MANAGED_MCP_CONTRIBUTION_SOURCE_ID,
  createManagedMcpContributionSource,
} from './mcp/managed-contribution.js'
import { PresetStore } from './preset-store.js'
import { createPresetResolver } from './preset-resolver.js'
import { SessionManager } from './session-manager.js'
import { SnippetStore } from './snippet-store.js'
import { UiStateStore } from './ui-state-store.js'
import { UploadStore } from './upload-store.js'
import { ContributionRegistry } from './session-contributions/registry.js'
import { AppPluginStore } from './app-plugins/app-plugin-store.js'
import { AppPluginMarketplaceStore } from './app-plugins/marketplace-store.js'
import { AppPluginManager } from './app-plugins/app-plugin-manager.js'
import { migrateAppPluginState } from './app-plugins/migrate.js'
import { resolveAppPluginHostId } from './app-plugins/host-paths.js'
import { seedBuiltinMarketplace } from './app-plugins/builtin-marketplace.js'
import { migrateLegacyMemoryConfig } from './app-plugins/memory-config-migration.js'
import { enableDevMode, isDevRuntime } from './dev-mode.js'
import { toolServerRegistry } from './tool-servers/registry.js'
import { registerConfigToolServers } from './sdk-tools/config-tools.js'
import { AutomationStore } from './automation-store.js'
import { AutomationService } from './automation-service.js'
import { AutomationScheduler } from './automation-scheduler.js'
import { createAutomationRunnerHost } from './automation-host.js'
import { subscribeAutomationTurnReports } from './automation-turn-events.js'
import { registerAutomationToolServer } from './sdk-tools/automation-tools.js'
import { registerPluginDevToolServer } from './sdk-tools/plugin-dev-tools.js'
import { cleanupCliLogs } from './cli-diagnostics.js'
import { join } from 'node:path'
import { stat } from 'node:fs/promises'
import type { ProviderRegistry } from './providers/registry.js'
import type { JsonFileStore, StoreIndexSync } from './json-file-store.js'
import { SettingsChangeHub } from './settings-change-hub.js'
import type { SettingsStoreKind } from '../shared/settings-sync.js'
import { forwardAppPluginSettings } from './app-plugin-settings-bridge.js'

const log = createLogger('cli')

/** How often each host adopts session-index changes written by the other
 *  host sharing the state root. The file is small and the tick is unref'd. */
const SESSION_INDEX_SYNC_MS = 2_000
/** How often each host adopts changes to the other shared settings stores. */
const SETTINGS_SYNC_MS = 2_000
/** Periodic shared artifact GC (boot + every 6 h). */
const APP_PLUGIN_GC_INTERVAL_MS = 6 * 60 * 60 * 1000
/** Keeps this host's artifact-GC liveness fresh. */
const APP_PLUGIN_HEARTBEAT_MS = 5 * 60 * 1000

/** A cheap file revision for detecting another host's config write. */
async function configRevision(stateDir: string): Promise<string | undefined> {
  try {
    const info = await stat(getConfigPath(stateDir))
    return `${info.mtimeMs}:${info.size}`
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

function hasStoreChanges(diff: StoreIndexSync<unknown>): boolean {
  return diff.created.length > 0 || diff.updated.length > 0 || diff.removed.length > 0
}

/** Cheap change signature for the preset catalog. The YAML store is not a
 *  JsonFileStore, so the shared-settings poll compares this instead of an
 *  add/update/remove diff. */
function presetCatalogSignature(store: PresetStore): string {
  return store
    .listPresets()
    .map((preset) => `${preset.doc.name}\u0000${preset.path ?? ''}\u0000${preset.hash}`)
    .join('\u0001')
}

export interface ServerContextOptions {
  /** State directory (config.json, session metadata, logs). */
  stateDir: string
  /** Default cwd advertised to new sessions. */
  cwd?: string
  /** Default model advertised to new sessions. */
  model?: string
  /** Optional provider registry for hosts/tests that need a different process
   *  boundary without changing SessionManager composition. */
  providers?: ProviderRegistry
  /** Mount the App Plugins subsystem. Default true. */
  appPlugins?: boolean
  /** Load app plugins without activating subprocesses. */
  safeMode?: boolean
  /** Register dev-only introspection tools. undefined = auto-detect. */
  dev?: boolean
  /** Bind info surfaced by GET /api/access-info (web host only). */
  bind?: { host: string; port: number }
  /** Which host is serving the app. Defaults to 'web'. The desktop host passes
   *  'desktop' so desktop-only routes (e.g. /api/config/web-import) mount at all.
   *  Explicit rather than inferred from `!bind`: bind being web-only is a
   *  current accident, not a contract. */
  host?: 'web' | 'desktop'
}

export interface ServerContext {
  stateDir: string
  sessionManager: SessionManager
  /** Host-wide shared-settings notifications (MCP/snippets/agents/uploads/config). */
  settingsChangeHub: SettingsChangeHub
  app: Hono
  /** The app-plugin manager, even when disabled (so shutdown is uniform).
   *  Pass `appPluginManager` to hosts only when app plugins are enabled. */
  appPluginManager: AppPluginManager
  appPluginEnabled: boolean
  managedMcpRegistry: ManagedMcpRegistry
  connectorAccounts: ConnectorAccountRegistry
  stores: {
    session: SessionStore
    mcp: McpConfigStore
    managedMcp: ManagedMcpStore
    snippet: SnippetStore
    uiState: UiStateStore
    agentDefinition: PresetStore
    upload: UploadStore
    appPlugin: AppPluginStore
    appPluginMarketplace: AppPluginMarketplaceStore
  }
  /** True in a dev runtime (isDevRuntime): the Vite dev origins are trusted
   *  by the request guard. Hosts pass it to attachWebSocket too. */
  trustDevOrigins: boolean
  /** Flush every store + tear down plugins and sessions. */
  shutdown(): Promise<void>
}

/** Build the full server context for one state directory. */
export async function createServerContext(opts: ServerContextOptions): Promise<ServerContext> {
  const stateDir = opts.stateDir
  const appPluginsEnabled = opts.appPlugins !== false
  const safeMode = opts.safeMode === true
  const settingsChangeHub = new SettingsChangeHub()

  // Stat before loading: a write that lands during startup then still shows
  // up as a revision change on the first tick (one extra idempotent reload),
  // instead of being recorded as seen while the live config missed it.
  let lastConfigRevision = await configRevision(stateDir)
  await loadConfig(stateDir)
  await migrateLegacyMemoryConfig(stateDir).catch((err) => {
    log.warn('legacy memory config migration failed:', err)
  })

  const store = new SessionStore({ stateDir })
  const loaded = await store.load()
  if (loaded.length) log.info(`loaded ${loaded.length} session(s) from ${stateDir}`)

  const mcpStore = new McpConfigStore({ stateDir })
  const mcpServers = await mcpStore.load()
  if (mcpServers.length) log.info(`loaded ${mcpServers.length} MCP server(s) from ${stateDir}`)
  const managedMcpStore = new ManagedMcpStore({ stateDir })
  const managedMcpRecords = await managedMcpStore.load()
  if (managedMcpRecords.length) log.info(`loaded ${managedMcpRecords.length} managed MCP credential record(s) from ${stateDir}`)
  const managedMcpRegistry = new ManagedMcpRegistry({ store: managedMcpStore, userStore: mcpStore })
  const connectorAccounts = new ConnectorAccountRegistry()

  const snippetStore = new SnippetStore({ stateDir })
  const snippets = await snippetStore.load()
  if (snippets.length) log.info(`loaded ${snippets.length} composer snippet(s) from ${stateDir}`)

  const uiStateStore = new UiStateStore({
    stateDir,
    // A flush merge can discard a stale local edit (e.g. a remote tombstone);
    // tell the open tabs so they refetch the canonical layout.
    onChange: () => settingsChangeHub.publish('ui-state'),
  })
  await uiStateStore.load()

  const agentDefinitionStore = new PresetStore({ stateDir })
  await agentDefinitionStore.load()

  const uploadStore = new UploadStore({ stateDir })
  const uploadEntries = await uploadStore.load()
  await uploadStore.attachmentReferences.rebuild()
  if (uploadEntries.length) {
    log.info(`loaded ${uploadEntries.length} uploaded-file registry ${uploadEntries.length === 1 ? 'entry' : 'entries'} from ${stateDir}`)
  }

  // Prune stale per-session CLI diagnostics (>14d). Fire-and-forget.
  void cleanupCliLogs(join(stateDir, 'logs'))
    .then((removed) => { if (removed) log.info(`cleaned ${removed} stale CLI diagnostic file(s)`) })
    .catch(() => undefined)

  const sessionContributions = new ContributionRegistry()
  const disposeManagedMcpSource = sessionContributions.register(createManagedMcpContributionSource(managedMcpRegistry))
  // Catalog ports are closures: the registries fill in after this point and
  // the resolver only reads them when a preset is previewed.
  const presetResolver = createPresetResolver(agentDefinitionStore, {
    toolServerNames: () => toolServerRegistry.list().map((server) => server.serverId),
    mcpServerNames: () => [
      ...mcpStore.list().map((server) => server.name),
      ...managedMcpRegistry.list().map((entry) => entry.server),
    ],
  })
  const sessionManager = new SessionManager({
    store,
    providers: opts.providers,
    mcpConfigStore: mcpStore,
    managedMcpRegistry,
    contributionRegistry: sessionContributions,
    agentStore: agentDefinitionStore,
    autoResume: true,
    uploadStore,
  })
  const offContributionFanout = sessionContributions.onChange((ids) =>
    sessionManager.onContributionSourcesChanged(ids))
  const offManagedMcpFanout = managedMcpRegistry.subscribe((change) => {
    sessionContributions.notify([MANAGED_MCP_CONTRIBUTION_SOURCE_ID])
    if (change.status === 'connected' && (change.reason === 'authorized' || change.reason === 'status')) {
      void sessionManager.reconnectManagedMcpServer(change.server).catch(() => undefined)
    }
  })

  const automationStore = new AutomationStore({ stateDir })
  const automationRecords = await automationStore.load()
  if (automationRecords.length) log.info(`loaded ${automationRecords.length} automation(s) from ${stateDir}`)
  const automationService = new AutomationService({
    store: automationStore,
    sm: createAutomationRunnerHost(sessionManager),
    enabled: () => serverConfig.automations.enabled,
    maxConcurrentRuns: () => serverConfig.automations.maxConcurrentRuns,
    presetResolver,
    presetStore: agentDefinitionStore,
    agentStore: agentDefinitionStore,
  })
  const automationScheduler = new AutomationScheduler({ service: automationService })
  const offAutomationTurnReports = subscribeAutomationTurnReports((report) => {
    void automationService.recordTurnReport(report).catch((err) => {
      log.warn(`automation ${report.automationId} turn report failed:`, err)
    })
  })

  // Both hosts share the session index. Adopt the other host's created /
  // updated / removed sessions periodically and broadcast them to connected
  // clients; the store's read-only sync never writes the file.
  const sessionIndexSyncTimer = setInterval(() => {
    void sessionManager.syncSessionIndexFromDisk().catch((err) => {
      log.warn('session index cross-host sync failed:', err)
    })
  }, SESSION_INDEX_SYNC_MS)
  sessionIndexSyncTimer.unref?.()

  // The app-plugin manager is constructed later; keep a nullable hook so the
  // timer can start before it without a TDZ reference.
  let syncAppPlugins: (() => Promise<void>) | null = null

  // The other shared settings stores have no session manager to broadcast for
  // them. Poll their read-only sync and the config revision; a change makes
  // open settings panels refetch through the `settings-changed` frame.
  let lastPresetCatalog = presetCatalogSignature(agentDefinitionStore)
  const settingsSyncTimer = setInterval(() => {
    void (async () => {
      const syncSharedStore = async <T>(store: JsonFileStore<T>, kind: SettingsStoreKind): Promise<void> => {
        const adopted = store.drainAdoptedRemote()
        const diff = await store.syncFromDisk()
        if (hasStoreChanges(adopted) || hasStoreChanges(diff)) settingsChangeHub.publish(kind)
      }
      await syncSharedStore(mcpStore, 'mcp')
      await syncSharedStore(managedMcpStore, 'connectors')
      managedMcpRegistry.syncFromStore()
      await syncSharedStore(snippetStore, 'snippets')
      await agentDefinitionStore.syncFromDisk()
      const presetCatalog = presetCatalogSignature(agentDefinitionStore)
      if (presetCatalog !== lastPresetCatalog) {
        lastPresetCatalog = presetCatalog
        settingsChangeHub.publish('agents')
      }
      await syncSharedStore(uploadStore, 'uploads')
      if (await uiStateStore.syncFromDisk()) settingsChangeHub.publish('ui-state')
      await syncAppPlugins?.()

      const revision = await configRevision(stateDir)
      if (revision !== lastConfigRevision) {
        lastConfigRevision = revision
        await loadConfig(stateDir)
        settingsChangeHub.publish('config')
      }
    })().catch((err) => log.warn('settings cross-host sync failed:', err))
  }, SETTINGS_SYNC_MS)
  settingsSyncTimer.unref?.()

  // The config-management tool servers (skills / MCP / agents) are
  // production features, not dev tooling: register them as soon as the
  // SessionManager and the global stores exist, so every session spawned
  // afterwards — new or resumed — injects them. They register into the same
  // generic ToolServerRegistry plugin tool servers use, under the synthetic
  // host identity.
  registerConfigToolServers({
    registry: toolServerRegistry,
    sm: sessionManager,
    mcpStore,
    presetStore: agentDefinitionStore,
    presetResolver,
    onAgentsChange: () => settingsChangeHub.publish('agents'),
    stateDir,
  })

  // Automations: in-process tool server + the per-host scheduler loop. The
  // scheduler is started after the app is built (below) and stopped in
  // shutdown; the service is wired into /api/automations via buildApp.
  registerAutomationToolServer({
    registry: toolServerRegistry,
    sm: sessionManager,
    stateDir,
    service: automationService,
  })

  // The runtime signal alone (not the --dev/--no-dev tool override) decides
  // whether the Vite dev origins are trusted: `npm run dev` always proxies
  // through Vite, and a published dist/cli.mjs never should trust :5174.
  const trustDevOrigins = isDevRuntime(process.argv[1], process.env)
  if (opts.dev ?? trustDevOrigins) {
    enableDevMode({ registry: toolServerRegistry, sm: sessionManager, stateDir })
  }

  const backfilled = await uploadStore.backfillFromSessions(sessionManager.list())
  if (backfilled > 0) {
    log.info(`backfilled ${backfilled} upload ${backfilled === 1 ? 'entry' : 'entries'} from session cwds`)
  }

  const commonBackfilled = await uploadStore.backfillCommonDir()
  if (commonBackfilled > 0) {
    log.info(`backfilled ${commonBackfilled} common upload ${commonBackfilled === 1 ? 'entry' : 'entries'} from shared directory`)
  }

  const digested = await uploadStore.backfillDigests()
  if (digested > 0) {
    log.info(`backfilled digests for ${digested} upload ${digested === 1 ? 'entry' : 'entries'}`)
  }

  await migrateAppPluginState(stateDir)
  const appPluginStore = new AppPluginStore({ stateDir, host: resolveAppPluginHostId(opts.host) })
  const appPluginMarketplaceStore = new AppPluginMarketplaceStore({
    stateDir,
    host: resolveAppPluginHostId(opts.host),
  })
  await appPluginMarketplaceStore.load()
  if (appPluginsEnabled) {
    await seedBuiltinMarketplace(appPluginMarketplaceStore)
  }
  const appPluginManager = new AppPluginManager({
    store: appPluginStore,
    stateDir,
    hostVersion: pkg.version,
    hostNodeMajor: Number((process.versions.node ?? '0.0.0').split('.')[0]),
    sm: sessionManager,
    safeMode,
    disabled: !appPluginsEnabled,
    marketplaceStore: appPluginMarketplaceStore,
    sessionContributions,
    managedMcpRegistry,
    connectorAccounts,
    cliCommandTimeoutMs: serverConfig.connectorCliTimeoutMs,
    upstreamSkillUrls: serverConfig.connectorUpstreamSkillUrls,
    upstreamSkillTimeoutMs: serverConfig.connectorUpstreamSkillTimeoutMs,
  })
  await appPluginManager.initialize()
  // Plugin authoring tools (docs / validate / approval-gated install / status)
  // need the live manager, so they register after it initializes.
  registerPluginDevToolServer({
    registry: toolServerRegistry,
    sm: sessionManager,
    stateDir,
    manager: appPluginManager,
    hostVersion: pkg.version,
    hostNodeMajor: Number((process.versions.node ?? '0.0.0').split('.')[0]),
  })
  syncAppPlugins = () => appPluginManager.syncDesired()
  forwardAppPluginSettings(appPluginManager, () => settingsChangeHub.publish('app-plugins'))
  const appPluginGcTimer = setInterval(() => {
    void appPluginManager.collectArtifacts().catch((err) => log.warn('app plugin artifact GC failed:', err))
  }, APP_PLUGIN_GC_INTERVAL_MS)
  appPluginGcTimer.unref?.()
  const appPluginHeartbeatTimer = setInterval(() => {
    void appPluginStore.heartbeat().catch((err) => log.warn('app plugin heartbeat failed:', err))
  }, APP_PLUGIN_HEARTBEAT_MS)
  appPluginHeartbeatTimer.unref?.()
  void appPluginStore.heartbeat().catch((err) => log.warn('app plugin heartbeat failed:', err))
  void appPluginManager.collectArtifacts().catch((err) => log.warn('app plugin artifact GC failed:', err))
  if (!appPluginsEnabled) log.info('app plugins disabled')
  // Accepted plugin work is a quiesce blocker for the transcript auto-rebuild
  // (spec §8.1): wire the SessionManager's probe to the plugin invocation registry
  // so a rebuild never fires over an in-flight session-scoped plugin command.
  // Wired even when plugins are disabled — the registry is then empty (no blocker).
  sessionManager.setPluginInvocationProbe((id) => appPluginManager.hasInFlightInvocation(id))
  sessionManager.setPluginSessionSettingsLookup((pluginId) =>
    appPluginManager.getSessionSettingsContributions(pluginId),
  )
  sessionManager.setMemoryProviderConfigLookup((pluginId) => appPluginManager.getConfiguration(pluginId))

  // The single default workspace for this process, resolved once. Every
  // surface that advertises or applies a default — GET /api/config,
  // GET /api/config/full, GET /api/fs/home, and session creation — reads it
  // back through serverDefaultCwd(), so they cannot disagree. They used to,
  // because each computed its own `process.cwd()`.
  // The single default workspace for this process, resolved once. Every
  // surface that advertises or applies a default — GET /api/config,
  // GET /api/config/full, GET /api/fs/home, and session creation — reads it
  // back through serverDefaultCwd(), so they cannot disagree. They used to,
  // because each computed its own `process.cwd()`.
  setServerDefaultCwd(coerceHostCwd(opts.cwd))

  const { app } = buildApp({
    sessionManager,
    sessionStore: store,
    mcpConfigStore: mcpStore,
    managedMcpRegistry,
    connectorAccounts,
    snippetStore,
    uploadStore,
    uiStateStore,
    agentDefinitionStore,
    presetStore: agentDefinitionStore,
    presetResolver,
    onPresetsChange: () => settingsChangeHub.publish('agents'),
    contributionRegistry: sessionContributions,
    appPluginManager: appPluginsEnabled ? appPluginManager : undefined,
    appPluginMarketplaceStore: appPluginsEnabled ? appPluginMarketplaceStore : undefined,
    defaults: { model: opts.model },
    configDir: stateDir,
    bind: opts.bind,
    host: opts.host,
    trustDevOrigins,
    automationService,
  })

  automationScheduler.start()

  const stores = {
    session: store,
    mcp: mcpStore,
    managedMcp: managedMcpStore,
    snippet: snippetStore,
    uiState: uiStateStore,
    agentDefinition: agentDefinitionStore,
    upload: uploadStore,
    appPlugin: appPluginStore,
    appPluginMarketplace: appPluginMarketplaceStore,
  }

  const shutdown = async () => {
    automationScheduler.stop()
    offAutomationTurnReports()
    clearInterval(sessionIndexSyncTimer)
    clearInterval(settingsSyncTimer)
    clearInterval(appPluginGcTimer)
    clearInterval(appPluginHeartbeatTimer)
    offContributionFanout()
    offManagedMcpFanout()
    disposeManagedMcpSource()
    try {
      // allSettled, not all: one failing store must not mask the others or
      // strand sibling flushes as unhandled rejections during teardown.
      const results = await Promise.allSettled([
        store.flush(),
        mcpStore.flush(),
        managedMcpStore.flush(),
        snippetStore.flush(),
        uiStateStore.flush(),
        agentDefinitionStore.flush(),
        uploadStore.flush(),
        appPluginStore.flush(),
        appPluginMarketplaceStore.flush(),
        automationStore.flush(),
      ])
      for (const r of results) {
        if (r.status === 'rejected') log.error('store flush error:', r.reason)
      }
    } catch (err) {
      log.error('store flush error:', err)
    }
    try {
      await appPluginManager.shutdown()
    } catch (err) {
      log.error('app plugins shutdown error:', err)
    }
    connectorAccounts.dispose()
    await sessionManager.shutdown()
  }

  return {
    stateDir,
    sessionManager,
    settingsChangeHub,
    app,
    appPluginManager,
    appPluginEnabled: appPluginsEnabled,
    managedMcpRegistry,
    connectorAccounts,
    stores,
    trustDevOrigins,
    shutdown,
  }
}
