// Bind `ctx.transcripts` to the host registry. Registration is manifest-gated:
// a plugin can only register the local id it declared, with the declared
// format/roots, and the lease disappears when the plugin deactivates.

import type { PluginTranscriptImporterContribution } from '../../../shared/app-plugins/contributions.js'
import type { AppPluginPermission } from '../../../shared/app-plugins/permissions.js'
import type { TranscriptRootId } from '../../../shared/transcript-importers.js'
import type { PluginTranscriptImporterHandler } from '../../../shared/transcript-importers.js'
import type { PermissionChecker } from '../permission-manager.js'
import { createPluginTranscriptAdapter } from '../../transcript-importers/plugin-adapter.js'
import type { TranscriptImporterRegistry } from '../../transcript-importers/registry.js'

export interface TranscriptsService {
  register(localId: string, handler: PluginTranscriptImporterHandler): { dispose(): void }
}

export function createTranscriptsService(opts: {
  pluginId: string
  declared: readonly PluginTranscriptImporterContribution[]
  registry: TranscriptImporterRegistry
  checker: PermissionChecker
  rootPaths: Partial<Record<TranscriptRootId, string>>
  isWindows?: boolean
}): TranscriptsService & { dispose(): void } {
  const leases = new Map<string, { dispose(): void }>()
  const declared = new Map(opts.declared.map((entry) => [entry.id, entry]))

  const localIdOf = (id: string): string =>
    id.startsWith(`${opts.pluginId}.`) ? id.slice(opts.pluginId.length + 1) : id

  const require = (permission: AppPluginPermission): void => opts.checker.assert(permission)

  return {
    register(localId, handler) {
      if (typeof localId !== 'string' || !localId) throw new Error('transcript importer local id is required')
      const local = localIdOf(localId)
      const entry = declared.get(`${opts.pluginId}.${local}`)
      if (!entry) {
        throw new Error(`plugin '${opts.pluginId}' cannot register undeclared transcript importer '${localId}'`)
      }
      if (leases.has(local)) throw new Error(`transcript importer '${localId}' is already registered`)
      require('sessions.transcript.read')
      if (entry.adoptOnResume) require('sessions.transcript.import')
      const adapter = createPluginTranscriptAdapter({
        id: entry.id,
        title: entry.title,
        format: entry.format,
        pluginId: opts.pluginId,
        roots: entry.roots,
        adoptOnResume: entry.adoptOnResume === true,
        handler,
        rootPaths: opts.rootPaths,
        assertPermission: (permission) => opts.checker.assert(permission),
        isWindows: opts.isWindows,
      })
      const registered = opts.registry.register(adapter)
      const lease = {
        dispose: () => {
          if (leases.delete(local)) registered()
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
