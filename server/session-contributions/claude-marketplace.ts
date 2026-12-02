// Claude marketplace → contribution sources adapter.
//
// This is the ONLY place that knows `.claude-plugin`, `plugin@marketplace`
// compound keys, or the marketplace store. It registers ONE source per enabled
// plugin entry: activation and toggling therefore operate on a plugin, which is
// the unit the user selects, without core ever learning that shape.
//
// The heavy lifting stays in the existing loaders: plugin-contributions.ts
// (commands/agents/hooks/MCP) and plugin-skills.ts (skills). Phase A wraps them
// per entry so behavior is identical; Phase B can call their internal per-entry
// scanners directly once the port swap lands.

import type { MpStore } from '../mp-store.js'
import { listPluginContributions } from '../plugin-contributions.js'
import { listPluginSkills } from '../plugin-skills.js'
import {
  ALL_CONTRIBUTION_KINDS,
  type ContributionSource,
  type SourcePayload,
  type SourceQuery,
} from '../../shared/session-contributions/types.js'

/** Opaque, namespaced source id. `plugin@marketplace` is split HERE, never in
 *  core; a malformed key falls back to the raw key so the source still exists
 *  and its error is visible. */
export function claudeMarketplaceSourceId(key: string): string {
  const at = key.lastIndexOf('@')
  if (at <= 0 || at === key.length - 1) return `claude-marketplace:${key}`
  return `claude-marketplace:${key.slice(at + 1)}/${key.slice(0, at)}`
}

/** One source per enabled plugin entry, in store order (the order today's
 *  contribution pass iterates, so hook concatenation and MCP first-wins keep the
 *  same result). Third-party trust: these bundles are cloned from a URL.
 *
 *  The returned list is a SNAPSHOT of the store's enabled set. The caller
 *  re-derives it whenever the marketplace set changes (add/refresh/remove/toggle)
 *  and disposes the sources it drops — this factory never watches the store. */
export function createClaudeMarketplaceSources(store: MpStore): ContributionSource[] {
  return store.getEnabledPluginEntries().map((entry): ContributionSource => ({
    id: claudeMarketplaceSourceId(entry.key),
    trust: 'third-party',
    priority: 1000,
    kinds: ALL_CONTRIBUTION_KINDS,
    selectionKey: entry.key,
    async list(query: SourceQuery): Promise<SourcePayload> {
      // A pinned session selection is the LIVE enable list for that session;
      // `undefined` keeps the historical "follow the global enabled set".
      if (query.selection !== undefined && !query.selection.includes(entry.key)) {
        return { namespace: entry.name }
      }
      const [contributions, skills] = await Promise.all([
        listPluginContributions(store, [entry.key]),
        listPluginSkills(store, [entry.key]),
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
  }))
}
