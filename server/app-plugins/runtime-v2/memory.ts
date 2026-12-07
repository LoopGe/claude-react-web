// Bind `ctx.memory` to the host memory-source registry. Registration is
// manifest-gated: a plugin can only register a local id it declared in
// `contributes.memorySources`, it needs `memory.files.read` (checked at
// registration AND before every read, so a revoked grant stops the next
// turn), and every lease disappears when the plugin deactivates.

import type { PluginMemorySourceContribution } from '../../../shared/app-plugins/contributions.js'
import type { PluginMemorySourceHandler } from '../../../shared/memory-sources.js'
import type { PermissionChecker } from '../permission-manager.js'
import type { MemorySourceRegistry } from '../../memory-sources/registry.js'

export interface MemoryService {
  register(localId: string, handler: PluginMemorySourceHandler): { dispose(): void }
}

export function createMemoryService(opts: {
  pluginId: string
  declared: readonly PluginMemorySourceContribution[]
  registry: MemorySourceRegistry
  checker: Pick<PermissionChecker, 'assert'>
}): MemoryService & { dispose(): void } {
  const leases = new Map<string, { dispose(): void }>()
  const declared = new Set(opts.declared.map((entry) => entry.id))

  const localIdOf = (id: string): string =>
    id.startsWith(`${opts.pluginId}.`) ? id.slice(opts.pluginId.length + 1) : id

  return {
    register(localId, handler) {
      if (typeof localId !== 'string' || !localId) throw new Error('memory source local id is required')
      const local = localIdOf(localId)
      const id = `${opts.pluginId}.${local}`
      if (!declared.has(id)) {
        throw new Error(
          `plugin '${opts.pluginId}' cannot register undeclared memory source '${localId}'; ` +
            'declare it in manifest.contributes.memorySources',
        )
      }
      if (!handler || typeof handler.read !== 'function') {
        throw new Error(`memory source '${localId}' needs a handler with read()`)
      }
      if (leases.has(local)) throw new Error(`memory source '${localId}' is already registered`)
      opts.checker.assert('memory.files.read')
      const unregister = opts.registry.register({
        id,
        pluginId: opts.pluginId,
        handler,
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
