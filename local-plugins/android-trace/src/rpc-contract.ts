// Typed RPC contract shared by the trace service half (ctx.rpc.register) and
// the panel client half (host.rpc). Browser-safe: type-only imports only.

import {
  defineRpc,
  rpcEmptyInput,
  rpcOptionalNumber,
  rpcOptionalString,
  rpcParams,
  rpcPassthroughOutput,
  rpcRequiredString,
} from '@claude-react-web/plugin-api/rpc'
import type {
  ActivityEntry,
  DataSourcesView,
  OpenedTrace,
  SqlView,
  TraceListView,
  TraceStatusView,
  TraceSummaryView,
  CloseView,
} from './trace-service.js'

export const TraceRpc = defineRpc({
  id: 'trace',
  methods: {
    status: { scope: 'session', input: rpcEmptyInput(), output: rpcPassthroughOutput<TraceStatusView>() },
    list: { scope: 'session', input: rpcEmptyInput(), output: rpcPassthroughOutput<TraceListView>() },
    open: {
      scope: 'session',
      input: rpcParams<{ path: string }>((o) => ({ path: rpcRequiredString(o, 'path') })),
      output: rpcPassthroughOutput<OpenedTrace>(),
    },
    summary: {
      scope: 'session',
      input: rpcParams<{ traceId?: string }>((o) => {
        const traceId = rpcOptionalString(o, 'traceId')
        return traceId === undefined ? {} : { traceId }
      }),
      output: rpcPassthroughOutput<TraceSummaryView>(),
    },
    dataSources: {
      scope: 'session',
      input: rpcParams<{ traceId?: string }>((o) => {
        const traceId = rpcOptionalString(o, 'traceId')
        return traceId === undefined ? {} : { traceId }
      }),
      output: rpcPassthroughOutput<DataSourcesView>(),
    },
    sql: {
      scope: 'session',
      input: rpcParams<{ sql: string; limit?: number; traceId?: string }>((o) => {
        const limit = rpcOptionalNumber(o, 'limit')
        const traceId = rpcOptionalString(o, 'traceId')
        return {
          sql: rpcRequiredString(o, 'sql'),
          ...(limit === undefined ? {} : { limit }),
          ...(traceId === undefined ? {} : { traceId }),
        }
      }),
      output: rpcPassthroughOutput<SqlView>(),
    },
    activity: { scope: 'session', input: rpcEmptyInput(), output: rpcPassthroughOutput<ActivityEntry[]>() },
    close: {
      scope: 'session',
      input: rpcParams<{ traceId?: string }>((o) => {
        const traceId = rpcOptionalString(o, 'traceId')
        return traceId === undefined ? {} : { traceId }
      }),
      output: rpcPassthroughOutput<CloseView>(),
    },
  },
})
