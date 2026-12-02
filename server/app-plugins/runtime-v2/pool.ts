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
import { InProcessPluginRuntime } from './runner.js'
import type { AppPluginRecord } from '../../../shared/app-plugins/runtime-state.js'
import type { NormalisedPermission } from '../../../shared/app-plugins/permissions.js'
import type { PluginManifest } from '../../../shared/app-plugins/manifest.js'
import type { SessionManager } from '../../session-manager.js'

const log = createLogger('app-plugins:v2-pool')

export interface RuntimePoolOptions {
  stateDir: string
  sm: SessionManager
  onActivated: (pluginId: string) => void
  /** Activation threw. The manager records the error and disables the plugin. */
  onActivateError: (pluginId: string, err: Error) => void
  onLog?: (pluginId: string, line: string) => void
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
    const activating = (async () => {
      const dataDir = resolvePath(this.opts.stateDir, 'app-plugins', 'data', record.id)
      await mkdir(dataDir, { recursive: true })
      const servicePath = resolvePath(record.source.path, service)
      const { services, checker } = createHostServices({
        pluginId: record.id,
        dataDir,
        stateDir: this.opts.stateDir,
        grants: record.grantedPermissions as unknown as NormalisedPermission[],
        sm: this.opts.sm,
        configurationProps: manifest.contributes?.configuration?.properties,
        onLog: this.opts.onLog ? (line) => this.opts.onLog?.(record.id, line) : undefined,
      })
      const runtime = new InProcessPluginRuntime({
        pluginId: record.id,
        servicePath,
        // HMR: a dev-linked plugin re-imports with a fresh query so editing
        // the source module takes effect on the next activate. Store snapshots
        // never bust: their bytes are immutable until an update.
        bustCache: (record.source as { mode?: string }).mode === 'dev-linked',
        createContext: (register) => ({ ...services, commands: { register } }),
      })
      await runtime.activate()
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
