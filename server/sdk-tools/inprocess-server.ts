// In-process MCP server hosting — the local replacement for the SDK's
// createSdkMcpServer/tool pair (native-only plan Phase 1). Built on the repo's
// own @modelcontextprotocol/sdk dependency (zod4 raw shapes are native there),
// so the SDK package stays a dependency of the claude provider only.
//
// ToolServerRegistry builds these from its registered PluginToolDefinition
// lists (the host built-ins and every plugin tool server share that path).
//
// The returned config keeps the `type: 'sdk'` discriminator BOTH consumers
// already read: the claude SDK's connectSdkMcpServer calls
// `instance.connect(transport)` (standard MCP — any McpServer instance
// works), and native's connection manager consumes the same structural
// interface (NativeMcpServerInstance). No consumer change is needed.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { InProcessToolDefinition } from './types.js'

/** The non-serializable server config injected into a session's mcpServers
 *  map (holds a live McpServer instance — never enters the JSON config store). */
export interface InProcessMcpServerConfig {
  type: 'sdk'
  name: string
  instance: McpServer
}

/** Build one in-process MCP server from tool definitions. A duplicate tool
 *  name throws (registerTool's own guard) — the registry's injectAll reports
 *  that as a per-server build failure and skips only that server. */
export function createInProcessMcpServer(opts: {
  name: string
  version?: string
  tools: InProcessToolDefinition<any>[]
}): InProcessMcpServerConfig {
  const instance = new McpServer(
    { name: opts.name, version: opts.version ?? '1.0.0' },
    { capabilities: { tools: {} } },
  )
  for (const t of opts.tools) {
    instance.registerTool(
      t.name,
      { description: t.description, inputSchema: t.inputSchema, annotations: t.annotations },
      t.handler,
    )
  }
  return { type: 'sdk', name: opts.name, instance }
}
