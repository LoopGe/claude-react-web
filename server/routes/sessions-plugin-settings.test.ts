import { describe, expect, it, vi } from 'vitest'
import { buildSessionRouter } from './sessions.js'
import type { SessionManager } from '../session-manager.js'

function makeApp() {
  const sm = {
    list: vi.fn(() => []),
    create: vi.fn(() => ({ id: 's1' })),
    mergeMcpServersAsync: vi.fn(async () => undefined),
    setPluginSessionSettings: vi.fn(async () => ({ id: 's1', pluginSettings: { 'a.plugin': { enabled: false } } })),
  }
  return { app: buildSessionRouter(sm as unknown as SessionManager), sm }
}

function post(app: ReturnType<typeof makeApp>['app'], path: string, body: unknown) {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /sessions/:id/plugin-settings/:pluginId', () => {
  it('forwards the patch to sm.setPluginSessionSettings and wraps the session', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions/s1/plugin-settings/a.plugin', { enabled: false })
    expect(res.status).toBe(200)
    expect(sm.setPluginSessionSettings).toHaveBeenCalledWith('s1', 'a.plugin', { enabled: false })
    expect(await res.json()).toEqual({ session: { id: 's1', pluginSettings: { 'a.plugin': { enabled: false } } } })
  })
})

describe('legacy per-session memory routes', () => {
  it('POST /sessions/:id/memory is gone (404)', async () => {
    const { app } = makeApp()
    const res = await post(app, '/sessions/s1/memory', { autoMemoryEnabled: true })
    expect(res.status).toBe(404)
  })

  it('GET /sessions/:id/memory is gone (404)', async () => {
    const { app } = makeApp()
    const res = await app.request('/sessions/s1/memory')
    expect(res.status).toBe(404)
  })

  it('GET /sessions/:id/memory/file is gone (404)', async () => {
    const { app } = makeApp()
    const res = await app.request('/sessions/s1/memory/file?source=own&name=alpha.md')
    expect(res.status).toBe(404)
  })
})
