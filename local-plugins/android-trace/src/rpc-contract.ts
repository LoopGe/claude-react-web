// Typed RPC contract shared by the trace service half (ctx.rpc.register) and
// the panel client half (host.rpc). Browser-safe: type-only imports only.

import { defineRpc, rpcSchema } from '@claude-react-web/plugin-api/rpc'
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

type Params = Record<string, unknown>

const params = <T>(read: (value: Params) => T) =>
  rpcSchema<T>((value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('params must be an object')
    }
    return read(value as Params)
  })

const noParams = rpcSchema<void>((value) => {
  if (value === undefined) return undefined
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) {
    return undefined
  }
  throw new Error('params must be empty')
})

function optionalString(o: Params, key: string): string | undefined {
  const v = o[key]
  if (v === undefined) return undefined
  if (typeof v !== 'string') throw new Error(`${key} must be a string`)
  return v
}

function requiredString(o: Params, key: string): string {
  const v = o[key]
  if (typeof v !== 'string' || v.length === 0) throw new Error(`${key} is required`)
  return v
}

function optionalNumber(o: Params, key: string): number | undefined {
  const v = o[key]
  if (v === undefined) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${key} must be a number`)
  return v
}

const output = <T>() => rpcSchema<T>((value) => value as T)

export const TraceRpc = defineRpc({
  id: 'trace',
  methods: {
    status: { scope: 'session', input: noParams, output: output<TraceStatusView>() },
    list: { scope: 'session', input: noParams, output: output<TraceListView>() },
    open: {
      scope: 'session',
      input: params<{ path: string }>((o) => ({ path: requiredString(o, 'path') })),
      output: output<OpenedTrace>(),
    },
    summary: {
      scope: 'session',
      input: params<{ traceId?: string }>((o) => {
        const traceId = optionalString(o, 'traceId')
        return traceId === undefined ? {} : { traceId }
      }),
      output: output<TraceSummaryView>(),
    },
    dataSources: {
      scope: 'session',
      input: params<{ traceId?: string }>((o) => {
        const traceId = optionalString(o, 'traceId')
        return traceId === undefined ? {} : { traceId }
      }),
      output: output<DataSourcesView>(),
    },
    sql: {
      scope: 'session',
      input: params<{ sql: string; limit?: number; traceId?: string }>((o) => {
        const limit = optionalNumber(o, 'limit')
        const traceId = optionalString(o, 'traceId')
        return {
          sql: requiredString(o, 'sql'),
          ...(limit === undefined ? {} : { limit }),
          ...(traceId === undefined ? {} : { traceId }),
        }
      }),
      output: output<SqlView>(),
    },
    activity: { scope: 'session', input: noParams, output: output<ActivityEntry[]>() },
    close: {
      scope: 'session',
      input: params<{ traceId?: string }>((o) => {
        const traceId = optionalString(o, 'traceId')
        return traceId === undefined ? {} : { traceId }
      }),
      output: output<CloseView>(),
    },
  },
})
