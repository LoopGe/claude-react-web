import { describe, expect, it } from 'vitest'
import { buildFirstPartyRouter } from './first-party.js'

describe('GET /first-party-tools', () => {
  it('serves the registry listing without the retired static git-tools server', async () => {
    const res = await buildFirstPartyRouter().request('/first-party-tools')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      servers: Array<{ name: string; description: string; tools: Array<{ name: string; description: string; readOnly: boolean }> }>
    }
    // git-tools is a bundled tool-provider plugin now; the static registry
    // must not keep a second, stale copy of its tool catalog.
    expect(body.servers.some((s) => s.name === 'git-tools')).toBe(false)
  })

  it('serves live Tool Provider diagnostics separately', async () => {
    const res = await buildFirstPartyRouter().request('/tool-servers')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { servers: Array<{ id: string; pluginId: string; active: boolean }> }
    expect(Array.isArray(body.servers)).toBe(true)
  })
})
