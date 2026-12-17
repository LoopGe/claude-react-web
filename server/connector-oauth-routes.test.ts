import { describe, expect, it, vi } from 'vitest'
import { buildConnectorOAuthRouter } from './connector-oauth-routes.js'
import type { ManagedMcpRegistry } from './mcp/managed-registry.js'

function fakeRegistry(opts: { registered?: string[]; finish?: (server: string, code: string, state: string | undefined, redirect: string) => Promise<void> } = {}) {
  const registered = new Set(opts.registered ?? ['linear'])
  const finishAuthorization = vi.fn(opts.finish ?? (async () => {}))
  const abortAuthorization = vi.fn(async () => {})
  const registry = {
    get: (server: string) => registered.has(server),
    finishAuthorization,
    abortAuthorization,
  } as unknown as ManagedMcpRegistry
  const accounts = { failActiveOperation: vi.fn(() => true) }
  return { registry, finishAuthorization, abortAuthorization, accounts }
}

function build(registry: ManagedMcpRegistry, accounts: unknown): ReturnType<typeof buildConnectorOAuthRouter> {
  const app = buildConnectorOAuthRouter(registry, accounts as never)
  appRequest = (path) => Promise.resolve(app.request(`http://localhost${path}`))
  return app
}

function get(query: string): Promise<Response> {
  return appRequest(`/oauth/callback${query}`)
}

let appRequest: (path: string) => Promise<Response>

describe('connector OAuth callback route', () => {
  it('requires a server name and an existing registration', async () => {
    const { registry } = fakeRegistry()
    const app = buildConnectorOAuthRouter(registry)
    appRequest = (path) => Promise.resolve(app.request(`http://localhost${path}`))

    const missing = await get('')
    expect(missing.status).toBe(400)
    const unknown = await get('?server=unknown&code=c')
    expect(unknown.status).toBe(404)
  })

  it('renders a failure page for an OAuth error and for a missing code', async () => {
    const { registry, abortAuthorization, accounts } = fakeRegistry()
    build(registry, accounts)

    const errored = await get('?server=linear&error=access_denied')
    expect(errored.status).toBe(400)
    expect(await errored.text()).toContain('Authorization failed')
    expect(abortAuthorization).toHaveBeenCalledWith('linear')
    expect(accounts.failActiveOperation).toHaveBeenCalledWith('mcp:linear')

    const noCode = await get('?server=linear')
    expect(noCode.status).toBe(400)
    expect(accounts.failActiveOperation).toHaveBeenCalledTimes(2)
  })

  it('finishes authorization with the callback redirect URL and renders success', async () => {
    const { registry, finishAuthorization, accounts } = fakeRegistry()
    build(registry, accounts)

    const res = await get('?server=linear&code=c1&state=s1')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Authorization complete')
    expect(finishAuthorization).toHaveBeenCalledWith(
      'linear',
      'c1',
      's1',
      'http://localhost/api/connectors/oauth/callback?server=linear',
    )
    expect(accounts.failActiveOperation).not.toHaveBeenCalled()
  })

  it('surfaces a finish error as a failure page and fails the running operation', async () => {
    const { registry, abortAuthorization, accounts } = fakeRegistry({
      finish: async () => { throw new Error('Authorization state did not match') },
    })
    build(registry, accounts)

    const res = await get('?server=linear&code=c1&state=bad')
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('Authorization state did not match')
    expect(abortAuthorization).toHaveBeenCalledWith('linear')
    expect(accounts.failActiveOperation).toHaveBeenCalledWith('mcp:linear')
  })
})
