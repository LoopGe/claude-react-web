// Bind `ctx.memoryProvider` to the host memory-provider registry.
//
// Registration is manifest-gated: a plugin can only register the local id it
// declared in `contributes.memoryProvider`, it needs the `memory.provider`
// role permission (checked at registration AND before every host callback via
// `assertAllowed`), and the lease disappears when the plugin deactivates.

import type { PluginMemoryProviderContribution } from '../../../shared/app-plugins/contributions.js'
import type { PluginMemoryProviderHandler } from '../../../shared/app-plugins/memory-provider.js'
import type { PermissionChecker } from '../permission-manager.js'
import type { MemoryProviderRegistry } from '../../memory-providers/registry.js'

export interface MemoryProviderService {
  register(localId: string, handler: PluginMemoryProviderHandler): { dispose(): void }
}

export function createMemoryProviderService(opts: {
  pluginId: string
  declared: PluginMemoryProviderContribution | undefined
  registry: MemoryProviderRegistry
  checker: Pick<PermissionChecker, 'assert'>
}): MemoryProviderService & { dispose(): void } {
  const leases = new Map<string, { dispose(): void }>()
  const declared = opts.declared

  const localIdOf = (id: string): string =>
    id.startsWith(`${opts.pluginId}.`) ? id.slice(opts.pluginId.length + 1) : id

  return {
    register(localId, handler) {
      if (typeof localId !== 'string' || !localId) throw new Error('memory provider local id is required')
      const local = localIdOf(localId)
      const id = `${opts.pluginId}.${local}`
      if (!declared || declared.id !== id) {
        throw new Error(
          `plugin '${opts.pluginId}' cannot register undeclared memory provider '${localId}'; ` +
            'declare it in manifest.contributes.memoryProvider',
        )
      }
      if (
        !handler ||
        typeof handler !== 'object' ||
        typeof handler.resolve !== 'function' ||
        typeof handler.section !== 'function' ||
        typeof handler.recall !== 'function' ||
        typeof handler.turnEnd !== 'function'
      ) {
        throw new Error(
          `memory provider '${localId}' needs a handler with resolve(), section(), recall() and turnEnd()`,
        )
      }
      if (leases.has(local)) throw new Error(`memory provider '${localId}' is already registered`)
      opts.checker.assert('memory.provider')
      const unregister = opts.registry.register({
        pluginId: opts.pluginId,
        providerId: id,
        priority: declared.priority ?? 1000,
        handler,
        assertAllowed: () => opts.checker.assert('memory.provider'),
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
