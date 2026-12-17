// Connector-account adapter for host-managed MCP servers.
//
// Turns a ManagedMcpRegistry server's status into the shared account view:
// needs-auth -> disconnected (Connect), connected -> connected (Reconnect /
// Sign out), failed -> unavailable (Retry); an in-flight OAuth attempt is a
// running `connect` operation that waits for the callback to authorize it.

import { mcpAccountKey } from '../../shared/app-plugins/connector.js'
import type { ConnectorAccountDisplay } from '../../shared/app-plugins/connector.js'
import type { ManagedMcpRegistry } from '../mcp/managed-registry.js'
import type {
  ConnectorAccountSource,
  ConnectorOperationControl,
} from './registry.js'

export function createMcpAccountSource(
  mcpRegistry: ManagedMcpRegistry,
  server: string,
  pluginId: string,
): ConnectorAccountSource {
  let active: { id: string; control: ConnectorOperationControl } | null = null
  let authOffered = false

  const source: ConnectorAccountSource = {
    key: mcpAccountKey(server),
    pluginId,
    snapshot(): ConnectorAccountDisplay {
      if (active) {
        return {
          phase: 'connecting',
          buttons: [
            { id: 'cancel', action: { kind: 'cancel' } },
            ...(authOffered ? [{ id: 'open-auth', action: { kind: 'open-auth' as const } }] : []),
          ],
        }
      }
      const status = mcpRegistry.status(server)
      switch (status) {
        case 'needs-auth':
          return {
            phase: 'disconnected',
            buttons: [{ id: 'connect', action: { kind: 'start', operation: 'connect' } }],
            activation: { operation: 'connect' },
          }
        case 'pending':
          return { phase: 'checking', buttons: [] }
        case 'connected':
          return {
            phase: 'connected',
            buttons: [
              { id: 'connect', action: { kind: 'start', operation: 'connect' } },
              { id: 'sign-out', action: { kind: 'start', operation: 'sign-out' } },
            ],
          }
        case 'failed': {
          const error = mcpRegistry.error(server)
          return {
            phase: 'unavailable',
            ...(error !== undefined ? { detail: error } : {}),
            buttons: [{ id: 'retry', action: { kind: 'start', operation: 'retry' } }],
          }
        }
        default:
          return { phase: 'unavailable', buttons: [] }
      }
    },
    observe(listener) {
      return mcpRegistry.observeServer(server, listener)
    },
    perform(operation, control, context) {
      if (operation === 'connect') {
        active = { id: control.operationId, control }
        authOffered = false
        return (async () => {
          const baseUrl = context.baseUrl
          if (!baseUrl) throw new Error('connect requires a Host base URL')
          const redirect = new URL('/api/connectors/oauth/callback', baseUrl)
          redirect.searchParams.set('server', server)
          control.stage('starting')
          const started = await mcpRegistry.startAuthorization(server, redirect.toString())
          if (control.signal.aborted) return
          if (!control.offerAuthorization(started.authorizationUrl)) {
            await mcpRegistry.abortAuthorization(server).catch(() => undefined)
            control.fail()
            return
          }
          authOffered = true
          control.stage('authorizing')
        })()
      }
      if (operation === 'sign-out') {
        return mcpRegistry.signOut(server).then(() => {
          control.succeed()
        })
      }
      if (operation === 'retry') {
        return mcpRegistry.retry(server).then(() => {
          if (mcpRegistry.status(server) === 'connected') control.succeed()
          else control.fail()
        })
      }
      throw new Error(`unsupported MCP connector operation '${operation}'`)
    },
    cancel(operationId) {
      if (!active || active.id !== operationId) return false
      void mcpRegistry.abortAuthorization(server).catch(() => undefined)
      return true
    },
    operationSettled(operationId) {
      if (active?.id === operationId) {
        active = null
        authOffered = false
      }
    },
  }

  // The OAuth callback completes asynchronously through the managed registry;
  // settle the running connect operation from the registry event.
  const offAuthorized = mcpRegistry.subscribe((change) => {
    if (change.server !== server || change.reason !== 'authorized') return
    const control = active?.control
    if (!control) return
    if (change.status === 'connected') control.succeed()
    else control.fail()
  })

  source.dispose = () => {
    offAuthorized()
    active = null
    authOffered = false
  }

  return source
}
