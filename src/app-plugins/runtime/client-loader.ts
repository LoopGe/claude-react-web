// Runtime v2 client loader — fetches a plugin's `runtime.client` bundle from
// the host route and calls its default `activate(hostApi)`.
//
// Isolation: the bundle runs in the app's own realm, i.e. it is trusted code
// (trust model B). What this loader adds is lifecycle discipline: one runtime
// per pluginId, concurrent activate() dedupe, a failed activation leaving no
// half-live runtime behind, and `deactivate()` on disable/uninstall. UI
// surfaces are additionally wrapped in PluginSurfaceBoundary so a render
// crash only kills that plugin's surface.

import { createPluginHostApi, type PluginClientHostApi } from '../plugin-api'
import { pluginPanelRegistry } from '../panel-registry'

export interface ClientBundleInfo {
  id: string
  version: string
}

export interface PluginClientRuntime {
  deactivate?(): void | Promise<void>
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
  hostApi?: (info: ClientBundleInfo) => PluginClientHostApi
}

interface Entry {
  runtime: PluginClientRuntime | null
  activating: Promise<PluginClientRuntime> | null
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
    const entry: Entry = { runtime: null, activating: null }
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
      const runtime: PluginClientRuntime = {
        deactivate:
          typeof mod.default?.deactivate === 'function'
            ? (mod.default.deactivate as () => void | Promise<void>).bind(mod.default)
            : undefined,
      }
      const hostApi = (this.opts.hostApi ?? ((i) => createPluginHostApi(i.id, i.version)))(info)
      await candidate.activate(hostApi)
      // Teardown race: disable/uninstall landed while activate() was running.
      if (this.shuttingDown || this.entries.get(info.id) !== entry) {
        await runtime.deactivate?.()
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
      this.entries.delete(info.id)
      pluginPanelRegistry.unregisterPlugin(info.id)
      throw err
    } finally {
      entry.activating = null
    }
  }

  /** Idempotent; a throwing deactivate() is logged and swallowed. */
  async deactivate(id: string, reason = 'disable'): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry) {
      // A failed or torn-down activation may still have registered a panel
      // before throwing; never leave a dead surface in the registry.
      pluginPanelRegistry.unregisterPlugin(id)
      return
    }
    this.entries.delete(id)
    pluginPanelRegistry.unregisterPlugin(id)
    if (!entry.runtime?.deactivate) return
    try {
      await entry.runtime.deactivate()
    } catch (err) {
      console.warn(`[plugin:${id}] client deactivate (${reason}) failed: ${(err as Error).message}`)
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    const ids = [...this.entries.keys()]
    for (const id of ids) await this.deactivate(id, 'shutdown')
  }
}
