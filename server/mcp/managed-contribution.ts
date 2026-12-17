// Core session-contribution source that publishes plugin-managed MCP servers
// into every native session. Managed connector servers are host-wide (not a
// user selection): the source has no selectionKey, so composition always
// includes it, and it is hidden from the contribution-source catalog.

import type { ContributionSource } from '../../shared/session-contributions/types.js'
import type { ManagedMcpRegistry } from './managed-registry.js'

export const MANAGED_MCP_CONTRIBUTION_SOURCE_ID = 'core:connectors'

export function createManagedMcpContributionSource(registry: ManagedMcpRegistry): ContributionSource {
  return {
    id: MANAGED_MCP_CONTRIBUTION_SOURCE_ID,
    trust: 'core',
    priority: 0,
    kinds: ['mcpServer'],
    hidden: true,
    list: async () => ({
      namespace: 'managed-mcp',
      mcpServers: registry.toSdkConfig(),
    }),
  }
}
