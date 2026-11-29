import type { MpStore } from '../mp-store.js'
import type { AgentDefinitionStore } from '../agent-definition-store.js'
import { createMcpOAuthProvider, type McpConfigStore } from '../mcp-config.js'
import type { ProcessExitInfo } from '../process-monitor.js'
import type { TaskOutputStore } from '../task-output-store.js'
import type { UploadStore } from '../upload-store.js'
import { ClaudeProvider } from './claude/claude-provider.js'
import { NativeProvider } from './native/native-provider.js'
import { createNativeHostPorts } from './native-host-adapters.js'
import { ProviderRegistry } from './registry.js'

export interface DefaultProvidersOptions {
  claudeBinary?: string
  mpStore?: MpStore
  agentStore?: AgentDefinitionStore
  mcpStore?: McpConfigStore
  onProcessExit?: (info: ProcessExitInfo) => void
  /** Directory for session-scoped CLI diagnostic logs. Passed through to
   *  ClaudeProvider for stderr tee + SDK debug log files. */
  logsDir?: string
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
}

export function createDefaultProviders(opts: DefaultProvidersOptions = {}): ProviderRegistry {
  const registry = new ProviderRegistry()
  registry.register(new ClaudeProvider(opts))
  // Remote MCP servers with stored OAuth state need a provider that reads and
  // refreshes those tokens. The native path connects in-process, so it gets
  // the same resolver the CLI path uses; a saved token flushes the store.
  const mcpStore = opts.mcpStore
  const authFor = mcpStore
    ? (name: string) => {
        const stored = mcpStore.get(name)
        return stored
          ? createMcpOAuthProvider(stored, () => {
              // The provider mutates the stored server's OAuth state in place.
              // Patch only that field: a wholesale upsert of this stale
              // connection-time snapshot would revert later edits (or
              // resurrect a server deleted mid-session). patch marks the store
              // dirty and inserts nothing when the entry is gone.
              mcpStore.patch(stored.name, { oauth: stored.oauth })
              void mcpStore.flush()
            })
          : undefined
      }
    : undefined
  registry.register(new NativeProvider({
    stateDir: opts.stateDir,
    authFor,
    agentStore: opts.agentStore,
    uploadStore: opts.uploadStore,
    taskOutputStore: opts.taskOutputStore,
    ports: createNativeHostPorts({ stateDir: opts.stateDir, uploadStore: opts.uploadStore, authFor, mpStore: opts.mpStore }),
  }))
  return registry
}
