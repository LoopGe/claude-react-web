import { describe, expect, it } from 'vitest'
import { ContributionRegistry } from '../session-contributions/registry.js'
import {
  MANAGED_MCP_CONTRIBUTION_SOURCE_ID,
  createManagedMcpContributionSource,
} from './managed-contribution.js'
import type { ManagedMcpRegistry } from './managed-registry.js'

describe('managed MCP contribution source', () => {
  const fakeRegistry = {
    toSdkConfig: () => ({
      linear: { type: 'http', url: 'https://mcp.linear.app/mcp' },
    }),
  } as unknown as ManagedMcpRegistry

  it('publishes managed servers into every session snapshot regardless of selection', async () => {
    const registry = new ContributionRegistry()
    registry.register(createManagedMcpContributionSource(fakeRegistry))

    const snapshot = await registry.snapshot({
      sessionId: 's1',
      cwd: '/workspace',
      providerId: 'native',
      // A session selection that names none of the managed servers still
      // gets them: the source has no selectionKey.
      selection: ['some-other-plugin'],
    })
    expect(snapshot.mcpServers).toEqual({
      linear: { type: 'http', url: 'https://mcp.linear.app/mcp' },
    })
    expect(snapshot.errors).toEqual([])
  })

  it('stays out of the user-facing contribution-source catalog', async () => {
    const registry = new ContributionRegistry()
    const dispose = registry.register(createManagedMcpContributionSource(fakeRegistry))
    expect(registry.has(MANAGED_MCP_CONTRIBUTION_SOURCE_ID)).toBe(true)
    expect(await registry.descriptors()).toEqual([])
    expect(await registry.descriptors('s1')).toEqual([])
    dispose()
    expect(registry.has(MANAGED_MCP_CONTRIBUTION_SOURCE_ID)).toBe(false)
  })
})
