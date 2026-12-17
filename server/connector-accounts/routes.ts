// REST surface for connector accounts. Mounted at /api/connector-accounts.
// State changes are pushed to every connected browser over the WS channel;
// this router only reads the snapshot and starts/cancels operations.

import { Hono } from 'hono'
import { HttpError, createErrorHandler } from '../errors.js'
import { safeJson } from '../routes/index.js'
import { ConnectorAccountError, type ConnectorAccountRegistry } from './registry.js'

function mapAccountError(err: unknown): unknown {
  if (!(err instanceof ConnectorAccountError)) return err
  const status =
    err.code === 'not-found' || err.code === 'operation-not-found' ? 404
      : err.code === 'conflict' ? 409
        : 400
  return new HttpError(status, err.message)
}

export function buildConnectorAccountRouter(accounts: ConnectorAccountRegistry): Hono {
  const app = new Hono()
  app.onError(createErrorHandler('[connector-accounts]'))

  app.get('/', (c) => c.json({ accounts: accounts.list() }))

  app.get('/:key', (c) => {
    const account = accounts.get(c.req.param('key'))
    if (!account) throw new HttpError(404, `connector account '${c.req.param('key')}' not found`)
    return c.json({ account })
  })

  app.post('/:key/operations', async (c) => {
    const body = await safeJson<{ operation?: unknown }>(c.req)
    if (typeof body.operation !== 'string' || body.operation.trim() === '') {
      throw new HttpError(400, 'operation is required')
    }
    const baseUrl = new URL(c.req.url).origin
    try {
      const { operationId } = accounts.startOperation(c.req.param('key'), body.operation.trim(), { baseUrl })
      return c.json({ operationId })
    } catch (err) {
      throw mapAccountError(err)
    }
  })

  app.post('/:key/operations/:operationId/cancel', (c) => {
    try {
      const cancelled = accounts.cancelOperation(c.req.param('key'), c.req.param('operationId'))
      return c.json({ cancelled })
    } catch (err) {
      throw mapAccountError(err)
    }
  })

  return app
}
