// Typed RPC contract shared by the computer-use service (ctx.rpc.register) and
// the panel client (host.rpc). Browser-safe: no Node imports.

import { defineRpc, rpcSchema } from '@claude-react-web/plugin-api/rpc'
import type {
  PanelPreview,
  PanelStatus,
  ScreenStreamTarget,
  ScreenStreamView,
  SessionAppView,
  WatchRuleView,
} from './rpc-types.js'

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

function optionalStringArray(o: Params, key: string): string[] | undefined {
  const v = o[key]
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.some((item) => typeof item !== 'string')) {
    throw new Error(`${key} must be an array of strings`)
  }
  return v as string[]
}

const output = <T>() => rpcSchema<T>((value) => value as T)

export const ComputerUseRpc = defineRpc({
  id: 'computer-use',
  methods: {
    status: {
      scope: 'session',
      input: noParams,
      output: output<PanelStatus>(),
    },
    sessionApps: {
      scope: 'session',
      input: noParams,
      output: output<SessionAppView[]>(),
    },
    preview: {
      scope: 'session',
      input: params<{ captureId?: string }>((o) => {
        const captureId = optionalString(o, 'captureId')
        return captureId === undefined ? {} : { captureId }
      }),
      output: output<PanelPreview | null>(),
    },
    rules: {
      scope: 'session',
      input: noParams,
      output: output<WatchRuleView[]>(),
    },
    setRule: {
      scope: 'session',
      input: params<{ selector?: unknown; intervalMs?: number; ttlMs?: number }>((o) => {
        const intervalMs = optionalNumber(o, 'intervalMs')
        const ttlMs = optionalNumber(o, 'ttlMs')
        return {
          selector: o.selector,
          ...(intervalMs === undefined ? {} : { intervalMs }),
          ...(ttlMs === undefined ? {} : { ttlMs }),
        }
      }),
      output: output<WatchRuleView>(),
    },
    deleteRule: {
      scope: 'session',
      input: params((o) => ({ ruleId: requiredString(o, 'ruleId') })),
      output: output<{ ok: true; changed: boolean }>(),
    },
    streamStart: {
      scope: 'session',
      input: params<{ target?: ScreenStreamTarget; monitorId?: string; fps?: number }>((o) => {
        const target = o.target
        if (target !== undefined && target !== 'desktop' && target !== 'monitor') {
          throw new Error('target must be "desktop" or "monitor"')
        }
        const monitorId = optionalString(o, 'monitorId')
        const fps = optionalNumber(o, 'fps')
        return {
          ...(target === undefined ? {} : { target: target as ScreenStreamTarget }),
          ...(monitorId === undefined ? {} : { monitorId }),
          ...(fps === undefined ? {} : { fps }),
        }
      }),
      output: output<ScreenStreamView | null>(),
    },
    streamStop: {
      scope: 'session',
      input: noParams,
      output: output<{ ok: true; stream: ScreenStreamView | null }>(),
    },
    clearOverlay: {
      scope: 'session',
      input: params<{ ids?: string[] }>((o) => {
        const ids = optionalStringArray(o, 'ids')
        return ids === undefined ? {} : { ids }
      }),
      output: output<{ ok: true; cleared: number }>(),
    },
    revokeSession: {
      scope: 'session',
      input: params((o) => ({ appId: requiredString(o, 'appId') })),
      output: output<{ ok: true; changed: boolean }>(),
    },
  },
})
