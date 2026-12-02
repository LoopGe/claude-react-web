// Static first-party tool-server listing. First-party servers are in-process
// (createSdkMcpServer) — there is no live connection to probe with
// `client.listTools()` like a normal MCP server, so the listing comes
// straight from the code-registered FirstPartyToolRegistry. Stateless: no
// session, no config, no cwd.

import { Hono } from 'hono'
import { firstPartyRegistry } from '../sdk-tools/registry.js'
import { toolServerRegistry } from '../tool-servers/registry.js'

export function buildFirstPartyRouter() {
  const app = new Hono()
  app.get('/first-party-tools', (c) =>
    c.json({
      servers: [
        ...firstPartyRegistry.listToolDefs(),
        ...toolServerRegistry.listToolDefs().map((info) => ({
          name: info.id,
          description: info.description ?? info.title,
          tools: info.tools.map((t) => ({ name: t.name, description: t.description, readOnly: t.readOnly })),
        })),
      ],
    }),
  )
  return app
}
