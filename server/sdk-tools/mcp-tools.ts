// First-party `mcp-tools` in-process MCP server (local in-process hosting).
//
// Exposes global MCP server management (list / get / add / update / remove /
// set_enabled / test) to the agent as `mcp__mcp-tools__*`. The host owns the
// store, the HTTP-route write semantics (mcp-ops), connection testing and the
// calling session's live MCP attachment, so this module holds no policy of its
// own — it only shapes the tool surface and the two tool-only flags.
//
// The calling session id arrives per call as `ctx.sessionId` from the generic
// ToolServerRegistry, so attach/detach always targets the invoking session.
//
// Two flags exist only here and must never reach the stored record:
//   - `overwrite`: `add` replaces an existing name only when it is true.
//   - `attachToSession`: default true for `add` / `set_enabled(true)`; set it
//     false to mutate the global config without touching the calling session.
//
// `list` / `get` return the host's already-masked records: env and header
// values never cross back to the model. `test` is not read-only — it spawns or
// connects to the server.

import { z } from 'zod'
import { pluginTool } from './plugin-tool.js'
import type { HostBuiltinToolServer } from './types.js'
import type { PluginToolDefinition } from '../tool-servers/types.js'
import { guard, json } from './call-result.js'
import type { MaskedMcpServer, McpServerInput, TestConnectionResult } from '../mcp-config.js'

/** Server name — tool FQN is `mcp__mcp-tools__{name}`. */
export const MCP_TOOLS_SERVER_NAME = 'mcp-tools'

/** Bare read-only tool names — permission-broker exemption via the registry.
 *  `test` is deliberately absent: it spawns/connects to the server. */
export const MCP_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['list', 'get'])

/** Outcome of syncing one server against the calling session's live MCP set.
 *  `alreadyAttached` is NOT a uniform "nothing happened" flag — attach's no-op
 *  is true, detach's is false — so results key on `added` / `removed`. */
export interface McpSessionSyncResult {
  alreadyAttached: boolean
  added: string[]
  removed: string[]
  errors: Record<string, string>
}

/** Structural slice of the host the mcp tools need — declared locally so this
 *  module stays free of session internals and tests can pass a fake. */
export interface McpToolsHost {
  list(): MaskedMcpServer[]
  get(name: string): MaskedMcpServer | null
  create(input: McpServerInput): MaskedMcpServer
  update(name: string, input: Partial<McpServerInput>): MaskedMcpServer
  remove(name: string): void
  setEnabled(name: string, enabled: boolean): MaskedMcpServer
  attach(sessionId: string, name: string): Promise<McpSessionSyncResult>
  detach(sessionId: string, name: string): Promise<McpSessionSyncResult>
  test(name: string): Promise<TestConnectionResult>
}

const TYPE = z
  .enum(['stdio', 'sse', 'http'])
  .describe("transport; defaults to 'stdio'. stdio uses command/args/env, sse/http use url/headers")

/** The stored-record fields, shared by `add` and `update`. */
const SERVER_FIELDS = {
  name: z.string().describe('unique server name (the key other tools address it by)'),
  type: TYPE.optional(),
  command: z.string().optional().describe('stdio: executable to spawn'),
  args: z.array(z.string()).optional().describe('stdio: argv passed to command'),
  env: z.record(z.string(), z.string()).optional().describe('stdio: environment variables for the spawned process'),
  url: z.string().optional().describe('sse/http: server endpoint URL'),
  headers: z.record(z.string(), z.string()).optional().describe('sse/http: request headers (e.g. auth)'),
  alwaysLoad: z.boolean().optional(),
  enabled: z.boolean().optional().describe('global default; omitted means true on create'),
}

/** The tool definitions for the mcp-tools server bound to the host. The
 *  calling session id arrives per call as `ctx.sessionId`, so add /
 *  set_enabled / remove can sync the invoking session's live MCP set. Exported
 *  separately from the server builder so tests can invoke handlers without
 *  owning an McpServer. */
export function buildMcpTools(host: McpToolsHost): PluginToolDefinition<any>[] {
  const readOnly = { readOnlyHint: true }

  return [
    pluginTool(
      'list',
      'List global MCP servers with their transport, tool-relevant settings and env/header KEY names (values are never returned).',
      {},
      async () => guard(async () => json({ servers: host.list() })),
      { annotations: readOnly },
    ),
    pluginTool(
      'get',
      'Read one global MCP server by name. Secrets stay masked; env/header values are never returned.',
      { name: z.string() },
      async (a) => guard(async () => json({ server: host.get(a.name) })),
      { annotations: readOnly },
    ),
    pluginTool(
      'add',
      'Create a global MCP server and attach it to this session by default. Fails if the name already exists unless overwrite is true (then the stored config is merged, not replaced). Set attachToSession false to only save the config.',
      {
        ...SERVER_FIELDS,
        overwrite: z.boolean().optional().describe("update an existing server's config (merge semantics)"),
        attachToSession: z.boolean().optional().describe('attach to the calling session; defaults to true'),
      },
      async (a, ctx) =>
        guard(async () => {
          const { overwrite, attachToSession, ...fields } = a
          // The store trims names, so normalize once here: every host call and
          // the result must address the same key regardless of whitespace.
          const name = a.name.trim()
          const input = { ...fields, name }
          const existing = host.get(name)
          if (existing && overwrite !== true) {
            throw new Error(
              `MCP server "${name}" already exists; pass overwrite: true to update its config instead`,
            )
          }
          const saved = existing ? host.update(name, input) : host.create(input)
          const attach = attachToSession === false ? null : await host.attach(ctx.sessionId, name)
          return json({ saved, attach })
        }),
    ),
    pluginTool(
      'update',
      'Merge changes into an existing global MCP server (env and headers are merged key-by-key, not replaced). Use add with overwrite to create-or-update.',
      SERVER_FIELDS,
      async (a) =>
        guard(async () => {
          const { name, ...patch } = a
          return json({ server: host.update(name, patch) })
        }),
    ),
    pluginTool(
      'remove',
      'Delete a global MCP server and detach it from this session. The global removal succeeds even if the session detach fails; the detach outcome (or error) is reported.',
      { name: z.string() },
      async (a, ctx) =>
        guard(async () => {
          host.remove(a.name)
          let detach: McpSessionSyncResult | { error: string } | null = null
          try {
            detach = await host.detach(ctx.sessionId, a.name)
          } catch (e) {
            detach = { error: e instanceof Error ? e.message : String(e) }
          }
          return json({ removed: true, detach })
        }),
    ),
    pluginTool(
      'set_enabled',
      "Enable or disable a global MCP server. Enabling attaches it to this session (unless attachToSession is false); disabling detaches it.",
      {
        name: z.string(),
        enabled: z.boolean(),
        attachToSession: z.boolean().optional().describe('attach to the calling session when enabling; defaults to true'),
      },
      async (a, ctx) =>
        guard(async () => {
          const server = host.setEnabled(a.name, a.enabled)
          const attach = a.enabled
            ? a.attachToSession === false
              ? null
              : await host.attach(ctx.sessionId, a.name)
            : await host.detach(ctx.sessionId, a.name)
          return json({ server, attach })
        }),
    ),
    pluginTool(
      'test',
      'Test a global MCP server connection: spawns/connects to it and reports status, tools and any error. Not read-only — it starts the server process.',
      { name: z.string() },
      async (a) => guard(async () => json(await host.test(a.name))),
    ),
  ]
}

/** The mcp-tools host built-in. requiresCwd is false — global MCP config is
 *  cwd-independent. */
export function createMcpTools(host: McpToolsHost): HostBuiltinToolServer {
  return {
    name: MCP_TOOLS_SERVER_NAME,
    description: 'List, inspect, create, update and remove global MCP servers, and attach them to this session',
    defaultEnabled: true,
    requiresCwd: false,
    tools: buildMcpTools(host),
  }
}
