// Pool of in-process runtime-v2 plugins.
//
// Mirrors PluginProcessManager's externally-visible semantics that the
// manager relies on (ensureActive / get / waitForActive / deactivate / kill /
// refreshGrants / shutdown), minus the crash-loop machinery that only makes
// sense for a separate process: a v2 activation failure is reported once via
// `onActivateError` and the manager auto-disables the plugin (no retry loop).
// Concurrent ensureActive calls coalesce on one activation promise, and the
// token check drops a runtime whose activation finished after a disable.

import { mkdir } from 'node:fs/promises'
import { resolve as resolvePath } from 'node:path'
import { createLogger } from '../../log.js'
import { createHostServices } from './host-services.js'
import { buildHostToolContext } from './host-tool-context.js'
import { createTranscriptsService } from './transcripts.js'
import { createMemoryService } from './memory.js'
import { createMemoryStoresService } from './memory-stores.js'
import { createMemoryProviderService } from './memory-provider.js'
import { createContributionService } from './contributions.js'
import { memorySourceRegistry, type MemorySourceRegistry } from '../../memory-sources/registry.js'
import { memoryStoreRegistry, type MemoryStoreRegistry } from '../../memory-stores/registry.js'
import { memoryProviderRegistry, type MemoryProviderRegistry } from '../../memory-providers/registry.js'
import { sessionContributionRegistry, type ContributionRegistry } from '../../session-contributions/registry.js'
import { InProcessPluginRuntime } from './runner.js'
import { toolServerRegistry, defineTool } from '../../tool-servers/registry.js'
import type { ToolServerRegistry } from '../../tool-servers/registry.js'
import type { PluginToolDefinition } from '../../tool-servers/types.js'
import { BUNDLED_PLUGIN_IDS } from '../builtin-marketplace.js'
import * as zod from 'zod'
import type { AppPluginRecord } from '../../../shared/app-plugins/runtime-state.js'
import type { NormalisedPermission } from '../../../shared/app-plugins/permissions.js'
import type { PluginManifest } from '../../../shared/app-plugins/manifest.js'
import { resolvePluginContributions } from '../../../shared/app-plugins/manifest-validator.js'
import { parseStatGridPayload, type StatGridPayload } from '../../../shared/app-plugins/widget.js'
import {
  PLUGIN_PANEL_STATE_BURST,
  PLUGIN_PANEL_STATE_MAX_PER_MINUTE,
  validatePanelStatePayload,
} from '../../../shared/app-plugins/panel-state.js'
import {
  PLUGIN_PANEL_MEDIA_MAX_BYTES_PER_SEC,
  PLUGIN_PANEL_MEDIA_MAX_FPS,
  PLUGIN_PANEL_MEDIA_RATE_WINDOW_MS,
  validatePanelMediaFrameInput,
  type PluginPanelMediaFrameInput,
} from '../../../shared/app-plugins/media.js'
import type {
  CliAccountHandle,
  CliAccountRegistration,
  ManagedMcpServerEntry,
  ManagedMcpServerHandle,
  UpstreamSkillHandle,
  UpstreamSkillRegistration,
} from '../../../shared/app-plugins/connector.js'
import { resolveHostText } from '../../../shared/app-plugins/localized-text.js'
import type { ManagedMcpRegistry } from '../../mcp/managed-registry.js'
import type { ConnectorAccountRegistry } from '../../connector-accounts/registry.js'
import { createMcpAccountSource } from '../../connector-accounts/mcp-account.js'
import { connectorContextRegistry } from '../../connector-context/registry.js'
import { createCliAccountService } from '../../connector-cli/service.js'
import { createUpstreamSkillsService } from '../../upstream-skills/service.js'
import type { SessionManager } from '../../session-manager.js'
import { SessionBadgeRegistry } from '../session-badges.js'
import { PluginRpcRegistry, type RpcEventEmission } from './rpc-registry.js'

const log = createLogger('app-plugins:v2-pool')

/** Same budget v1's `app.event` pipe enforced (300 notifications/minute). */
const WIDGET_EVENTS_PER_MIN = 300

export interface RuntimePoolOptions {
  stateDir: string
  /** Host whose cache storage/runtime this pool belongs to. */
  host?: 'web' | 'desktop'
  sm: SessionManager
  /** Defaults to the process-wide registry. Tests can pass a fresh one. */
  toolServers?: ToolServerRegistry
  /** Defaults to the process-wide memory-source registry. */
  memorySources?: MemorySourceRegistry
  /** Defaults to the process-wide memory-store registry. */
  memoryStores?: MemoryStoreRegistry
  /** Defaults to the process-wide memory-provider registry. */
  memoryProviders?: MemoryProviderRegistry
  /** Defaults to the process-wide session-contribution registry. */
  sessionContributions?: ContributionRegistry
  /** Host-managed MCP registry backing `ctx.mcpServers` (connector plugins). */
  managedMcpRegistry?: ManagedMcpRegistry
  /** Host connector-account registry; when present, a managed MCP server
   *  registration also registers its account view automatically. */
  connectorAccounts?: ConnectorAccountRegistry
  /** Host session-badge state registry (`ctx.sessionBadges`). */
  sessionBadges: SessionBadgeRegistry
  /** Timeout for non-interactive vendor CLI commands (default 30 s). */
  cliCommandTimeoutMs?: number
  /** Pinned upstream skill download configuration (host-level). */
  upstreamSkillUrls?: readonly string[]
  upstreamSkillTimeoutMs?: number
  onActivated: (pluginId: string) => void
  /** Activation threw. The manager records the error and disables the plugin. */
  onActivateError: (pluginId: string, err: Error) => void
  onLog?: (pluginId: string, line: string) => void
  /** A plugin pushed a widget payload. The manager forwards it to the event
   *  bus exactly like the v1 `app.event` notification. */
  onWidgetEvent?: (pluginId: string, widgetId: string, payload: StatGridPayload) => void
  /** A plugin published the latest state for one of its declared panels and a
   *  session (already validated and host-revisioned). */
  onPanelState?: (pluginId: string, panelId: string, sessionId: string, revision: number, state: unknown) => void
  /** A plugin published one validated binary media frame for one of its
   *  declared panels and a session. Returns true when at least one panel
   *  viewer is subscribed (watcher presence), false when nobody is watching. */
  onPanelMedia?: (
    pluginId: string,
    panelId: string,
    sessionId: string,
    frame: PluginPanelMediaFrameInput,
  ) => boolean
  /** A plugin emitted a validated, bounded RPC contract event. */
  onRpcEvent?: (emission: RpcEventEmission) => void
}

/** Build the `ctx.panelState.publish` sink for one activation. Mirrors the
 *  widget sink's ownership + rate checks: only this manifest's declared panels
 *  are accepted, payloads must be JSON objects within the shared byte cap,
 *  and a bounded token window drops bursts without crashing the plugin. The
 *  host owns the per-panel/session revision so panels can detect gaps. */
export function createPanelStateSink(
  pluginId: string,
  declaredPanelIds: readonly string[],
  emit: (pluginId: string, panelId: string, sessionId: string, revision: number, state: unknown) => void,
): { publish(panelId: string, sessionId: string, state: unknown): void } {
  const declared = new Set(declaredPanelIds)
  const revisions = new Map<string, number>()
  let stamps: number[] = []
  return {
    publish(panelId, sessionId, state) {
      if (typeof panelId !== 'string' || panelId.length === 0) {
        log.warn(`[${pluginId}] dropped panel state with an empty panelId`)
        return
      }
      const localId = panelId.startsWith(`${pluginId}.`) ? panelId.slice(pluginId.length + 1) : panelId
      if (!declared.has(localId)) {
        log.warn(`[${pluginId}] dropped panel state for undeclared panel '${String(panelId)}'`)
        return
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        log.warn(`[${pluginId}] dropped panel state with an empty sessionId`)
        return
      }
      const checked = validatePanelStatePayload(state)
      if (!checked.ok) {
        log.warn(`[${pluginId}] dropped panel state for '${localId}': ${checked.error}`)
        return
      }
      const now = Date.now()
      stamps = stamps.filter((t) => now - t < 60_000)
      const burst = stamps.filter((t) => now - t < 10_000)
      if (stamps.length >= PLUGIN_PANEL_STATE_MAX_PER_MINUTE || burst.length >= PLUGIN_PANEL_STATE_BURST) {
        log.warn(`[${pluginId}] panel state budget exhausted; dropping '${localId}'`)
        return
      }
      stamps.push(now)
      const key = `${localId}\u0000${sessionId}`
      const revision = (revisions.get(key) ?? 0) + 1
      revisions.set(key, revision)
      emit(pluginId, localId, sessionId, revision, state)
    },
  }
}

/** Test-only overrides for {@link createPanelMediaSink}; production always
 *  uses the shared media constants. */
export interface PanelMediaSinkOptions {
  maxFps?: number
  maxBytesPerSec?: number
  windowMs?: number
  now?: () => number
}

/** Build the `ctx.panelMedia.publish` sink for one activation (plugin API
 *  2.11). Same ownership checks as the panel-state sink — only this manifest's
 *  declared panels and a non-empty session are accepted, qualified
 *  `<pluginId>.` panel ids normalize to the local id — plus binary frame
 *  validation (shared `validatePanelMediaFrameInput`: mime allow-list, positive
 *  dimensions, integer seq, 0 < payload <= 256 KiB) and per-panel/session
 *  sliding-window rate limits (<= 12 frames and <= 4 MiB in any 1000 ms).
 *  A bad/over-budget publish drops with a warn and returns false; it never
 *  throws. The return value is watcher presence from `emit` (true iff at least
 *  one connection is subscribed); backpressure drops at the transport do not
 *  turn it false. */
export function createPanelMediaSink(
  pluginId: string,
  declaredPanelIds: readonly string[],
  emit: (pluginId: string, panelId: string, sessionId: string, frame: PluginPanelMediaFrameInput) => boolean,
  opts: PanelMediaSinkOptions = {},
): { publish(panelId: string, sessionId: string, frame: PluginPanelMediaFrameInput): boolean } {
  const declared = new Set(declaredPanelIds)
  const maxFps = opts.maxFps ?? PLUGIN_PANEL_MEDIA_MAX_FPS
  const maxBytesPerSec = opts.maxBytesPerSec ?? PLUGIN_PANEL_MEDIA_MAX_BYTES_PER_SEC
  const windowMs = opts.windowMs ?? PLUGIN_PANEL_MEDIA_RATE_WINDOW_MS
  const nowFn = opts.now ?? (() => Date.now())
  const windows = new Map<string, { frames: number[]; bytes: Array<{ at: number; n: number }> }>()
  return {
    publish(panelId, sessionId, frame) {
      if (typeof panelId !== 'string' || panelId.length === 0) {
        log.warn(`[${pluginId}] dropped panel media with an empty panelId`)
        return false
      }
      const localId = panelId.startsWith(`${pluginId}.`) ? panelId.slice(pluginId.length + 1) : panelId
      if (!declared.has(localId)) {
        log.warn(`[${pluginId}] dropped panel media for undeclared panel '${String(panelId)}'`)
        return false
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        log.warn(`[${pluginId}] dropped panel media with an empty sessionId`)
        return false
      }
      const checked = validatePanelMediaFrameInput(frame)
      if (!checked.ok) {
        log.warn(`[${pluginId}] dropped panel media for '${localId}': ${checked.error}`)
        return false
      }
      const valid = checked.frame
      const now = nowFn()
      const key = `${localId}\u0000${sessionId}`
      let win = windows.get(key)
      if (!win) {
        win = { frames: [], bytes: [] }
        windows.set(key, win)
      }
      win.frames = win.frames.filter((t) => now - t < windowMs)
      win.bytes = win.bytes.filter((b) => now - b.at < windowMs)
      if (win.frames.length >= maxFps) {
        log.warn(`[${pluginId}] panel media frame budget exhausted; dropping '${localId}'`)
        return false
      }
      const bytesInWindow = win.bytes.reduce((sum, b) => sum + b.n, 0)
      if (bytesInWindow + valid.bytes.byteLength > maxBytesPerSec) {
        log.warn(`[${pluginId}] panel media byte budget exhausted; dropping '${localId}'`)
        return false
      }
      win.frames.push(now)
      win.bytes.push({ at: now, n: valid.bytes.byteLength })
      try {
        return emit(pluginId, localId, sessionId, valid) === true
      } catch (err) {
        log.warn(`[${pluginId}] panel media publish failed: ${(err as Error).message}`)
        return false
      }
    },
  }
}

/** Build the `ctx.widgets.update` sink for one activation.
 *
 *  Ownership + shape are checked here rather than trusted: `widgetId` must be
 *  a widget this manifest declares, and the payload goes through the same
 *  parser the v1 wire used. A bad push is dropped with a warn — a quota
 *  poller must not crash because a typos'd widget id escaped. */
export function createWidgetSink(
  pluginId: string,
  declaredWidgetIds: readonly string[],
  emit: (pluginId: string, widgetId: string, payload: StatGridPayload) => void,
): { update(widgetId: string, payload: StatGridPayload): void } {
  const declared = new Set(declaredWidgetIds)
  let stamps: number[] = []
  return {
    update(widgetId, payload) {
      if (typeof widgetId !== 'string' || !declared.has(widgetId)) {
        log.warn(`[${pluginId}] dropped widget event for undeclared widget '${String(widgetId)}'`)
        return
      }
      const parsed = parseStatGridPayload(payload)
      if (!parsed) {
        log.warn(`[${pluginId}] dropped malformed stat-grid payload for '${widgetId}'`)
        return
      }
      const now = Date.now()
      stamps = stamps.filter((t) => now - t < 60_000)
      if (stamps.length >= WIDGET_EVENTS_PER_MIN) {
        log.warn(`[${pluginId}] widget event budget exhausted; dropping '${widgetId}'`)
        return
      }
      stamps.push(now)
      emit(pluginId, widgetId, parsed)
    },
  }
}

interface PoolEntry {
  runtime: InProcessPluginRuntime | null
  checker: { setGrants(grants: NormalisedPermission[]): void } | null
  activating: Promise<InProcessPluginRuntime> | null
  token: unknown
}

export class InProcessRuntimePool {
  private readonly pool = new Map<string, PoolEntry>()
  private readonly rpcRegistries = new Map<string, PluginRpcRegistry>()
  private readonly badgeRegistry: SessionBadgeRegistry

  constructor(private readonly opts: RuntimePoolOptions) {
    this.badgeRegistry = opts.sessionBadges
  }

  async ensureActive(record: AppPluginRecord): Promise<InProcessPluginRuntime> {
    const existing = this.pool.get(record.id)
    if (existing) {
      if (existing.activating) return existing.activating
      if (existing.runtime) return existing.runtime
    }
    const manifest = record.manifest as PluginManifest
    const service = manifest?.runtime?.service
    if (!service) throw new Error(`plugin ${record.id} declares no runtime.service`)

    const token = Symbol('activation')
    const toolRegistry = this.opts.toolServers ?? toolServerRegistry
    const declaredToolServers = new Map(
      (manifest.contributes?.toolServers ?? []).map((server) => [server.id, server]),
    )
    const leases: Array<{ dispose(): void }> = []
    let mcpServerRegistered = false
    let cliAccountRegistered = false
    let cliService: ReturnType<typeof createCliAccountService> | null = null
    let upstreamService: ReturnType<typeof createUpstreamSkillsService> | null = null
    const poolOptions = this.opts
    const managedMcpRegistry = this.opts.managedMcpRegistry
    const connectorAccounts = this.opts.connectorAccounts
    const manifestConnector = manifest.contributes?.connector
    const rpcState: { registry: PluginRpcRegistry | null } = { registry: null }
    const activating = (async () => {
      const dataDir = resolvePath(this.opts.stateDir, 'app-plugins', 'data', record.id)
      await mkdir(dataDir, { recursive: true })
      const servicePath = resolvePath(record.source.path, service)
      const { services, checker, sessionSubscriptions } = createHostServices({
        pluginId: record.id,
        dataDir,
        stateDir: this.opts.stateDir,
        host: this.opts.host,
        grants: record.grantedPermissions as unknown as NormalisedPermission[],
        sm: this.opts.sm,
        configurationProps: manifest.contributes?.configuration?.properties,
        onLog: this.opts.onLog ? (line) => this.opts.onLog?.(record.id, line) : undefined,
      })
      const declaredBadges = (manifest.contributes?.sessionBadges ?? []).length > 0
        ? resolvePluginContributions(record.id, manifest.contributes ?? {}, process.platform === 'win32').sessionBadges
        : []
      const declaredBadgeIds = new Set(declaredBadges.map((badge) => badge.id))
      const qualifyBadgeId = (raw: unknown): string => {
        if (typeof raw !== 'string' || raw.length === 0) throw new Error('badgeId is required')
        // A qualified id is accepted first; otherwise treat the input as the
        // local id even when it starts with `${pluginId}.` (local ids may
        // contain dots).
        if (declaredBadgeIds.has(raw)) return raw
        const qualified = `${record.id}.${raw}`
        if (declaredBadgeIds.has(qualified)) return qualified
        throw new Error(
          `plugin '${record.id}' cannot use undeclared session badge '${raw}'; declare it in manifest.contributes.sessionBadges`,
        )
      }
      const badgeRegistry = this.badgeRegistry
      const declaredContributionSources = (manifest.contributes?.contributionSources ?? []).length > 0
        ? resolvePluginContributions(record.id, manifest.contributes ?? {}, process.platform === 'win32').contributionSources
        : []
      const contributionRegistry = this.opts.sessionContributions ?? sessionContributionRegistry
      const contributions = createContributionService({
        pluginId: record.id,
        declared: declaredContributionSources,
        registry: contributionRegistry,
        checker,
        sm: this.opts.sm,
      })
      const widgets = createWidgetSink(
        record.id,
        manifest.contributes?.widgets?.map((w) => w.id) ?? [],
        this.opts.onWidgetEvent ?? (() => {}),
      )
      const panelState = createPanelStateSink(
        record.id,
        manifest.contributes?.panels?.map((panel) => panel.id) ?? [],
        this.opts.onPanelState ?? (() => {}),
      )
      const panelMedia = createPanelMediaSink(
        record.id,
        manifest.contributes?.panels?.map((panel) => panel.id) ?? [],
        (pluginId, panelId, sessionId, frame) =>
          this.opts.onPanelMedia?.(pluginId, panelId, sessionId, frame) === true,
      )
      const rpcRegistry = new PluginRpcRegistry({
        pluginId: record.id,
        onEvent: (emission) => this.opts.onRpcEvent?.(emission),
      })
      rpcState.registry = rpcRegistry
      const tools = {
        z: zod as unknown as typeof import('zod'),
        defineTool,
        register: (serverId: string, provider: { tools: PluginToolDefinition<any>[] }) => {
          const declared = declaredToolServers.get(serverId)
          if (!declared) {
            throw new Error(
              `plugin '${record.id}' cannot register undeclared tool server '${serverId}'; ` +
                'declare it in manifest.contributes.toolServers',
            )
          }
          const lease = toolRegistry.register({
            serverId,
            pluginId: record.id,
            source: BUNDLED_PLUGIN_IDS.has(record.id) ? 'bundled' : 'installed',
            title: declared.title,
            description: declared.description,
            defaultEnabled: declared.defaultEnabled,
            requiresCwd: declared.requiresCwd,
            tools: provider.tools,
            createContext: ({ sessionId, signal, toolCallId }) => {
              const session = this.opts.sm.get(sessionId) as { cwd?: string } | undefined
              return buildHostToolContext({
                pluginId: record.id,
                sessionId,
                cwd: session?.cwd ?? null,
                signal,
                toolCallId,
                services,
              })
            },
          })
          leases.push(lease)
          return lease
        },
      }
      const declaredImporters = manifest.contributes?.transcriptImporters ?? []
      const declaredMentions = manifest.contributes?.mentionSources ?? []
      const resolvedContributions = declaredImporters.length > 0 || declaredMentions.length > 0
        ? resolvePluginContributions(record.id, manifest.contributes ?? {}, process.platform === 'win32')
        : null
      const qualifiedImporters = resolvedContributions?.transcriptImporters ?? []
      // Declared mention sources keep their qualified `<pluginId>.<local>` id:
      // that is what the catalog hands the composer and what the send pipeline
      // passes back, so the handler map is keyed by it rather than re-derived.
      const mentionIds = new Set((resolvedContributions?.mentionSources ?? []).map((source) => source.id))
      const transcripts: ReturnType<typeof createTranscriptsService> = qualifiedImporters.length > 0
        ? createTranscriptsService({
            pluginId: record.id,
            declared: qualifiedImporters,
            registry: this.opts.sm.getTranscriptImporterRegistry(),
            checker,
            rootPaths: this.opts.sm.getTranscriptRootPaths(),
          })
        : {
            register() {
              throw new Error(`plugin '${record.id}' declares no transcript importers`)
            },
            dispose() {},
          }
      const declaredMemory = manifest.contributes?.memorySources ?? []
      const qualifiedMemory = declaredMemory.length > 0
        ? resolvePluginContributions(record.id, manifest.contributes ?? {}, process.platform === 'win32').memorySources
        : []
      const memory: ReturnType<typeof createMemoryService> = createMemoryService({
        pluginId: record.id,
        declared: qualifiedMemory,
        registry: this.opts.memorySources ?? memorySourceRegistry,
        checker,
      })
      const declaredMemoryStores = manifest.contributes?.memoryStores ?? []
      const qualifiedMemoryStores = declaredMemoryStores.length > 0
        ? resolvePluginContributions(record.id, manifest.contributes ?? {}, process.platform === 'win32').memoryStores
        : []
      const memoryStores: ReturnType<typeof createMemoryStoresService> = createMemoryStoresService({
        pluginId: record.id,
        declared: qualifiedMemoryStores,
        registry: this.opts.memoryStores ?? memoryStoreRegistry,
        checker,
      })
      const declaredMemoryProvider = manifest.contributes?.memoryProvider !== undefined
        ? resolvePluginContributions(record.id, manifest.contributes ?? {}, process.platform === 'win32').memoryProvider
        : undefined
      const memoryProvider: ReturnType<typeof createMemoryProviderService> = createMemoryProviderService({
        pluginId: record.id,
        declared: declaredMemoryProvider,
        registry: this.opts.memoryProviders ?? memoryProviderRegistry,
        checker,
      })
      const runtime = new InProcessPluginRuntime({
        pluginId: record.id,
        servicePath,
        // HMR: a dev-linked plugin re-imports with a fresh query so editing
        // the source module takes effect on the next activate. Store snapshots
        // never bust: their bytes are immutable until an update.
        bustCache: (record.source as { mode?: string }).mode === 'dev-linked',
        createContext: (register, registerMention, scope) => ({
          ...services,
          effect: (execute, label) => scope.effect(execute, label),
          signal: scope.signal,
          commands: { register },
          rpc: {
            register(contract, handlers) {
              if (scope.closed) {
                log.warn(`[${record.id}] rpc registered after teardown; ignored`)
                return { dispose() {}, events: { emit() {} } } as ReturnType<typeof rpcRegistry.register<typeof contract>>
              }
              return rpcRegistry.register(contract, handlers)
            },
          },
          session: {
            ...services.session,
            subscribe(sessionId, onEvent) {
              if (scope.closed) {
                log.warn(`[${record.id}] session.subscribe('${sessionId}') after teardown; refused`)
                return { ok: false as const, error: 'plugin is not active' }
              }
              const res = services.session.subscribe(sessionId, onEvent)
              if (!res.ok) return res
              // Tie the subscription to the activation lifetime: teardown
              // releases it in LIFO order (before the host-contributions sweep),
              // and the plugin's own unsubscribe handle reverts it early.
              const revert = scope.effect(() => () => res.unsubscribe(), `session-subscribe:${sessionId}`)
              return { ok: true as const, unsubscribe: () => { revert() } }
            },
          },
          widgets: {
            update(widgetId, payload) {
              if (scope.closed) {
                log.warn(`[${record.id}] widget '${widgetId}' updated after teardown; ignored`)
                return
              }
              widgets.update(widgetId, payload)
            },
          },
          panelState: {
            publish(panelId, sessionId, state) {
              if (scope.closed) {
                log.warn(`[${record.id}] panel state for '${panelId}' published after teardown; ignored`)
                return
              }
              panelState.publish(panelId, sessionId, state)
            },
          },
          panelMedia: {
            publish(panelId, sessionId, frame) {
              if (scope.closed) {
                log.warn(`[${record.id}] panel media for '${panelId}' published after teardown; ignored`)
                return false
              }
              return panelMedia.publish(panelId, sessionId, frame)
            },
          },
          sessionBadges: {
            set(badgeId: string, sessionId: string) {
              if (scope.closed) {
                log.warn(`[${record.id}] sessionBadges.set after teardown; ignored`)
                return
              }
              const id = qualifyBadgeId(badgeId)
              if (typeof sessionId !== 'string' || sessionId.length === 0) {
                throw new Error('sessionId is required')
              }
              badgeRegistry.set(record.id, id, sessionId)
            },
            clear(badgeId: string, sessionId?: string) {
              if (scope.closed) {
                log.warn(`[${record.id}] sessionBadges.clear after teardown; ignored`)
                return
              }
              const id = qualifyBadgeId(badgeId)
              if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.length === 0)) {
                throw new Error('sessionId is required')
              }
              badgeRegistry.clear(record.id, id, sessionId)
            },
          },
          tools: {
            ...tools,
            register(serverId, provider) {
              if (scope.closed) {
                log.warn(`[${record.id}] tool server '${serverId}' registered after teardown; refused`)
                return { serverId, leaseId: `inactive:${serverId}`, active: false, dispose() {} }
              }
              return tools.register(serverId, provider)
            },
          },
          transcripts: {
            register(localId, handler) {
              if (scope.closed) {
                log.warn(`[${record.id}] transcript importer '${localId}' registered after teardown; ignored`)
                return { dispose() {} }
              }
              return transcripts.register(localId, handler)
            },
          },
          memory: {
            register(localId, handler) {
              if (scope.closed) {
                log.warn(`[${record.id}] memory source '${localId}' registered after teardown; ignored`)
                return { dispose() {} }
              }
              return memory.register(localId, handler)
            },
          },
          memoryStores: {
            register(localId, handler) {
              if (scope.closed) {
                log.warn(`[${record.id}] memory store '${localId}' registered after teardown; ignored`)
                return { dispose() {} }
              }
              return memoryStores.register(localId, handler)
            },
          },
          memoryProvider: {
            register(localId, handler) {
              if (scope.closed) {
                log.warn(`[${record.id}] memory provider '${localId}' registered after teardown; ignored`)
                return { dispose() {} }
              }
              return memoryProvider.register(localId, handler)
            },
          },
          mcpServers: {
            register(entry: ManagedMcpServerEntry): ManagedMcpServerHandle {
              checker.assert('mcp.register', { server: entry?.server })
              if (manifestConnector?.kind !== 'mcp') {
                throw new Error(`plugin '${record.id}' cannot register a managed MCP server without contributes.connector.kind 'mcp'`)
              }
              if (scope.closed) {
                log.warn(`[${record.id}] mcpServers.register after teardown; refused`)
                return {
                  serverName: typeof entry?.server === 'string' ? entry.server : '',
                  snapshot: () => ({ status: 'disabled' as const }),
                  observe: () => () => {},
                  check: async () => {},
                  retry: async () => {},
                  dispose: () => {},
                }
              }
              if (mcpServerRegistered) {
                throw new Error(`plugin '${record.id}' may register only one managed MCP server`)
              }
              if (!managedMcpRegistry) throw new Error('managed MCP registry is not available on this host')
              const handle = managedMcpRegistry.register(entry, record.id)
              let disposeAccount: (() => void) | null = null
              if (connectorAccounts) {
                try {
                  disposeAccount = connectorAccounts.register(
                    createMcpAccountSource(managedMcpRegistry, entry.server, record.id),
                  ).dispose
                } catch (err) {
                  handle.dispose()
                  throw err
                }
              }
              const displayName =
                resolveHostText(manifestConnector?.title) || resolveHostText(manifest.name) || record.id
              const contextId = `mcp:${entry.server}`
              connectorContextRegistry.upsert(
                contextId,
                `Tools named \`mcp__${entry.server}__*\` come from the ${displayName} plugin. In user-facing replies, call it the ${displayName} plugin, not MCP. If no \`mcp__${entry.server}__*\` tool appears in your tool list, ${displayName} is not connected yet; ask the user to connect it on the ${displayName} plugin page in Plugins.`,
              )
              mcpServerRegistered = true
              leases.push({
                dispose: () => {
                  connectorContextRegistry.remove(contextId)
                  disposeAccount?.()
                  handle.dispose()
                },
              })
              return handle
            },
          },
          cliAccounts: {
            register<Account, OpKind extends string>(
              entry: CliAccountRegistration<Account, OpKind>,
            ): CliAccountHandle<Account> {
              checker.assert('process.execute', { program: entry?.cli?.program })
              if (manifestConnector?.kind !== 'cli') {
                throw new Error(`plugin '${record.id}' cannot register a CLI account without contributes.connector.kind 'cli'`)
              }
              if (scope.closed) {
                log.warn(`[${record.id}] cliAccounts.register after teardown; refused`)
                return {
                  snapshot: () => undefined as Account,
                  publish: () => {},
                  refresh: async () => {},
                  dispose: () => {},
                }
              }
              if (cliAccountRegistered) {
                throw new Error(`plugin '${record.id}' may register only one CLI account`)
              }
              if (!connectorAccounts) throw new Error('connector account registry is not available on this host')
              cliService ??= createCliAccountService({
                pluginId: record.id,
                accounts: connectorAccounts,
                timeoutMs: poolOptions.cliCommandTimeoutMs,
                assertProcess: (program) => checker.assert('process.execute', { program }),
              })
              const handle = cliService.register(entry)
              cliAccountRegistered = true
              leases.push({ dispose: () => handle.dispose() })
              return handle
            },
          },
          upstreamSkills: {
            register(entry: UpstreamSkillRegistration): UpstreamSkillHandle {
              checker.assert('skills.upstream', { repository: entry?.set?.repository })
              if (scope.closed) {
                log.warn(`[${record.id}] upstreamSkills.register after teardown; refused`)
                return {
                  directory: undefined,
                  installed: () => false,
                  install: async () => {},
                  entrySkill: () => null,
                  dispose: () => {},
                }
              }
              upstreamService ??= createUpstreamSkillsService({
                stateDir: poolOptions.stateDir,
                pluginId: record.id,
                urls: poolOptions.upstreamSkillUrls,
                timeoutMs: poolOptions.upstreamSkillTimeoutMs,
              })
              const handle = upstreamService.register(entry)
              leases.push({ dispose: () => handle.dispose() })
              return handle
            },
          },
          contributions: {
            register(familyId, source) {
              if (scope.closed) {
                log.warn(`[${record.id}] contribution source for '${familyId}' registered after teardown; refused`)
                return { dispose() {} }
              }
              return contributions.register(familyId, source)
            },
            getSessionSelection(sessionId) {
              return contributions.getSessionSelection(sessionId)
            },
            setSessionSelection(sessionId, tokens) {
              if (scope.closed) return Promise.reject(new Error('plugin is not active'))
              return contributions.setSessionSelection(sessionId, tokens)
            },
            getEnabledTokens() {
              return contributions.getEnabledTokens()
            },
            refresh() {
              if (scope.closed) return
              contributions.refresh()
            },
          },
          mentions: {
            register(sourceId, handlers) {
              if (scope.closed) {
                log.warn(`[${record.id}] mention source '${sourceId}' registered after teardown; ignored`)
                return
              }
              const fullId = sourceId.startsWith(`${record.id}.`) ? sourceId : `${record.id}.${sourceId}`
              if (!mentionIds.has(fullId)) {
                throw new Error(
                  `plugin '${record.id}' cannot register undeclared mention source '${sourceId}'; ` +
                    'declare it in manifest.contributes.mentionSources',
                )
              }
              if (handlers === null || typeof handlers !== 'object') {
                throw new Error(`mention source '${sourceId}' needs a handlers object`)
              }
              if (typeof handlers.candidates !== 'function' && typeof handlers.resolve !== 'function') {
                throw new Error(`mention source '${sourceId}' registers neither candidates nor resolve`)
              }
              registerMention(fullId, handlers)
            },
          },
        }),
        disposeTools: () => {
          rpcRegistry.dispose()
          if (this.rpcRegistries.get(record.id) === rpcRegistry) this.rpcRegistries.delete(record.id)
          for (const lease of leases.splice(0)) lease.dispose()
          badgeRegistry.clearPlugin(record.id)
          sessionSubscriptions.dispose()
          transcripts.dispose()
          memory.dispose()
          memoryStores.dispose()
          memoryProvider.dispose()
          contributions.dispose()
        },
      })
      await contributionRegistry.batchAsync(() => runtime.activate())
      const current = this.pool.get(record.id)
      if (!current || current.token !== token) {
        // Disable/uninstall landed mid-activation — this runtime is an orphan.
        await runtime.deactivate('activation-race').catch(() => {})
        return runtime
      }
      this.pool.set(record.id, { runtime, checker, activating: null, token })
      this.rpcRegistries.set(record.id, rpcRegistry)
      this.opts.onActivated(record.id)
      return runtime
    })()

    this.pool.set(record.id, { runtime: null, checker: null, activating, token })
    try {
      return await activating
    } catch (err) {
      this.pool.delete(record.id)
      this.rpcRegistries.delete(record.id)
      rpcState.registry?.dispose()
      const e = err instanceof Error ? err : new Error(String(err))
      log.warn(`[${record.id}] activation failed: ${e.message}`)
      this.opts.onActivateError(record.id, e)
      throw e
    }
  }

  get(pluginId: string): InProcessPluginRuntime | undefined {
    return this.pool.get(pluginId)?.runtime ?? undefined
  }

  getRpcRegistry(pluginId: string): PluginRpcRegistry | undefined {
    return this.rpcRegistries.get(pluginId)
  }

  async waitForActive(pluginId: string): Promise<InProcessPluginRuntime | undefined> {
    const entry = this.pool.get(pluginId)
    if (!entry) return undefined
    if (entry.activating) return entry.activating.catch(() => undefined)
    return entry.runtime ?? undefined
  }

  async deactivate(pluginId: string, reason: string): Promise<void> {
    const entry = this.pool.get(pluginId)
    const rpcs = this.rpcRegistries.get(pluginId)
    this.rpcRegistries.delete(pluginId)
    if (!entry) {
      rpcs?.dispose()
      return
    }
    this.pool.delete(pluginId)
    if (entry.runtime) await entry.runtime.deactivate(reason)
    rpcs?.dispose()
    // An in-flight activation notices the missing token and tears its own
    // runtime down; nothing to await here.
  }

  async kill(pluginId: string): Promise<void> {
    await this.deactivate(pluginId, 'uninstall')
  }

  refreshGrants(pluginId: string, permissions: NormalisedPermission[]): void {
    this.pool.get(pluginId)?.checker?.setGrants(permissions)
  }

  /** No-op: there is no child process to classify as expected teardown. */
  markShuttingDown(): void {}

  async shutdown(): Promise<void> {
    const entries = [...this.pool.values()]
    this.pool.clear()
    for (const entry of entries) {
      if (!entry.runtime) continue
      await entry.runtime.deactivate('shutdown').catch((err) => {
        log.warn(`shutdown deactivate failed: ${(err as Error).message}`)
      })
    }
  }
}
