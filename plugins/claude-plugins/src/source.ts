// Claude marketplace → session-contribution sources.
//
// The plugin registers ONE source per globally enabled plugin entry, so
// activation and toggling operate on a plugin — the unit the user selects —
// while the host only ever sees the neutral SourcePayload. Source ids are
// prefixed by the plugin service (`<pluginId>:marketplace:`) before
// registration.

import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { EnabledPluginEntry, MpStore } from './store.js'
import { listClaudePluginContributions } from './contributions.js'
import { listClaudePluginSkills } from './skills.js'
import type {
  PluginContributionSource,
  SourceDescriptor,
  SourcePayload,
  SourceQuery,
} from '../../../shared/session-contributions/types.js'

const MCP_NAMES_CACHE_TTL_MS = 30_000
const MCP_SERVER_LIMIT = 24
const MCP_SERVER_NAME_MAX_CHARS = 64

const mcpCache = new Map<string, { at: number; names: string[] }>()

/** `.mcp.json` server names for the generic catalog / `@plugin:` menu. No
 *  connection or credential read; a missing/malformed file is simply empty. */
export async function mcpServerNames(dir: string): Promise<string[]> {
  const now = Date.now()
  const hit = mcpCache.get(dir)
  if (hit !== undefined && now - hit.at < MCP_NAMES_CACHE_TTL_MS) return hit.names
  let names: string[] = []
  try {
    const raw = await fs.readFile(join(dir, '.mcp.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    const servers = (parsed as { mcpServers?: unknown } | null)?.mcpServers
    if (servers !== null && typeof servers === 'object' && !Array.isArray(servers)) {
      names = Object.keys(servers)
        .filter((name) => name.trim() !== '' && !/\p{Cc}/u.test(name))
        .sort()
        .slice(0, MCP_SERVER_LIMIT)
        .map((name) => name.slice(0, MCP_SERVER_NAME_MAX_CHARS))
    }
  } catch {
    // missing, unreadable or malformed: no names
  }
  mcpCache.set(dir, { at: now, names })
  return names
}

/** One source for one enabled marketplace plugin. The caller owns the
 *  lifecycle: register when the entry becomes enabled, dispose when disabled
 *  or its marketplace is removed. */
export function createClaudeMarketplaceSource(
  store: MpStore,
  entry: EnabledPluginEntry,
  pluginId: string,
): PluginContributionSource {
  return {
    id: `${pluginId}:marketplace:${entry.key}`,
    selectionKey: entry.key,
    async list(query: SourceQuery): Promise<SourcePayload> {
      // A pinned session selection is the live enable list for that session;
      // `undefined` keeps "follow the global enabled set".
      if (query.selection !== undefined && !query.selection.includes(entry.key)) {
        return { namespace: entry.name }
      }
      const [contributions, skills] = await Promise.all([
        listClaudePluginContributions(store, [entry.key]),
        listClaudePluginSkills(store, [entry.key]),
      ])
      const contribution = contributions[0]
      if (!contribution) {
        return {
          namespace: entry.name,
          errors: [{ kind: 'scan', detail: `no contribution record for ${entry.key}` }],
        }
      }
      return {
        namespace: contribution.name,
        skills,
        commands: contribution.commands,
        agents: contribution.agents,
        hooks: contribution.hooks,
        mcpServers: contribution.mcpServers,
        errors: contribution.errors,
      }
    },
    async describe(): Promise<SourceDescriptor> {
      const mcpServers = await mcpServerNames(entry.dir)
      return {
        name: entry.name,
        selectionKey: entry.key,
        ...(entry.description !== undefined ? { description: entry.description } : {}),
        ...(mcpServers.length > 0 ? { mcpServers } : {}),
      }
    },
  }
}