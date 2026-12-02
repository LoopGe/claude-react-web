// Generic in-process tool server registry.
//
// This replaces the old first-party-only registry. A registered server always
// belongs to a plugin and a lease. The lease is fail-closed: after disable /
// uninstall / activation race the tool handler refuses to run even if the
// stale McpServer object is still referenced by a live session.

import { randomUUID } from 'node:crypto'
import { createInProcessMcpServer, type InProcessMcpServerConfig } from '../sdk-tools/inprocess-server.js'
import { mcpToolFqn } from '../../shared/mcp-fqn.js'
import type {
  PluginToolDefinition,
  PluginToolServerLease,
  PluginToolServerProvider,
  RegisteredToolServer,
  ToolServerInfo,
  ToolServerRegistration,
} from './types.js'

export interface ToolServerBuildInput {
  serverId: string
  sessionId: string
  cwd: string | null
}

export interface ToolServerRegistryOptions {
  /** Called after register/unregister so the host can refresh live sessions. */
  onChange?: (serverId: string, action: 'register' | 'unregister') => void
}

export class ToolServerRegistry {
  private readonly servers = new Map<string, RegisteredToolServer>()

  constructor(private readonly opts: ToolServerRegistryOptions = {}) {}

  register(input: ToolServerRegistration): PluginToolServerLease {
    if (this.servers.has(input.serverId)) {
      throw new Error(`tool server '${input.serverId}' is already registered`)
    }
    for (const t of input.tools) {
      if (!t.name) throw new Error(`tool server '${input.serverId}' has a tool without a name`)
    }
    const leaseId = randomUUID()
    const registered: RegisteredToolServer = { ...input, leaseId, active: true }
    this.servers.set(input.serverId, registered)
    this.opts.onChange?.(input.serverId, 'register')

    let disposed = false
    return {
      serverId: input.serverId,
      leaseId,
      get active() {
        return !disposed && registered.active
      },
      dispose: () => {
        if (disposed) return
        disposed = true
        this.unregister(input.serverId, leaseId)
      },
    }
  }

  unregister(serverId: string, leaseId: string): void {
    const current = this.servers.get(serverId)
    if (!current || current.leaseId !== leaseId) return
    this.servers.delete(serverId)
    this.opts.onChange?.(serverId, 'unregister')
  }

  get(serverId: string): RegisteredToolServer | undefined {
    return this.servers.get(serverId)
  }

  list(): ReadonlyArray<RegisteredToolServer> {
    return [...this.servers.values()]
  }

  /** Build one server for a session. Returns undefined if the server is no
   *  longer active or `requiresCwd` is violated. */
  build(input: ToolServerBuildInput): InProcessMcpServerConfig | undefined {
    const server = this.servers.get(input.serverId)
    if (!server?.active) return undefined
    if (server.requiresCwd && !input.cwd) return undefined
    const tools = server.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.input,
      annotations: t.annotations,
      handler: async (args: Record<string, unknown>, extra: unknown) => {
        const current = this.servers.get(server.serverId)
        if (!current || current.leaseId !== server.leaseId) {
          return {
            isError: true,
            content: [{ type: 'text' as const, text: `tool server '${server.serverId}' is disabled` }],
          }
        }
        const signal = signalOf(extra) ?? new AbortController().signal
        const toolCallId = toolCallIdOf(extra)
        try {
          const ctx = server.createContext({ sessionId: input.sessionId, signal, toolCallId })
          return await t.handler(args, ctx)
        } catch (err) {
          const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : 'error'
          const message = err instanceof Error ? err.message : String(err)
          return {
            isError: true,
            content: [{ type: 'text' as const, text: `${code}: ${message}` }],
          }
        }
      },
    }))
    return createInProcessMcpServer({ name: server.serverId, version: '1.0.0', tools })
  }

  /** Inject every enabled server into an mcpServers map. `enabled` resolves
   *  session override ?? global config ?? server.defaultEnabled. */
  injectAll(
    cwd: string | null,
    sessionId: string,
    enabled: (serverId: string) => boolean,
    onError?: (serverId: string, message: string) => void,
  ): Record<string, unknown> | undefined {
    let result: Record<string, unknown> | undefined
    for (const server of this.servers.values()) {
      if (!server.active) continue
      if (!enabled(server.serverId)) continue
      if (server.requiresCwd && !cwd) continue
      try {
        const built = this.build({ serverId: server.serverId, sessionId, cwd })
        if (!built) continue
        result ??= {}
        result[server.serverId] = built
      } catch (e) {
        onError?.(server.serverId, e instanceof Error ? e.message : String(e))
      }
    }
    return result
  }

  readOnlyToolFqns(): ReadonlySet<string> {
    const out = new Set<string>()
    for (const server of this.servers.values()) {
      for (const tool of server.tools) {
        if (tool.annotations?.readOnlyHint === true) out.add(mcpToolFqn(server.serverId, tool.name))
      }
    }
    return out
  }

  mutatingToolFqns(): ReadonlySet<string> {
    const out = new Set<string>()
    for (const server of this.servers.values()) {
      for (const tool of server.tools) {
        if (tool.annotations?.readOnlyHint !== true) out.add(mcpToolFqn(server.serverId, tool.name))
      }
    }
    return out
  }

  listToolDefs(): ToolServerInfo[] {
    return [...this.servers.values()].map((server) => ({
      id: server.serverId,
      pluginId: server.pluginId,
      source: server.source,
      title: server.title,
      description: server.description,
      defaultEnabled: server.defaultEnabled,
      requiresCwd: server.requiresCwd,
      active: server.active,
      tools: server.tools.map((t) => ({
        name: t.name,
        description: t.description,
        readOnly: t.annotations?.readOnlyHint === true,
        destructive: t.annotations?.destructiveHint === true,
      })),
    }))
  }
}

function signalOf(extra: unknown): AbortSignal | undefined {
  if (extra && typeof extra === 'object' && 'signal' in extra) {
    const s = (extra as { signal?: unknown }).signal
    if (s instanceof AbortSignal) return s
  }
  return undefined
}

function toolCallIdOf(extra: unknown): string {
  if (extra && typeof extra === 'object') {
    const id = (extra as { requestId?: unknown; toolCallId?: unknown }).requestId ??
      (extra as { toolCallId?: unknown }).toolCallId
    if (typeof id === 'string') return id
    if (typeof id === 'number') return String(id)
  }
  return ''
}

/** Process-wide registry. Plugins register into it during activation; the
 *  session MCP manager injects from it. */
export const toolServerRegistry = new ToolServerRegistry()

/** Convenience for a provider module that wants to declare tools. */
export function defineToolServer(provider: PluginToolServerProvider): PluginToolServerProvider {
  return provider
}

/** Type helper for plugin authors; identity at runtime. */
export function defineTool<Schema extends import('zod').ZodRawShape>(
  def: PluginToolDefinition<Schema>,
): PluginToolDefinition<Schema> {
  return def
}
