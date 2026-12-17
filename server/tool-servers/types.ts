// Tool provider plugin contract.
//
// A service plugin can contribute one or more in-process MCP servers through
// `ctx.tools.register`. Tool definitions are static (schema + handler); the
// host injects a session-bound context per call, so the registry never needs a
// per-session rebuild and metadata listing is always source-of-truth.

import type { z } from 'zod'
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import type { SessionGitApi } from '../../shared/git-api.js'
import type { LocalizedText } from '../../shared/app-plugins/localized-text.js'
import type { StatGridPayload } from '../../shared/app-plugins/widget.js'
import type { PluginDialogsApi } from '../../shared/app-plugins/plugin-approval.js'
import type { PluginCommandHandler } from '../app-plugins/runtime-v2/types.js'

export interface PluginToolLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  debug(message: string): void
}

/** The per-call context a tool handler receives. `git` is already bound to
 *  `sessionId`; handlers must not construct their own cwd. */
export interface PluginToolContext {
  pluginId: string
  sessionId: string
  cwd: string | null
  toolCallId: string
  signal: AbortSignal
  log: PluginToolLogger
  git: SessionGitApi
  ai: { request(params: unknown): Promise<unknown> }
  storage: {
    get(scope: string, key: string): Promise<unknown>
    set(scope: string, key: string, value: unknown): Promise<unknown>
    delete(scope: string, key: string): Promise<unknown>
  }
  secrets: { get(key: string): Promise<unknown>; set(key: string, value: string): Promise<unknown> }
  config: { get(): Promise<Record<string, unknown>> }
  workspace: { read(path: string): Promise<unknown>; write(path: string, body: string): Promise<unknown> }
  session: {
    read(): Promise<unknown>
    send(text: string): Promise<unknown>
    interrupt(): Promise<unknown>
    list(): Promise<unknown>
    contextUsage(): Promise<unknown>
    compact(): Promise<unknown>
  }
  network: { fetch(params: unknown): Promise<unknown> }
  /** Host approval dialog, already bound to `sessionId` and this call's
   *  abort signal (needs `ui.dialogs`). */
  dialogs: PluginDialogsApi
}

export interface PluginToolDefinition<Schema extends z.ZodRawShape = z.ZodRawShape> {
  name: string
  description: string
  /** Zod raw shape, same contract as `createInProcessMcpServer`. */
  input: Schema
  annotations?: ToolAnnotations
  handler: (args: z.infer<z.ZodObject<Schema>>, ctx: PluginToolContext) => Promise<CallToolResult>
}

export interface PluginToolServerProvider {
  tools: PluginToolDefinition<any>[]
}

export interface PluginToolServerLease {
  readonly serverId: string
  readonly leaseId: string
  readonly active: boolean
  dispose(): void
}

export interface ToolServerRegistration {
  serverId: string
  pluginId: string
  source: 'bundled' | 'installed'
  title: LocalizedText
  description?: LocalizedText
  defaultEnabled: boolean
  requiresCwd: boolean
  tools: PluginToolDefinition<any>[]
  /** Build the per-call context for a real session. */
  createContext: (input: { sessionId: string; signal: AbortSignal; toolCallId: string }) => PluginToolContext
}

export interface RegisteredToolServer extends ToolServerRegistration {
  leaseId: string
  active: true
}

export interface ToolServerInfo {
  id: string
  pluginId: string
  source: 'bundled' | 'installed'
  title: LocalizedText
  description?: LocalizedText
  defaultEnabled: boolean
  requiresCwd: boolean
  active: boolean
  tools: Array<{ name: string; description: string; readOnly: boolean; destructive: boolean }>
}

/** Placeholder kept so the host can expose `ctx.tools` without importing the
 *  runtime's command types into the public plugin contract. */
export type PluginToolHandler = PluginCommandHandler
export type PluginWidgetPayload = StatGridPayload
