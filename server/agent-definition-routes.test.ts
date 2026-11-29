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

describe('agent-definition routes', () => {
  it('lists stored definitions', async () => {
    const { app, store } = makeApp()
    store.upsert(def('reviewer'))
    const res = await app.request(BASE)
    expect(res.status).toBe(200)
    expect((await res.json() as { agents: unknown[] }).agents).toHaveLength(1)
  })
  it('creates a definition and 409s on duplicate name', async () => {
    const { app } = makeApp()
    let res = await app.request(BASE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: def('reviewer') }) })
    expect(res.status).toBe(201)
    res = await app.request(BASE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: def('reviewer') }) })
    expect(res.status).toBe(409)
  })
  it('rejects malformed bodies with 400', async () => {
    const { app } = makeApp()
    const res = await app.request(BASE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: { name: 'x' } }) })
    expect(res.status).toBe(400)
  })
  it('updates an existing definition and 404s on unknown name', async () => {
    const { app, store } = makeApp()
    store.upsert(def('reviewer'))
    const res = await app.request(`${BASE}/reviewer`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: { prompt: 'updated' } }) })
    expect(res.status).toBe(200)
    expect((await res.json() as { agent: { prompt?: string } }).agent.prompt).toBe('updated')
    const miss = await app.request(`${BASE}/nope`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: { prompt: 'x' } }) })
    expect(miss.status).toBe(404)
  })
  it('persists native-only hooks and rejects invalid hook shapes', async () => {
    const { app, store } = makeApp()
    const hooks = { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command' as const, command: 'echo hi' }] }] }
    let res = await app.request(BASE, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: { ...def('hooked'), hooks } }),
    })
    expect(res.status).toBe(201)
    expect(store.get('hooked')?.hooks).toEqual(hooks)
    res = await app.request(BASE, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: { ...def('bad'), hooks: { PreToolUse: 'nope' } } }),
    })
    expect(res.status).toBe(400)
  })

  it('clears hooks when the client sends JSON null', async () => {
    const { app, store } = makeApp()
    store.upsert(def('hooked'))
    const withHooks = { PreToolUse: [{ matcher: '', hooks: [{ type: 'command' as const, command: 'echo hi' }] }] }
    store.upsert({ ...store.get('hooked')!, hooks: withHooks })
    const res = await app.request(`${BASE}/hooked`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: { hooks: null } }),
    })
    expect(res.status).toBe(200)
    expect(store.get('hooked')).not.toHaveProperty('hooks')
  })

  it('deletes a definition', async () => {
    const { app, store } = makeApp()
    store.upsert(def('reviewer'))
    const res = await app.request(`${BASE}/reviewer`, { method: 'DELETE' })
    expect(res.status).toBe(204)
    expect(store.has('reviewer')).toBe(false)
  })

  it('accepts SDK permission modes including dontAsk and auto', async () => {
    const { app } = makeApp()
    for (const pm of ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']) {
      const res = await app.request(BASE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: { ...def(`a-${pm}`), permissionMode: pm } }),
      })
      expect(res.status, `permissionMode=${pm}`).toBe(201)
      const body = await res.json() as { agent: { permissionMode?: string } }
      expect(body.agent.permissionMode).toBe(pm)
    }
  })

  it('400s the legacy non-SDK permissionMode disabled', async () => {
    const { app, store } = makeApp()
    const res = await app.request(BASE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: { ...def('reviewer'), permissionMode: 'disabled' } }),
    })
    expect(res.status).toBe(400)
    expect(store.has('reviewer')).toBe(false)
    const text = await res.text()
    expect(text).toContain('dontAsk')
    expect(text).toContain('auto')
  })

  it('400s when the client sends an invalid optional field rather than silently stripping', async () => {
    const { app, store } = makeApp()
    for (const bad of [
      { memory: 'nope' },
      { effort: 'ultra' },
      { maxTurns: Number.NaN },
      { background: 'yes' },
    ]) {
      const res = await app.request(BASE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: { ...def(`bad-${Object.keys(bad)[0]}`), ...bad } }),
      })
      expect(res.status, JSON.stringify(bad)).toBe(400)
    }
    expect(store.list()).toHaveLength(0)
  })

  it('drops unknown keys on write so they cannot round-trip through disk', async () => {
    const { app, store } = makeApp()
    const res = await app.request(BASE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: { ...def('reviewer'), injected: 'x' } }),
    })
    expect(res.status).toBe(201)
    expect(store.get('reviewer')).not.toHaveProperty('injected')
  })
})
