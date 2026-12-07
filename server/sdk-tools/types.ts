// Tool-server contracts shared by the host's built-in servers.
//
// The host built-ins (`skills-tools` / `mcp-tools` / `marketplace-tools` and
// the dev-only `history-tools` / `appdebug`) register into the generic
// ToolServerRegistry exactly like plugin-contributed servers, under the
// synthetic HOST_TOOL_PLUGIN_ID owner. `HostBuiltinToolServer` is the static
// descriptor each factory returns; `InProcessToolDefinition` is the local
// replacement for the SDK's SdkMcpToolDefinition that `inprocess-server.ts`
// still builds MCP servers from.

import type { z } from 'zod'
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import type { PluginToolDefinition } from '../tool-servers/types.js'

/** One in-process MCP tool: a zod raw-shape input schema plus the handler
 *  that receives its PARSED output. Same shape as the SDK's
 *  SdkMcpToolDefinition — no SDK dependency. */
export interface InProcessToolDefinition<Schema extends z.ZodRawShape = z.ZodRawShape> {
  name: string
  description: string
  inputSchema: Schema
  annotations?: ToolAnnotations
  handler: (args: z.infer<z.ZodObject<Schema>>, extra: unknown) => Promise<CallToolResult>
}

/** A host-built-in tool server: static metadata plus plugin-contract tool
 *  definitions. Per-call state (cwd, session id) rides the registry's
 *  PluginToolContext, so nothing binds a session at build time. */
export interface HostBuiltinToolServer {
  /** MCP server name — tools surface as `mcp__{name}__{tool}`. */
  name: string
  description: string
  /** Global default for injection. Session override and
   *  config.firstPartyTools override it (see SessionManager resolution). */
  defaultEnabled: boolean
  /** When true, the server is injected only for sessions that have a cwd. */
  requiresCwd: boolean
  /** The tool surface, already in the generic registry's contract. */
  tools: PluginToolDefinition<any>[]
}
