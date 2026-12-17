// OAuth callback for plugin-managed (connector) MCP servers. Mirrors the
// user-config MCP callback: the provider state lives on the managed server,
// the state query is checked, and the token exchange lands in ManagedMcpStore.
// Any failure also aborts the attempt and fails the running account operation
// so the Plugin Center UI never stays stuck on "connecting".

import { Hono } from 'hono'
import { HttpError, createErrorHandler } from './errors.js'
import { renderOAuthResultPage } from './mcp-routes.js'
import type { ManagedMcpRegistry } from './mcp/managed-registry.js'
import type { ConnectorAccountRegistry } from './connector-accounts/registry.js'
import { mcpAccountKey } from '../shared/app-plugins/connector.js'

export function buildConnectorOAuthRouter(
  registry: ManagedMcpRegistry,
  accounts?: ConnectorAccountRegistry,
): Hono {
  const app = new Hono()
  app.onError(createErrorHandler('[connectors]'))

  async function failAttempt(server: string): Promise<void> {
    await registry.abortAuthorization(server).catch(() => undefined)
    accounts?.failActiveOperation(mcpAccountKey(server))
  }

  app.get('/oauth/callback', async (c) => {
    const server = c.req.query('server')
    const code = c.req.query('code')
    const error = c.req.query('error')
    const state = c.req.query('state')
    if (!server) throw new HttpError(400, 'server is required')
    if (!registry.get(server)) throw new HttpError(404, `MCP connector "${server}" is not registered`)
    if (error) {
      await failAttempt(server)
      return c.html(renderOAuthResultPage(false, `Authorization failed: ${error}`), 400)
    }
    if (!code) {
      await failAttempt(server)
      throw new HttpError(400, 'code is required')
    }
    const redirectUrl = new URL('/api/connectors/oauth/callback', c.req.url)
    redirectUrl.searchParams.set('server', server)
    try {
      await registry.finishAuthorization(server, code, state, redirectUrl.toString())
    } catch (err) {
      await failAttempt(server)
      return c.html(renderOAuthResultPage(false, (err as Error).message), 400)
    }
    return c.html(renderOAuthResultPage(true, `MCP connector "${server}" is authorized.`))
  })

  return app
}
