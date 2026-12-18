// Host registry of App Plugin memory providers.
//
// A plugin declaring `contributes.memoryProvider` registers one handler
// through `ctx.memoryProvider`. The host picks a SINGLE active provider:
// lowest `priority` wins (default 1000), ties break by plugin id then
// provider id. Other enabled providers stay registered but receive no
// callbacks and get a `shadowed` diagnostic on their Plugin Center record.

import type { PluginMemoryProviderHandler } from '../../shared/app-plugins/memory-provider.js'

export interface MemoryProviderEntry {
  pluginId: string
  /** Qualified provider id (`<pluginId>.<local>`). */
  providerId: string
  priority: number
  handler: PluginMemoryProviderHandler
  /** Re-checks the `memory.provider` permission before every host callback. */
  assertAllowed: () => void
}

export class MemoryProviderRegistry {
  private readonly entries = new Map<string, MemoryProviderEntry>()

  /** Returns the unregister function. A duplicate provider id is rejected. */
  register(entry: MemoryProviderEntry): () => void {
    if (this.entries.has(entry.providerId)) {
      throw new Error(`memory provider '${entry.providerId}' is already registered`)
    }
    this.entries.set(entry.providerId, entry)
    return () => {
      if (this.entries.get(entry.providerId) === entry) this.entries.delete(entry.providerId)
    }
  }

  /** Registered providers in selection order (lowest priority first). */
  list(): MemoryProviderEntry[] {
    const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
    return [...this.entries.values()].sort(
      (a, b) =>
        a.priority - b.priority ||
        compare(a.pluginId, b.pluginId) ||
        compare(a.providerId, b.providerId),
    )
  }

  /** The single active memory provider, or undefined when none is registered. */
  active(): MemoryProviderEntry | undefined {
    return this.list()[0]
  }

  /** Shadow diagnostics for one plugin's registered providers. */
  diagnosticsForPlugin(pluginId: string): string[] {
    const active = this.active()
    if (!active) return []
    const out: string[] = []
    for (const entry of this.list()) {
      if (entry.pluginId !== pluginId || entry.providerId === active.providerId) continue
      out.push(
        `memory provider '${entry.providerId}' (priority ${entry.priority}) is shadowed by ` +
          `'${active.providerId}' (priority ${active.priority})`,
      )
    }
    return out
  }
}

export const memoryProviderRegistry = new MemoryProviderRegistry()
