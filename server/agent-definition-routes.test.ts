import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import { PresetStore } from './preset-store.js'
import { buildAgentDefinitionsRouter } from './agent-definition-routes.js'
import { tempDir, rmRf, json } from './__test-utils__/index.js'

// Build the router as app.ts does, mounted under /api/agent-definitions, so
// the test exercises the real composed surface rather than the isolated router.
const BASE = '/api/agent-definitions'

const BUILTIN = `version: 1
name: reviewer
enabled: true
description: Reviews code
prompt: You are a reviewer.
`

describe('agent-definition routes (legacy read-only surface)', () => {
  let dir: string
  let store: PresetStore
  let app: Hono

  beforeEach(async () => {
    dir = tempDir('cw-adr')
    store = new PresetStore({ stateDir: dir, builtins: [BUILTIN] })
    await store.load()
    app = new Hono()
    app.route(BASE, buildAgentDefinitionsRouter(store))
  })

  afterEach(() => {
    rmRf(dir)
  })

  it('lists the compiled agents from the preset store', async () => {
    const res = await app.request(BASE)
    expect(res.status).toBe(200)
    const agents = (await json(res)).agents as Array<Record<string, unknown>>
    expect(agents).toHaveLength(1)
    expect(agents[0]).toMatchObject({ name: 'reviewer', description: 'Reviews code', enabled: true })
    expect(agents[0].prompt).toBe('You are a reviewer.')
  })

  it.each(['POST', 'PUT', 'DELETE'])('answers %s writes with 410 Gone', async (method) => {
    const path = method === 'POST' ? BASE : `${BASE}/reviewer`
    const res = await app.request(path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'DELETE' ? undefined : JSON.stringify({ data: {} }),
    })
    expect(res.status).toBe(410)
    expect(await res.text()).toContain('YAML presets')
  })
})