// Typed RPC contract shared by the computer-use service (ctx.rpc.register) and
// the panel client (host.rpc). Browser-safe: no Node imports.

import {
  defineRpc,
  rpcEmptyInput,
  rpcOptionalNumber,
  rpcOptionalString,
  rpcOptionalStringArray,
  rpcParams,
  rpcPassthroughOutput,
  rpcRequiredString,
} from '@claude-react-web/plugin-api/rpc'
import type {
  PanelPreview,
  PanelStatus,
  ScreenStreamTarget,
  ScreenStreamView,
  SessionAppView,
  WatchRuleView,
} from './rpc-types.js'

export const ComputerUseRpc = defineRpc({
  id: 'computer-use',
  methods: {
    status: {
      scope: 'session',
      input: rpcEmptyInput(),
      output: rpcPassthroughOutput<PanelStatus>(),
    },
    sessionApps: {
      scope: 'session',
      input: rpcEmptyInput(),
      output: rpcPassthroughOutput<SessionAppView[]>(),
    },
    preview: {
      scope: 'session',
      input: rpcParams<{ captureId?: string }>((o) => {
        const captureId = rpcOptionalString(o, 'captureId')
        return captureId === undefined ? {} : { captureId }
      }),
      output: rpcPassthroughOutput<PanelPreview | null>(),
    },
    rules: {
      scope: 'session',
      input: rpcEmptyInput(),
      output: rpcPassthroughOutput<WatchRuleView[]>(),
    },
    setRule: {
      scope: 'session',
      input: rpcParams<{ selector?: unknown; intervalMs?: number; ttlMs?: number }>((o) => {
        const intervalMs = rpcOptionalNumber(o, 'intervalMs')
        const ttlMs = rpcOptionalNumber(o, 'ttlMs')
        return {
          selector: o.selector,
          ...(intervalMs === undefined ? {} : { intervalMs }),
          ...(ttlMs === undefined ? {} : { ttlMs }),
        }
      }),
      output: rpcPassthroughOutput<WatchRuleView>(),
    },
    deleteRule: {
      scope: 'session',
      input: rpcParams<{ ruleId: string }>((o) => ({ ruleId: rpcRequiredString(o, 'ruleId') })),
      output: rpcPassthroughOutput<{ ok: true; changed: boolean }>(),
    },
    streamStart: {
      scope: 'session',
      input: rpcParams<{ target?: ScreenStreamTarget; monitorId?: string; fps?: number }>((o) => {
        const target = o.target
        if (target !== undefined && target !== 'desktop' && target !== 'monitor') {
          throw new Error('target must be "desktop" or "monitor"')
        }
        const monitorId = rpcOptionalString(o, 'monitorId')
        const fps = rpcOptionalNumber(o, 'fps')
        return {
          ...(target === undefined ? {} : { target: target as ScreenStreamTarget }),
          ...(monitorId === undefined ? {} : { monitorId }),
          ...(fps === undefined ? {} : { fps }),
        }
      }),
      output: rpcPassthroughOutput<ScreenStreamView | null>(),
    },
    streamStop: {
      scope: 'session',
      input: rpcEmptyInput(),
      output: rpcPassthroughOutput<{ ok: true; stream: ScreenStreamView | null }>(),
    },
    clearOverlay: {
      scope: 'session',
      input: rpcParams<{ ids?: string[] }>((o) => {
        const ids = rpcOptionalStringArray(o, 'ids')
        return ids === undefined ? {} : { ids }
      }),
      output: rpcPassthroughOutput<{ ok: true; cleared: number }>(),
    },
    revokeSession: {
      scope: 'session',
      input: rpcParams<{ appId: string }>((o) => ({ appId: rpcRequiredString(o, 'appId') })),
      output: rpcPassthroughOutput<{ ok: true; changed: boolean }>(),
    },
  },
})
