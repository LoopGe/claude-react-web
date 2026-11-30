// First-party tool server contract for the in-process MCP registry.
// A FirstPartyToolServer describes one in-process MCP server (e.g. the git
// `git-tools` server) that the host injects into sessions. Tools surface
// namespaced as `mcp__{server}__{tool}`, so tool-name sets here are ALWAYS
// bare names — consumers derive FQNs via the registry.

import type { z } from 'zod'
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'

/** One in-process MCP tool: a zod raw-shape input schema plus the handler
 *  that receives its PARSED output. The local replacement for the SDK's
 *  SdkMcpToolDefinition — same shape, no SDK dependency. */
export interface InProcessToolDefinition<Schema extends z.ZodRawShape = z.ZodRawShape> {
  name: string
  description: string
  inputSchema: Schema
  annotations?: ToolAnnotations
  handler: (args: z.infer<z.ZodObject<Schema>>, extra: unknown) => Promise<CallToolResult>
}

export interface FirstPartyToolBuildContext {
  /** Present when built for a real session; absent for metadata listing. */
  sessionId?: string
}

export interface FirstPartyToolServer {
  /** MCP server name — tools surface as `mcp__{name}__{tool}`. */
  name: string
  description: string
  /** Global default for injection. Session override and
   *  config.firstPartyTools override it (see SessionManager resolution). */
  defaultEnabled: boolean
  /** When true, the server is injected only for sessions that have a cwd. */
  requiresCwd: boolean
  /** Build the tool definitions bound to the session cwd (null when the
   *  session has no cwd — a non-requiresCwd server may still use it). `ctx`
   *  carries per-session facts; it is absent for metadata listing. */
  buildTools(cwd: string | null, ctx?: FirstPartyToolBuildContext): InProcessToolDefinition<any>[]
  /** BARE tool names (no `mcp__{name}__` prefix) that are read-only. */
  readOnlyToolNames?: ReadonlySet<string>
  /** BARE tool names that mutate the worktree / filesystem. */
  mutatingToolNames?: ReadonlySet<string>
}