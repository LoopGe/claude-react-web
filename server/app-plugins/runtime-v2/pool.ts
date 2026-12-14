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
import { createContributionService } from './contributions.js'
import { memorySourceRegistry, type MemorySourceRegistry } from '../../memory-sources/registry.js'
import { memoryStoreRegistry, type MemoryStoreRegistry } from '../../memory-stores/registry.js'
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
import type { SessionManager } from '../../session-manager.js'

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
  /** Defaults to the process-wide session-contribution registry. */
  sessionContributions?: ContributionRegistry
  onActivated: (pluginId: string) => void
  /** Activation threw. The manager records the error and disables the plugin. */
  onActivateError: (pluginId: string, err: Error) => void
  onLog?: (pluginId: string, line: string) => void
  /** A plugin pushed a widget payload. The manager forwards it to the event
   *  bus exactly like the v1 `app.event` notification. */
  onWidgetEvent?: (pluginId: string, widgetId: string, payload: StatGridPayload) => void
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

  constructor(private readonly opts: RuntimePoolOptions) {}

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
    const activating = (async () => {
      const dataDir = resolvePath(this.opts.stateDir, 'app-plugins', 'data', record.id)
      await mkdir(dataDir, { recursive: true })
      const servicePath = resolvePath(record.source.path, service)
      const { services, checker } = createHostServices({
        pluginId: record.id,
        dataDir,
        stateDir: this.opts.stateDir,
        host: this.opts.host,
        grants: record.grantedPermissions as unknown as NormalisedPermission[],
        sm: this.opts.sm,
        configurationProps: manifest.contributes?.configuration?.properties,
        onLog: this.opts.onLog ? (line) => this.opts.onLog?.(record.id, line) : undefined,
      })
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
          widgets: {
            update(widgetId, payload) {
              if (scope.closed) {
                log.warn(`[${record.id}] widget '${widgetId}' updated after teardown; ignored`)
                return
              }
              widgets.update(widgetId, payload)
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
          for (const lease of leases.splice(0)) lease.dispose()
          transcripts.dispose()
          memory.dispose()
          memoryStores.dispose()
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
      this.opts.onActivated(record.id)
      return runtime
    })()

    this.pool.set(record.id, { runtime: null, checker: null, activating, token })
    try {
      return await activating
    } catch (err) {
      this.pool.delete(record.id)
      const e = err instanceof Error ? err : new Error(String(err))
      log.warn(`[${record.id}] activation failed: ${e.message}`)
      this.opts.onActivateError(record.id, e)
      throw e
    }
  }

  get(pluginId: string): InProcessPluginRuntime | undefined {
    return this.pool.get(pluginId)?.runtime ?? undefined
  }

  async waitForActive(pluginId: string): Promise<InProcessPluginRuntime | undefined> {
    const entry = this.pool.get(pluginId)
    if (!entry) return undefined
    if (entry.activating) return entry.activating.catch(() => undefined)
    return entry.runtime ?? undefined
  }

  async deactivate(pluginId: string, reason: string): Promise<void> {
    const entry = this.pool.get(pluginId)
    if (!entry) return
    this.pool.delete(pluginId)
    if (entry.runtime) await entry.runtime.deactivate(reason)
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
