// Runtime v2 client loader — fetches a plugin's `runtime.client` bundle from
// the host route and calls its default `activate(hostApi)`.
//
// Isolation: the bundle runs in the app's own realm, i.e. it is trusted code
// (trust model B). What this loader adds is lifecycle discipline: one runtime
// per pluginId, one effect scope per activation, concurrent activate() dedupe,
// a failed activation leaving no half-live runtime behind, and a bounded
// teardown lane on disable/uninstall that runs the hook activate() returns,
// the module's `deactivate()`, and the scope's effects. UI surfaces are
// additionally wrapped in PluginSurfaceBoundary so a render crash only kills
// that plugin's surface.

import { EffectScope, type PluginDisposable } from '../../../shared/app-plugins/effect-scope.js'
import type { WsServerFrame } from '../../ws-types'
import { createPluginHostApi, type PluginClientHostApi } from '../plugin-api'
import { pluginPanelRegistry } from '../panel-registry'

export const CLIENT_TEARDOWN_TIMEOUT_MS = 5_000

export interface ClientBundleInfo {
  id: string
  version: string
}

export interface PluginClientRuntime {
  deactivate?(): void | Promise<void>
  teardown?(): void | Promise<void>
  scope: EffectScope
}

interface ModuleShape {
  default?: { activate?: unknown; deactivate?: unknown }
  activate?: unknown
  deactivate?: unknown
}

export interface ClientLoaderOptions {
  /** Origin prefix for the REST routes ('' = same origin). */
  baseUrl?: string
  fetcher?: typeof fetch
  /** Test seam; production uses a blob-URL dynamic import. */
  importBundle?: (url: string) => Promise<unknown>
  hostApi?: (info: ClientBundleInfo, scope: EffectScope) => PluginClientHostApi
  /** WS frame subscription source handed to `host.rpc(...).events.on`. */
  subscribeFrame?: (listener: (frame: WsServerFrame) => void) => () => void
  /** Bounds each teardown phase (test seam). Defaults to CLIENT_TEARDOWN_TIMEOUT_MS. */
  teardownTimeoutMs?: number
}

interface Entry {
  runtime: PluginClientRuntime | null
  activating: Promise<PluginClientRuntime> | null
  /** Reachable before `runtime` exists so a deactivate can abort and dispose
   *  an activation that has not resolved yet. */
  scope: EffectScope
}

/** Native dynamic import that the bundler will not rewrite. */
const importModule = new Function('url', 'return import(url)') as (url: string) => Promise<unknown>

async function importFromBlob(code: string): Promise<unknown> {
  const blob = new Blob([code], { type: 'text/javascript' })
  const url = URL.createObjectURL(blob)
  try {
    return await importModule(url)
  } finally {
    // The module graph keeps the script alive after evaluation; revoking only
    // releases the URL.
    URL.revokeObjectURL(url)
  }
}

export class ClientPluginRuntimeLoader {
  private readonly entries = new Map<string, Entry>()
  private shuttingDown = false

  constructor(private readonly opts: ClientLoaderOptions = {}) {}

  isActive(id: string): boolean {
    return !!this.entries.get(id)?.runtime
  }

  async activate(info: ClientBundleInfo): Promise<void> {
    if (this.shuttingDown) return
    const existing = this.entries.get(info.id)
    if (existing?.runtime || existing?.activating) {
      await existing.activating
      return
    }
    const scope = new EffectScope({
      onWarn: (message) => console.warn(`[plugin:${info.id}] ${message}`),
    })
    const entry: Entry = { runtime: null, activating: null, scope }
    const activating = (async () => {
      const baseUrl = this.opts.baseUrl ?? ''
      const fetcher = this.opts.fetcher ?? fetch
      const url = `${baseUrl}/api/app-plugins/${encodeURIComponent(info.id)}/client.js?v=${encodeURIComponent(info.version)}`
      const res = await fetcher(url, { method: 'GET', headers: { Accept: 'text/javascript' } })
      if (!res.ok) throw new Error(`client bundle for ${info.id} failed to load (HTTP ${res.status})`)
      const code = await res.text()
      const mod = (await (this.opts.importBundle ? this.opts.importBundle(url) : importFromBlob(code))) as ModuleShape
      const candidate = (mod.default ?? mod) as { activate?: unknown }
      if (!candidate || typeof candidate.activate !== 'function') {
        throw new Error(`client bundle for ${info.id} has no activate() export`)
      }
      const hostApi = (this.opts.hostApi ?? ((i, s) => createPluginHostApi(i.id, i.version, {
        scope: s,
        ...(this.opts.subscribeFrame ? { subscribeFrame: this.opts.subscribeFrame } : {}),
      })))(info, scope)
      const returned: unknown = await candidate.activate(hostApi)
      const runtime: PluginClientRuntime = {
        deactivate:
          typeof mod.default?.deactivate === 'function'
            ? (mod.default.deactivate as () => void | Promise<void>).bind(mod.default)
            : undefined,
        teardown: typeof returned === 'function' ? (returned as PluginDisposable) : undefined,
        scope,
      }
      // Teardown race: disable/uninstall landed while activate() was running.
      if (this.shuttingDown || this.entries.get(info.id) !== entry) {
        await this.teardownRuntime(info.id, runtime, 'activation-race')
        // Panels last; skip while a newer activation owns the id — it may have
        // registered its own panels during the wait above.
        if (this.entries.get(info.id) === undefined) pluginPanelRegistry.unregisterPlugin(info.id)
        return runtime
      }
      entry.runtime = runtime
      return runtime
    })()
    entry.activating = activating
    this.entries.set(info.id, entry)
    try {
      await activating
    } catch (err) {
      await this.runPhase(info.id, 'activation-failure', 'effect rollback', () => scope.dispose())
      // A different defined entry is a newer activation that took the id during
      // the bounded rollback — its panels must survive. An absent entry means a
      // deactivate landed mid-activation with no newer activation: it could not
      // clear panels this attempt registered after its own unregister ran, so
      // the failing attempt still must.
      const current = this.entries.get(info.id)
      if (current === undefined) {
        pluginPanelRegistry.unregisterPlugin(info.id)
      } else if (current === entry) {
        this.entries.delete(info.id)
        pluginPanelRegistry.unregisterPlugin(info.id)
      }
      throw err
    } finally {
      entry.activating = null
    }
  }

  /** Idempotent; every teardown phase is bounded, and a failing phase is logged and swallowed. */
  async deactivate(id: string, reason = 'disable'): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry) {
      // A failed or torn-down activation may still have registered a panel
      // before throwing; never leave a dead surface in the registry.
      pluginPanelRegistry.unregisterPlugin(id)
      return
    }
    this.entries.delete(id)
    if (entry.runtime) {
      await this.teardownRuntime(id, entry.runtime, reason)
    } else {
      // activate() has not resolved, so there is no returned hook or module
      // deactivate to run — but its scope is already live. Abort and dispose
      // it now (bounded); the cached dispose promise turns the later race-lane
      // teardown into a no-op, and the closed scope refuses any registerPanel /
      // host.effect the stale activation tries after this point.
      entry.scope.abort()
      await this.runPhase(id, reason, 'effect cleanup', () => entry.scope.dispose())
    }
    // Panels go last so the plugin's own cleanup can still touch its DOM; skip
    // while a newer activation owns the id — a re-enable that landed during the
    // teardown lane must keep the panels it registered.
    if (this.entries.get(id) === undefined) pluginPanelRegistry.unregisterPlugin(id)
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    const ids = [...this.entries.keys()]
    for (const id of ids) await this.deactivate(id, 'shutdown')
  }

  private async teardownRuntime(id: string, runtime: PluginClientRuntime, reason: string): Promise<void> {
    runtime.scope.abort()
    await this.runPhase(id, reason, 'teardown hook', () => runtime.teardown?.())
    await this.runPhase(id, reason, 'module deactivate', () => runtime.deactivate?.())
    await this.runPhase(id, reason, 'effect cleanup', () => runtime.scope.dispose())
  }

  private async runPhase(
    id: string,
    reason: string,
    label: string,
    work: () => void | Promise<void>,
  ): Promise<void> {
    const timeoutMs = this.opts.teardownTimeoutMs ?? CLIENT_TEARDOWN_TIMEOUT_MS
    try {
      await withTimeout(Promise.resolve().then(work), timeoutMs)
    } catch (err) {
      console.warn(`[plugin:${id}] client ${label} (${reason}) failed: ${errorMessage(err)}`)
    }
  }
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
