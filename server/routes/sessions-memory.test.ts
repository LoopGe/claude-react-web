import { describe, expect, it, vi } from 'vitest'
import { buildSessionRouter } from './sessions.js'
import type { SessionManager } from '../session-manager.js'
import type { MemoryFileResponse, MemoryStoreResponse } from '../../shared/memory-store.js'

function makeApp() {
  const sm = {
    list: vi.fn(() => []),
    create: vi.fn(() => ({ id: 's1' })),
    mergeMcpServersAsync: vi.fn(async () => undefined),
    setMemorySettings: vi.fn(async () => ({ id: 's1', memory: { autoMemoryEnabled: true } })),
    setPluginSessionSettings: vi.fn(async () => ({ id: 's1', pluginSettings: { 'a.plugin': { enabled: false } } })),
    getMemoryStore: vi.fn(async (): Promise<MemoryStoreResponse> => ({
      available: true,
      ownDir: '/state/native-memory/proj',
      externalStores: [],
      index: { path: '/state/native-memory/proj/MEMORY.md', bytes: 10, lines: 1, truncated: false, mtimeMs: 1 },
      files: [
        { filename: 'alpha.md', path: '/state/native-memory/proj/alpha.md', source: 'own', bytes: 20, mtimeMs: 1, description: 'A', memoryType: 'user' },
      ],
    })),
    readMemoryFile: vi.fn(
      async (_id: string, source: 'own' | string, name: string): Promise<MemoryFileResponse | null> => ({
        source, name, content: 'body', truncated: false, bytes: 4,
      }),
    ),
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

describe('GET /sessions/:id/memory', () => {
  it('returns the store snapshot as-is', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/memory')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { available: boolean; files: Array<{ filename: string }> }
    expect(body.available).toBe(true)
    expect(body.files[0].filename).toBe('alpha.md')
    expect(sm.getMemoryStore).toHaveBeenCalledWith('s1')
  })

  it('passes an unavailable store through (dormant / unsupported)', async () => {
    const { app, sm } = makeApp()
    vi.mocked(sm.getMemoryStore).mockResolvedValueOnce({ available: false, reason: 'dormant' })
    const res = await app.request('/sessions/s1/memory')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ available: false, reason: 'dormant' })
  })
})

describe('GET /sessions/:id/memory/file', () => {
  it('forwards source + name and returns the bounded content', async () => {
    const { app, sm } = makeApp()
    const res = await app.request('/sessions/s1/memory/file?source=own&name=alpha.md')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ source: 'own', name: 'alpha.md', content: 'body' })
    expect(sm.readMemoryFile).toHaveBeenCalledWith('s1', 'own', 'alpha.md')
  })

  it('rejects a missing source, a missing name and a path-shaped name with 400', async () => {
    const { app, sm } = makeApp()
    const badSource = await app.request('/sessions/s1/memory/file?source=&name=alpha.md')
    expect(badSource.status).toBe(400)
    const noName = await app.request('/sessions/s1/memory/file?source=own')
    expect(noName.status).toBe(400)
    for (const name of ['../secret.md', 'nested/a.md', 'a.txt', '%2Fetc%2Fpasswd.md']) {
      const res = await app.request(`/sessions/s1/memory/file?source=own&name=${encodeURIComponent(name)}`)
      expect(res.status).toBe(400)
    }
    expect(sm.readMemoryFile).not.toHaveBeenCalled()
  })

  it('returns 404 when the manager reports the file absent', async () => {
    const { app, sm } = makeApp()
    vi.mocked(sm.readMemoryFile).mockResolvedValueOnce(null)
    const res = await app.request('/sessions/s1/memory/file?source=claude&name=beta.md')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'memory file not found' })
  })
})

describe('POST /sessions/:id/memory', () => {
  it('forwards present keys to sm.setMemorySettings and wraps the session', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions/s1/memory', { autoMemoryEnabled: true, autoMemoryDirectory: '~/mem' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { session: { id: string } }
    expect(body.session.id).toBe('s1')
    expect(sm.setMemorySettings).toHaveBeenCalledWith('s1', { autoMemoryEnabled: true, autoMemoryDirectory: '~/mem' })
  })

  it('forwards null to clear a key', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions/s1/memory', { autoMemoryDirectory: null })
    expect(res.status).toBe(200)
    expect(sm.setMemorySettings).toHaveBeenCalledWith('s1', { autoMemoryDirectory: null })
  })

  it('treats an empty body as a no-op partial', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions/s1/memory', {})
    expect(res.status).toBe(200)
    expect(sm.setMemorySettings).toHaveBeenCalledWith('s1', {})
  })

  it('rejects a non-boolean autoMemoryEnabled', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions/s1/memory', { autoMemoryEnabled: 'yes' })
    expect(res.status).toBe(400)
    expect(sm.setMemorySettings).not.toHaveBeenCalled()
  })

  it('rejects a non-string autoMemoryDirectory', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions/s1/memory', { autoMemoryDirectory: 42 })
    expect(res.status).toBe(400)
    expect(sm.setMemorySettings).not.toHaveBeenCalled()
  })

  it('rejects control characters in autoMemoryDirectory', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions/s1/memory', { autoMemoryDirectory: '/mem\n/../etc' })
    expect(res.status).toBe(400)
    expect(sm.setMemorySettings).not.toHaveBeenCalled()
  })

  it('ignores unrelated body keys', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions/s1/memory', { autoDreamEnabled: true, fastMode: true })
    expect(res.status).toBe(200)
    expect(sm.setMemorySettings).toHaveBeenCalledWith('s1', { autoDreamEnabled: true })
  })
})

describe('POST /sessions/:id/plugin-settings/:pluginId', () => {
  it('forwards the patch to sm.setPluginSessionSettings and wraps the session', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions/s1/plugin-settings/a.plugin', { enabled: false })
    expect(res.status).toBe(200)
    expect(sm.setPluginSessionSettings).toHaveBeenCalledWith('s1', 'a.plugin', { enabled: false })
    expect(await res.json()).toEqual({ session: { id: 's1', pluginSettings: { 'a.plugin': { enabled: false } } } })
  })
})

describe('POST /sessions create-time memory field', () => {
  it('passes a valid memory object through to sm.create', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions', { memory: { autoMemoryEnabled: true, autoDreamEnabled: false } })
    expect(res.status).toBe(201)
    expect(sm.create).toHaveBeenCalledTimes(1)
    // The stub's create signature takes no args, so read the captured calls
    // through an untyped lens.
    const calls = (sm.create as unknown as { mock: { calls: unknown[][] } }).mock.calls
    const opts = calls[0][0] as { memory?: unknown }
    expect(opts.memory).toEqual({ autoMemoryEnabled: true, autoDreamEnabled: false })
  })

  it('rejects a non-boolean autoMemoryEnabled with 400 and does not create', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions', { memory: { autoMemoryEnabled: 1 } })
    expect(res.status).toBe(400)
    expect(sm.create).not.toHaveBeenCalled()
  })

  it('rejects an unknown memory key with 400', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions', { memory: { autoMemoryEnabled: true, bogus: 'x' } })
    expect(res.status).toBe(400)
    expect(sm.create).not.toHaveBeenCalled()
  })

  it('rejects an empty-string autoMemoryDirectory with 400', async () => {
    const { app, sm } = makeApp()
    const res = await post(app, '/sessions', { memory: { autoMemoryDirectory: '  ' } })
    expect(res.status).toBe(400)
    expect(sm.create).not.toHaveBeenCalled()
  })
})
