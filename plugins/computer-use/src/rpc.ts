// Computer-use RPC registration: typed contract handlers over the per-session
// ComputerUseService. Called from the service half's activate(ctx).

import type { PluginCtx, RpcCallContext } from '@claude-react-web/plugin-api'
import type { ComputerUseService } from './computer-use-service.js'
import { ComputerUseRpc } from './rpc-contract.js'

function sessionOf(call: RpcCallContext): string {
  if (!call.sessionId) throw new Error('computer-use rpc requires a session context')
  return call.sessionId
}

export function registerComputerUseRpc(ctx: Pick<PluginCtx, 'rpc'>, service: ComputerUseService) {
  return ctx.rpc.register(ComputerUseRpc, {
    status: (_input, call) => service.status(sessionOf(call)),
    sessionApps: (_input, call) => service.sessionApps(sessionOf(call)),
    preview: (input, call) => service.preview(sessionOf(call), input.captureId),
    rules: (_input, call) => service.listRules(sessionOf(call)),
    setRule: (input, call) =>
      service.setRule(sessionOf(call), {
        selector: input.selector,
        intervalMs: input.intervalMs,
        ttlMs: input.ttlMs,
      }),
    deleteRule: (input, call) => ({
      ok: true as const,
      changed: service.deleteRule(sessionOf(call), input.ruleId),
    }),
    streamStart: (input, call) =>
      service.startStream(sessionOf(call), {
        target: input.target,
        monitorId: input.monitorId,
        fps: input.fps,
      }),
    streamStop: async (_input, call) => ({
      ok: true as const,
      stream: await service.stopStream(sessionOf(call), 'user'),
    }),
    clearOverlay: async (input, call) => ({
      ok: true as const,
      cleared: await service.clearOverlay(sessionOf(call), input.ids),
    }),
    revokeSession: async (input, call) => ({
      ok: true as const,
      changed: await service.revokeSession(sessionOf(call), input.appId),
    }),
  })
}
