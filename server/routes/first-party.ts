// Live in-process tool-server diagnostics. The servers are hosted in-process —
// there is no connection to probe with `client.listTools()` like a normal MCP
// server — so the listing comes straight from the one generic
// ToolServerRegistry (host built-ins register there under the synthetic host
// identity, exactly like plugin tool servers). Stateless: no session, no
// config, no cwd. The Plugin Center's Tool servers pane and each plugin detail
// read this; the retired `/first-party-tools` alias had no consumer left once
// the Settings first-party cards moved there.

import { Hono } from 'hono'
import { toolServerRegistry } from '../tool-servers/registry.js'

export function buildFirstPartyRouter() {
  const app = new Hono()
  // Every registered server, its owning plugin, lease state and tool list.
  app.get('/tool-servers', (c) => c.json({ servers: toolServerRegistry.listToolDefs() }))
  return app
}