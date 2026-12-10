import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { buildContributionSourceRouter } from './contribution-sources.js'
import { ContributionRegistry } from '../session-contributions/registry.js'
import { createErrorHandler, HttpError } from '../errors.js'

function harness() {
  const registry = new ContributionRegistry()
  registry.register({
    id: 'demo:marketplace:a',
    trust: 'third-party',
    priority: 1000,
    kinds: ['command'],
    selectionKey: 'plug@market',
    list: async () => ({ namespace: 'demo' }),
    describe: () => ({ name: 'Demo plugin', description: 'd', mcpServers: ['srv'] }),
  })
  const sm = {
    get: vi.fn((id: string) => {
      if (id === 'missing') throw new HttpError(404, 'session not found')
      return { id, enabledPlugins: undefined as string[] | undefined }
    }),
    setContributionSelection: vi.fn(async (id: string, tokens: string[] | undefined) => ({
      id,
      enabledPlugins: tokens,
    })),
    reloadPlugins: vi.fn(async () => ({ skills: [] })),
  }
  const app = new Hono()
  app.onError(createErrorHandler('[test]'))
  app.route('/', buildContributionSourceRouter(sm as never, registry))
  return { app, sm }
}

function post(app: Hono, path: string, body: unknown): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
}

describe('contribution-source routes', () => {
  it('lists the global catalog with descriptors', async () => {
    const { app } = harness()
    const res = await app.request('/contribution-sources')
    expect(res.status).toBe(200)
    const body = await res.json() as { sources: Array<Record<string, unknown>> }
    expect(body.sources).toEqual([
      expect.objectContaining({
        sourceId: 'demo:marketplace:a',
        selectionKey: 'plug@market',
        name: 'Demo plugin',
        description: 'd',
        mcpServers: ['srv'],
        trust: 'third-party',
      }),
    ])
  })

  it('lists one session and 404s an unknown session', async () => {
    const { app, sm } = harness()
    const ok = await app.request('/sessions/s1/contribution-sources')
    expect(ok.status).toBe(200)
    expect(sm.get).toHaveBeenCalledWith('s1')
    const missing = await app.request('/sessions/missing/contribution-sources')
    expect(missing.status).toBe(404)
  })

  it('toggles an opaque token against the effective base', async () => {
    const { app, sm } = harness()
    // No pinned selection: base = every registered token.
    const on = await post(app, '/sessions/s1/contribution-sources/plug%40market/toggle', { enabled: true })
    expect(on.status).toBe(200)
    expect(sm.setContributionSelection).toHaveBeenCalledWith('s1', ['plug@market'])

    const off = await post(app, '/sessions/s1/contribution-sources/plug%40market/toggle', { enabled: false })
    expect(off.status).toBe(200)
    expect(sm.setContributionSelection).toHaveBeenLastCalledWith('s1', [])
  })

  it('rejects a missing enabled flag', async () => {
    const { app } = harness()
    const res = await post(app, '/sessions/s1/contribution-sources/plug%40market/toggle', {})
    expect(res.status).toBe(400)
  })

  it('reloads through the provider', async () => {
    const { app, sm } = harness()
    const res = await post(app, '/sessions/s1/contribution-sources/reload', {})
    expect(res.status).toBe(200)
    expect(sm.reloadPlugins).toHaveBeenCalledWith('s1')
  })
})