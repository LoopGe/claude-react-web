// `marketplace-tools` — the plugin's in-process MCP server.
//
// The host exposes these to the agent as `mcp__marketplace-tools__*`. The
// definitions are built at activation with the host-provided zod + defineTool
// helpers, so the plugin bundle carries no second schema library.

import type { PluginToolDefinition } from '../../../packages/plugin-api/src/types.js'
import type { MpListItem, MpUpdateStatusItem, PluginListItem } from './ops.js'

export const MARKETPLACE_TOOLS_SERVER_NAME = 'marketplace-tools'

/** Bare read-only tool names — readOnlyHint drives the permission-broker
 *  exemption through the generic ToolServerRegistry. */
export const MARKETPLACE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['list', 'plugins', 'check_updates'])

export interface MarketplaceAddResult {
  id: string
  displayName: string
  plugins: PluginListItem[]
  warnings: Array<{ kind: string; detail: string }>
}

/** Structural slice of the plugin host the tools need; tests pass a fake. */
export interface MarketplaceToolsHost {
  list(): MpListItem[]
  plugins(id: string): PluginListItem[]
  add(url: string, ref?: string): Promise<MarketplaceAddResult>
  checkUpdates(): Promise<MpUpdateStatusItem[]>
  setPluginEnabled(id: string, plugin: string, enabled: boolean): Promise<PluginListItem>
  remove(id: string): Promise<void>
}

export interface MarketplaceToolApi {
  z: typeof import('zod')
  defineTool<Input extends Record<string, unknown>>(def: PluginToolDefinition<Input>): PluginToolDefinition<Input>
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

function ok(text: string): ToolResult {
  return { content: [{ type: 'text', text }] }
}

function err(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

async function guard(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn()
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e))
  }
}

function json(value: unknown): ToolResult {
  return ok(JSON.stringify(value, null, 2))
}

export function buildMarketplaceTools(host: MarketplaceToolsHost, api: MarketplaceToolApi): PluginToolDefinition<any>[] {
  const { z, defineTool } = api
  const readOnly = { annotations: { readOnlyHint: true } }

  return [
    defineTool({
      name: 'list',
      description:
        "List the installed plugin marketplaces with their source URL, plugin counts and last-refreshed metadata. Enabling a plugin IS installing it, so enabledCount is how many of the marketplace's plugins are installed.",
      input: {},
      handler: async () => guard(async () => json({ marketplaces: host.list() })),
      ...readOnly,
    }),
    defineTool({
      name: 'plugins',
      description:
        "List one marketplace's plugins with their description, version, author, category, tags and whether each is enabled (installed). id is the marketplace id from list.",
      input: { id: z.string().describe('marketplace id (from list)') },
      handler: async (a) => guard(async () => json({ plugins: host.plugins(a.id) })),
      ...readOnly,
    }),
    defineTool({
      name: 'add',
      description:
        'Install a plugin marketplace by cloning its git repository and parsing the manifest. url must be an HTTPS git URL; ref is an optional branch/tag. Returns the new marketplace id, its plugins and any manifest parse warnings.',
      input: {
        url: z.string().describe('HTTPS git URL of the marketplace repo'),
        ref: z.string().optional().describe('branch or tag to clone; defaults to the remote default branch'),
      },
      handler: async (a) => guard(async () => json(await host.add(a.url, a.ref))),
    }),
    defineTool({
      name: 'check_updates',
      description:
        'Check every marketplace upstream for new commits (git ls-remote against the stored SHA). Per-marketplace failures are isolated and reported on that entry. Read-only: no store or disk writes; only `git ls-remote`.',
      input: {},
      handler: async () => guard(async () => json({ updates: await host.checkUpdates() })),
      ...readOnly,
    }),
    defineTool({
      name: 'set_plugin_enabled',
      description:
        "Enable or disable a plugin in a marketplace. Enabling installs it for subsequent sessions; disabling removes it. Returns the plugin's updated record.",
      input: {
        id: z.string().describe('marketplace id (from list)'),
        plugin: z.string().describe('plugin name (from plugins)'),
        enabled: z.boolean(),
      },
      handler: async (a) => guard(async () => json({ plugin: await host.setPluginEnabled(a.id, a.plugin, a.enabled) })),
    }),
    defineTool({
      name: 'remove',
      description:
        'Hard-remove a plugin marketplace: disables its enabled plugins on every live session, then deletes the entry, its enabled-plugin flags and its clone directory. Destructive — requires confirm: true.',
      input: {
        id: z.string().describe('marketplace id (from list)'),
        confirm: z.boolean().optional().describe('must be true; the call is refused otherwise'),
      },
      handler: async (a) =>
        guard(async () => {
          if (a.confirm !== true) throw new Error('confirm: true required for destructive remove')
          await host.remove(a.id)
          return json({ ok: true })
        }),
    }),
  ]
}