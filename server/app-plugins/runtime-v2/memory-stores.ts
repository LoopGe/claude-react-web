// Bind `ctx.memoryStores` to the host memory-store registry.
//
// Registration is manifest-gated: a plugin can only register a local id it
// declared in `contributes.memoryStores`, it needs `memory.files.read`
// (checked at registration AND on every resolve, so a revoked grant stops the
// next session spawn), and every lease disappears when the plugin deactivates.

import type { PluginMemoryStoreContribution } from '../../../shared/app-plugins/contributions.js'
import type { PermissionChecker } from '../permission-manager.js'
import type { MemoryStoreRegistry } from '../../memory-stores/registry.js'

export interface MemoryStoresService {
  register(localId: string, handler: { resolve(cwd: string): string | null }): { dispose(): void }
}

export function createMemoryStoresService(opts: {
  pluginId: string
  declared: readonly PluginMemoryStoreContribution[]
  registry: MemoryStoreRegistry
  checker: Pick<PermissionChecker, 'assert'>
}): MemoryStoresService & { dispose(): void } {
  const leases = new Map<string, { dispose(): void }>()
  const declared = new Map(opts.declared.map((entry) => [entry.id, entry]))

  const localIdOf = (id: string): string =>
    id.startsWith(`${opts.pluginId}.`) ? id.slice(opts.pluginId.length + 1) : id

  return {
    register(localId, handler) {
      if (typeof localId !== 'string' || !localId) throw new Error('memory store local id is required')
      const local = localIdOf(localId)
      const entry = declared.get(`${opts.pluginId}.${local}`)
      if (!entry) {
        throw new Error(
          `plugin '${opts.pluginId}' cannot register undeclared memory store '${localId}'; ` +
            'declare it in manifest.contributes.memoryStores',
        )
      }
      if (!handler || typeof handler.resolve !== 'function') {
        throw new Error(`memory store '${localId}' needs a handler with resolve(cwd)`)
      }
      if (leases.has(local)) throw new Error(`memory store '${localId}' is already registered`)
      opts.checker.assert('memory.files.read')
      const unregister = opts.registry.register({
        id: entry.id,
        pluginId: opts.pluginId,
        title: entry.title,
        resolve: (cwd) => {
          opts.checker.assert('memory.files.read')
          return handler.resolve(cwd)
        },
        assertAllowed: () => opts.checker.assert('memory.files.read'),
      })
      const lease = {
        dispose: () => {
          if (leases.delete(local)) unregister()
        },
      }
      leases.set(local, lease)
      return lease
    },

    dispose() {
      for (const lease of Array.from(leases.values())) lease.dispose()
    },
  }
}
