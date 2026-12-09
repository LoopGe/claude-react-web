// The session RPC command. The host route invokes this command only because
// the manifest declares it `clientData: true`; the handler returns JSON text
// (not a host-rendered result) that the route unwraps for the panel.

import type { PluginCommandResult, PluginCtx, SessionCommandContext } from '@claude-react-web/plugin-api'
import type { TraceService } from './trace-service.js'

type RpcContext = SessionCommandContext & { op?: unknown; params?: unknown }

function paramsOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function requiredString(value: unknown, name: string): string {
  const text = optionalString(value)
  if (!text) throw new Error(`${name} is required`)
  return text
}

export function registerTraceRpc(ctx: PluginCtx, service: TraceService): void {
  ctx.commands.register('rpc', async (context): Promise<PluginCommandResult> => {
    if (context.source !== 'session') throw new Error('trace rpc requires a session context')
    const rpc = context as RpcContext
    const op = optionalString(rpc.op)
    if (!op) throw new Error('op is required')
    const params = paramsOf(rpc.params)
    const sessionId = rpc.sessionId

    let data: unknown
    switch (op) {
      case 'status':
        data = service.status(sessionId)
        break
      case 'list':
        data = service.list(sessionId)
        break
      case 'open':
        data = await service.open(sessionId, rpc.session.cwd, requiredString(params.path, 'path'))
        break
      case 'summary':
        data = service.summary(sessionId, optionalString(params.traceId))
        break
      case 'dataSources':
        data = service.dataSources(sessionId, optionalString(params.traceId))
        break
      case 'sql':
        data = await service.sql(sessionId, {
          sql: requiredString(params.sql, 'sql'),
          limit: typeof params.limit === 'number' ? params.limit : undefined,
          traceId: optionalString(params.traceId),
        })
        break
      case 'activity':
        data = service.activity(sessionId)
        break
      case 'close':
        data = service.close(sessionId, optionalString(params.traceId))
        break
      default:
        throw new Error(`unknown rpc op '${op}'`)
    }

    return {
      type: 'notification',
      invocationId: context.invocationId,
      level: 'info',
      content: { kind: 'text', text: JSON.stringify(data) },
    }
  })
}