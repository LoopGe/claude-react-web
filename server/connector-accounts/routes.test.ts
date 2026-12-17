import { describe, expect, it, vi } from 'vitest'
import { buildConnectorAccountRouter } from './routes.js'
import {
  ConnectorAccountRegistry,
  type ConnectorAccountSource,
  type ConnectorOperationControl,
  type ConnectorOperationContext,
} from './registry.js'

function source() {
  let control: ConnectorOperationControl | null = null
  let context: ConnectorOperationContext | null = null
  const src: ConnectorAccountSource = {
    key: 'mcp:acme',
    pluginId: 'com.acme.connector',
    snapshot: () => ({
      phase: control ? 'connecting' : 'disconnected',
      buttons: control
        ? [{ id: 'cancel', action: { kind: 'cancel' } }]
        : [{ id: 'connect', action: { kind: 'start', operation: 'connect' } }],
      activation: { operation: 'connect' },
    }),
    observe: () => () => {},
    perform: (operation, c, ctx) => {
      control = c
      context = ctx
      if (operation === 'connect') return // stays running (authorization in flight)
    },
    cancel: vi.fn(() => true),
  }
  return {
    source: src,
    control: () => control,
    context: () => context,
  }
}

async function call(
  app: ReturnType<typeof buildConnectorAccountRouter>,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return app.request(`http://localhost:3456${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

describe('connector account routes', () => {
  it('lists accounts and one account by key', async () => {
    const registry = new ConnectorAccountRegistry()
    const fake = source()
    registry.register(fake.source)
    const app = buildConnectorAccountRouter(registry)

    const list = await call(app, 'GET', '/')
    expect(list.status).toBe(200)
    expect((await list.json() as { accounts: unknown[] }).accounts).toHaveLength(1)

    const encoded = encodeURIComponent('mcp:acme')
    const one = await call(app, 'GET', `/${encoded}`)
    expect(one.status).toBe(200)
    expect((await one.json() as { account: { key: string } }).account.key).toBe('mcp:acme')

    expect((await call(app, 'GET', '/missing')).status).toBe(404)
    registry.dispose()
  })

  it('starts an operation with the request origin as baseUrl and maps conflicts', async () => {
    const registry = new ConnectorAccountRegistry()
    const fake = source()
    registry.register(fake.source)
    const app = buildConnectorAccountRouter(registry)
    const key = encodeURIComponent('mcp:acme')

    const bad = await call(app, 'POST', `/${key}/operations`, {})
    expect(bad.status).toBe(400)

    const unknown = await call(app, 'POST', `/${encodeURIComponent('mcp:nope')}/operations`, { operation: 'connect' })
    expect(unknown.status).toBe(404)

    const disallowed = await call(app, 'POST', `/${key}/operations`, { operation: 'sign-out' })
    expect(disallowed.status).toBe(400)

    const started = await call(app, 'POST', `/${key}/operations`, { operation: 'connect' })
    expect(started.status).toBe(200)
    const { operationId } = await started.json() as { operationId: string }
    expect(operationId).toBe(fake.control()?.operationId)
    expect(fake.context()).toEqual({ baseUrl: 'http://localhost:3456' })

    const conflict = await call(app, 'POST', `/${key}/operations`, { operation: 'connect' })
    expect(conflict.status).toBe(409)

    const cancel = await call(app, 'POST', `/${key}/operations/${operationId}/cancel`)
    expect(cancel.status).toBe(200)
    expect(await cancel.json()).toEqual({ cancelled: true })

    const unknownOp = await call(app, 'POST', `/${key}/operations/nope/cancel`)
    expect(unknownOp.status).toBe(404)
    registry.dispose()
  })
})
