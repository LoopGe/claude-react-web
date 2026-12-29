// Subagent/model/command/agent and MCP catalog/control routes.
// Extracted from routes/sessions.ts; composed by buildSessionRouter.

import type { Hono } from 'hono'
import type { SessionManager } from '../session-manager.js'
import { safeJson } from './index.js'
import type { AgentStoreReadSurface } from '../../shared/agent-definitions.js'
import { validateEnabledMcpServers } from './sessions-create-body.js'

export interface SessionCatalogRouteDeps {
  sm: SessionManager
  agentDefinitionStore?: AgentStoreReadSurface
}

export function registerSessionCatalogRoutes(app: Hono, deps: SessionCatalogRouteDeps): void {
  const { sm, agentDefinitionStore } = deps
  // List subagent ids persisted under this session's transcript dir (reads
  // disk via the SDK — no live subprocess round-trip).
  app.get('/sessions/:id/subagents', async (c) => {
    const subagents = await sm.listSubagents(c.req.param('id'))
    return c.json({ subagents })
  })

  // Read one subagent's full transcript from its own on-disk JSONL, converted
  // to live-wire frames by history-reader.normalize(). Authoritative for
  // background/async subagents whose frames never reached the main stream.
  // Pure disk read — no live Query required, dormant sessions work.
  app.get('/sessions/:id/subagents/:agentId', async (c) => {
    const messages = await sm.readSubagentTranscript(c.req.param('id'), c.req.param('agentId'))
    return c.json({ messages })
  })

  // Supported models — the manager translates the SDK's camelCase ModelInfo
  // to the snake_case wire `ModelInfo` (shared/model-info.ts) and filters
  // entries with no identifier, so the route is a passthrough.
  app.get('/sessions/:id/models', async (c) => {
    const models = await sm.supportedModels(c.req.param('id'))
    return c.json({ models })
  })

  // Supported commands
  app.get('/sessions/:id/commands', async (c) => {
    const commands = await sm.supportedCommands(c.req.param('id'))
    return c.json({ commands })
  })

  // Supported agents: the provider's built-in list UNIONed with the enabled
  // custom AgentDefinitionStore defs. De-duped by name with a built-in winning —
  // a colliding custom def (same name as a built-in) is not added twice. The
  // native provider's built-in list also carries its qualified plugin agents
  // (user store ∪ plugin defs), so plugin rows surface here without a route change.
  app.get('/sessions/:id/agents', async (c) => {
    const id = c.req.param('id')
    const builtins = (await sm.supportedAgents(id)) as Array<{ name: string; description?: string }> | undefined
    const agents = Array.isArray(builtins) ? [...builtins] : []
    const custom = agentDefinitionStore?.getEnabledDefinitions() ?? {}
    const seen = new Set(agents.map((a) => a.name))
    for (const name of Object.keys(custom)) {
      if (seen.has(name)) continue
      seen.add(name)
      agents.push({ name, ...custom[name] })
    }
    return c.json({ agents })
  })

  // MCP server status
  app.get('/sessions/:id/mcp-status', async (c) => {
    const mcp = await sm.mcpServerStatus(c.req.param('id'))
    return c.json({ mcp })
  })

  // Read one MCP Apps (SEP-1865) UI resource — a `ui://` URI a tool's
  // `_meta.ui.resourceUri` declares — through the CLI's MCP connection, for
  // the client's sandboxed-iframe renderer. The response is UNTRUSTED
  // third-party HTML: this route only validates and forwards; the client
  // renders it in an iframe sandboxed WITHOUT allow-same-origin (opaque
  // origin — the content can run scripts but can never reach this app's DOM,
  // cookies or storage). Live-session only (a control request). MIME guard:
  // only text/html passes — the renderer has no use for anything else, and
  // the SDK already size-bounds the payload (2 MB re-checked here).
  app.get('/sessions/:id/mcp-app-resource', async (c) => {
    const serverName = c.req.query('server') ?? ''
    const uri = c.req.query('uri') ?? ''
    if (!serverName || !/^[A-Za-z0-9._-]+$/.test(serverName)) {
      return c.json({ error: 'server must be a non-empty MCP server name' }, 400)
    }
    if (!uri.startsWith('ui://')) {
      return c.json({ error: 'uri must be a ui:// resource URI' }, 400)
    }
    const result = await sm.readMcpAppResource(c.req.param('id'), serverName, uri) as {
      contents?: Array<{ uri?: unknown; mimeType?: unknown; text?: unknown }>
    } | undefined
    const content = result?.contents?.[0]
    const mimeType = typeof content?.mimeType === 'string' ? content.mimeType : ''
    const html = typeof content?.text === 'string' ? content.text : ''
    if (!content || !html || !mimeType.includes('text/html')) {
      return c.json({ error: 'resource is not an MCP Apps HTML document' }, 415)
    }
    if (Buffer.byteLength(html, 'utf8') > 2 * 1024 * 1024) {
      return c.json({ error: 'resource exceeds the 2 MB limit' }, 413)
    }
    return c.json({ mimeType, html })
  })

  // Reconnect a failed/disconnected MCP server
  app.post('/sessions/:id/mcp/:name/reconnect', async (c) => {
    await sm.reconnectMcpServer(c.req.param('id'), c.req.param('name'))
    return c.json({ ok: true })
  })

  // Enable or disable an MCP server
  app.post('/sessions/:id/mcp/:name/toggle', async (c) => {
    const body = await safeJson<{ enabled?: boolean }>(c.req)
    if (typeof body.enabled !== 'boolean') return c.json({ error: 'enabled (boolean) is required' }, 400)
    await sm.toggleMcpServer(c.req.param('id'), c.req.param('name'), body.enabled)
    return c.json({ ok: true })
  })

  // Pin (or clear, mode:null) a per-MCP-server permission-mode override
  // (tighten-only: 'default' | 'auto' | null). Server-only for now — no client
  // UI surfaces the pinned value, and the SDK doesn't report it back.
  app.post('/sessions/:id/mcp/:name/permission-mode', async (c) => {
    const body = await safeJson<{ mode?: unknown }>(c.req)
    const mode = body.mode
    if (mode !== 'default' && mode !== 'auto' && mode !== null) {
      return c.json({ error: "mode must be 'default' | 'auto' | null" }, 400)
    }
    const result = await sm.setMcpPermissionModeOverride(c.req.param('id'), c.req.param('name'), mode)
    return c.json({ ok: true, ...(result?.warning ? { warning: result.warning } : {}) })
  })

  // Add/remove MCP servers on a live session. Accepts the same two inputs
  // as session creation: `enabledMcpServers` (names of global servers to
  // resolve from the McpConfigStore) and/or `servers` (full inline configs,
  // which win on name collision). They are merged via mergeMcpServers before
  // being handed to the SDK's setMcpServers — so the dynamic path can
  // reference global servers by name just like the create path.
  //
  // Note: setMcpServers has REPLACE semantics over the dynamically-added set,
  // so the merged object must list every dynamic server that should remain
  // connected. An explicit empty result (e.g. servers:{} with no enabled
  // names) clears all dynamic servers.
  app.post('/sessions/:id/mcp/servers', async (c) => {
    const body = await safeJson<{
      servers?: Record<string, unknown>
      enabledMcpServers?: string[]
    }>(c.req)
    const hasServers = body.servers != null
    const hasEnabled = body.enabledMcpServers != null
    if (!hasServers && !hasEnabled) {
      return c.json({ error: 'servers (object) or enabledMcpServers (string[]) is required' }, 400)
    }
    if (hasServers && (typeof body.servers !== 'object' || Array.isArray(body.servers))) {
      return c.json({ error: 'servers must be an object' }, 400)
    }
    const enabledErr = validateEnabledMcpServers(body.enabledMcpServers)
    if (enabledErr) return c.json({ error: enabledErr }, 400)
    const merged = await sm.mergeMcpServersAsync(body.enabledMcpServers, body.servers) ?? {}
    const result = await sm.setMcpServers(c.req.param('id'), merged)
    return c.json({ result })
  })
}
