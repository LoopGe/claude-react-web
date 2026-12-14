import { describe, it, expect } from 'vitest'
import { Hono } from 'hono'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentDefinitionStore } from './agent-definition-store.js'
import { buildAgentDefinitionsRouter } from './agent-definition-routes.js'

// Build the router as app.ts does, mounted under /api/agent-definitions, so
// the test exercises the real composed surface rather than the isolated router.
const BASE = '/api/agent-definitions'

function makeApp() {
  const dir = mkdtempSync(join(tmpdir(), 'cw-adr-'))
  const store = new AgentDefinitionStore({ stateDir: dir })
  void store.load()
  const app = new Hono()
  app.route(BASE, buildAgentDefinitionsRouter(store))
  return { app, store }
}
function def(name: string) {
  return { name, description: 'Reviews', prompt: 'You are a reviewer.', enabled: true, createdAt: 1, updatedAt: 1 }
}

describe('agent-definition routes (legacy read-only surface)', () => {
  it('lists stored definitions', async () => {
    const { app, store } = makeApp()
    store.upsert(def('reviewer'))
    const res = await app.request(BASE)
    expect(res.status).toBe(200)
    expect((await res.json() as { agents: unknown[] }).agents).toHaveLength(1)
  })

  it.each(['POST', 'PUT', 'DELETE'])('answers %s writes with 410 Gone', async (method) => {
    const { app } = makeApp()
    const path = method === 'POST' ? BASE : `${BASE}/reviewer`
    const res = await app.request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'DELETE' ? undefined : JSON.stringify({ data: def('reviewer') }),
    })
    expect(res.status).toBe(410)
    expect(await res.text()).toContain('YAML presets')
  })
})
