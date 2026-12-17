import type { AgentStoreReadSurface } from '../../shared/agent-definitions.js'
import type { ContributionRegistry } from '../session-contributions/registry.js'
import { createMcpOAuthProvider, type McpConfigStore } from '../mcp-config.js'
import type { ManagedMcpRegistry } from '../mcp/managed-registry.js'
import type { TaskOutputStore } from '../task-output-store.js'
import type { UploadStore } from '../upload-store.js'
import type { AuxUsageTracker } from '../aux-usage.js'
import { NativeProvider } from './native/native-provider.js'
import { createNativeHostPorts } from './native-host-adapters.js'
import { ProviderRegistry } from './registry.js'

export interface DefaultProvidersOptions {
  contributionRegistry?: ContributionRegistry
  agentStore?: AgentStoreReadSurface
  mcpStore?: McpConfigStore
  /** Plugin-managed connector MCP servers: their OAuth provider resolver is
   *  consulted when the user store has no server with that name. */
  managedMcpRegistry?: Pick<ManagedMcpRegistry, 'authFor'>
  /** App state directory. The native provider keeps its session logs under
   *  `<stateDir>/native-sessions/`; omitted falls back to the default
   *  state-dir resolution. */
  stateDir?: string
  /** The process-wide registry shared with upload routes and SessionManager. */
  uploadStore?: UploadStore
  /** Durable shell/monitor output spool, one instance per host so tombstones
   *  and retention state are shared with SessionManager's read/delete paths.
   *  Omitted (fixtures) = no spool, Phase 1 behaviour. */
  taskOutputStore?: TaskOutputStore
  /** Host auxiliary-usage tracker (per SessionManager). Omitted = the native
   *  core records no auxiliary usage. */
  auxUsage?: AuxUsageTracker
}

export function createDefaultProviders(opts: DefaultProvidersOptions = {}): ProviderRegistry {
  const registry = new ProviderRegistry()
  // Remote MCP servers with stored OAuth state need a provider that reads and
  // refreshes those tokens. The native path connects in-process, so it gets
  // the same resolver the CLI path used; a saved token flushes the store.
  const mcpStore = opts.mcpStore
  const managed = opts.managedMcpRegistry
  const authFor = mcpStore || managed
    ? (name: string) => {
        const stored = mcpStore?.get(name)
        if (stored) {
          return createMcpOAuthProvider(stored, () => {
            // The provider mutates the stored server's OAuth state in place.
            // Patch only that field: a wholesale upsert of this stale
            // connection-time snapshot would revert later edits (or
            // resurrect a server deleted mid-session). patch marks the store
            // dirty and inserts nothing when the entry is gone.
            mcpStore!.patch(stored.name, { oauth: stored.oauth })
            void mcpStore!.flush()
          })
        }
        return managed?.authFor(name)
      }
    : undefined
  registry.register(new NativeProvider({
    stateDir: opts.stateDir,
    authFor,
    agentStore: opts.agentStore,
    uploadStore: opts.uploadStore,
    taskOutputStore: opts.taskOutputStore,
    ports: createNativeHostPorts({
      stateDir: opts.stateDir,
      uploadStore: opts.uploadStore,
      authFor,
      contributionRegistry: opts.contributionRegistry,
      auxUsage: opts.auxUsage,
    }),
  }))
  return registry
}
