// Plugin-contract tool definition helper for the host's built-in servers.
//
// Mirrors `inprocess-server.ts`'s `tool()` (name / description / zod raw shape
// / annotations) but returns a `PluginToolDefinition`: the handler receives
// the registry-built per-call context (session id, cwd, signal, services)
// instead of an opaque `extra`. ToolServerRegistry registers these directly;
// `inprocess-server.ts` stays the adapter that turns them into an McpServer.

import type { z } from 'zod'
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import type { PluginToolContext, PluginToolDefinition } from '../tool-servers/types.js'

export function pluginTool<Schema extends z.ZodRawShape>(
  name: string,
  description: string,
  input: Schema,
  handler: (args: z.infer<z.ZodObject<Schema>>, ctx: PluginToolContext) => Promise<CallToolResult>,
  opts?: { annotations?: ToolAnnotations },
): PluginToolDefinition<Schema> {
  return { name, description, input, handler, annotations: opts?.annotations }
}
