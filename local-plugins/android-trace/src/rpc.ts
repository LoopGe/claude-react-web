// Trace RPC registration: typed contract handlers over the per-session
// TraceService. Called from the service half's activate(ctx).

import type { PluginCtx, RpcCallContext } from '@claude-react-web/plugin-api'
import type { TraceService } from './trace-service.js'
import { TraceRpc } from './rpc-contract.js'

function sessionOf(call: RpcCallContext): { sessionId: string; cwd: string } {
  if (!call.sessionId || !call.session) throw new Error('trace rpc requires a session context')
  return { sessionId: call.sessionId, cwd: call.session.cwd }
}

export function registerTraceRpc(ctx: Pick<PluginCtx, 'rpc'>, service: TraceService) {
  return ctx.rpc.register(TraceRpc, {
    status: (_input, call) => service.status(sessionOf(call).sessionId),
    list: (_input, call) => service.list(sessionOf(call).sessionId),
    open: (input, call) => service.open(sessionOf(call).sessionId, sessionOf(call).cwd, input.path),
    summary: (input, call) => service.summary(sessionOf(call).sessionId, input.traceId),
    dataSources: (input, call) => service.dataSources(sessionOf(call).sessionId, input.traceId),
    sql: (input, call) =>
      service.sql(sessionOf(call).sessionId, {
        sql: input.sql,
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.traceId === undefined ? {} : { traceId: input.traceId }),
      }),
    activity: (_input, call) => service.activity(sessionOf(call).sessionId),
    close: (input, call) => service.close(sessionOf(call).sessionId, input.traceId),
  })
}
