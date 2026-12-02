// Claude marketplace → contribution sources adapter.
//
// This directory is the ONLY session-injection code that interprets
// `.claude-plugin`, `plugin@marketplace` keys, or the marketplace store.
// source.ts is the bridge: it registers ONE source per enabled plugin entry,
// so activation and toggling operate on a plugin — the unit the user selects —
// without core ever learning that shape.
//
// The heavy lifting is local to this directory: contributions.ts
// (commands/agents/hooks/MCP) and skills.ts (skills). Core only ever sees the
// neutral SourcePayload this adapter produces.

import type { MpStore } from '../../mp-store.js'
import { listClaudePluginContributions } from './contributions.js'
import { listClaudePluginSkills } from './skills.js'
import {
  ALL_CONTRIBUTION_KINDS,
  type ContributionSource,
  type SourcePayload,
  type SourceQuery,
} from '../../../shared/session-contributions/types.js'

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
  }))
}
