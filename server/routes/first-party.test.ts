import { afterEach, describe, expect, it } from 'vitest'
import { buildFirstPartyRouter } from './first-party.js'
import { toolServerRegistry } from '../tool-servers/registry.js'
import { HOST_TOOL_PLUGIN_ID } from '../../shared/first-party.js'
import type {
  PluginToolContext,
  PluginToolDefinition,
  PluginToolServerLease,
} from '../tool-servers/types.js'

let lease: PluginToolServerLease | undefined
afterEach(() => {
  lease?.dispose()
  lease = undefined
})

const tool = (name: string, description: string, readOnly: boolean): PluginToolDefinition => ({
  name,
  description,
  input: {},
  annotations: readOnly ? { readOnlyHint: true } : undefined,
  handler: async () => ({ content: [] }),
})

/** Register one host-style built-in into the real singleton for this test. */
function registerBuiltin(): void {
  lease = toolServerRegistry.register({
    serverId: 'skills-tools',
    pluginId: HOST_TOOL_PLUGIN_ID,
    source: 'bundled',
    title: 'skills-tools',
    description: 'Skill management',
    defaultEnabled: true,
    requiresCwd: false,
    tools: [tool('list', 'List skills', true), tool('create', 'Create a skill', false)],
    createContext: () => ({}) as unknown as PluginToolContext,
  })
}

describe('GET /tool-servers', () => {
  it('serves live Tool Provider diagnostics for every registered server', async () => {
    registerBuiltin()
    const res = await buildFirstPartyRouter().request('/tool-servers')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { servers: Array<{ id: string; pluginId: string; active: boolean }> }
    expect(body.servers).toMatchObject([
      { id: 'skills-tools', pluginId: HOST_TOOL_PLUGIN_ID, active: true },
    ])
  })

  it('does not serve the retired static git-tools server', async () => {
    const res = await buildFirstPartyRouter().request('/tool-servers')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { servers: Array<{ id: string }> }
    expect(body.servers.some((s) => s.id === 'git-tools')).toBe(false)
  })
})
