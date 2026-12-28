import type { PluginCommandHandler, PluginCommandResult } from '@claude-react-web/plugin-api'
import type { ComputerUseService } from './computer-use-service.js'
import { paramsOf, requireString, textNotification } from './command-utils.js'

interface RpcContext {
  invocationId: string
  source: string
  sessionId?: string
  op?: unknown
}

export function createComputerUseRpc(service: ComputerUseService): PluginCommandHandler {
  return async (context): Promise<PluginCommandResult> => {
    const rpc = context as unknown as RpcContext
    if (rpc.source !== 'session' || typeof rpc.sessionId !== 'string') {
      throw new Error('computer-use rpc requires a session context')
    }
    const op = typeof rpc.op === 'string' ? rpc.op : ''
    const params = paramsOf(context)
    let data: unknown
    switch (op) {
      case 'status':
        data = service.status(rpc.sessionId)
        break
      case 'sessionApps':
        data = await service.sessionApps(rpc.sessionId)
        break
      case 'preview':
        data = service.preview(rpc.sessionId, params.captureId)
        break
      case 'rules':
        data = service.listRules(rpc.sessionId)
        break
      case 'setRule':
        data = service.setRule(rpc.sessionId, {
          selector: params.selector,
          intervalMs: params.intervalMs,
          ttlMs: params.ttlMs,
        })
        break
      case 'deleteRule':
        data = { ok: true, changed: service.deleteRule(rpc.sessionId, requireString(params, 'ruleId')) }
        break
      case 'streamStart':
        data = await service.startStream(rpc.sessionId, {
          target: params.target,
          monitorId: params.monitorId,
          fps: params.fps,
        })
        break
      case 'streamStop':
        data = { ok: true, stream: await service.stopStream(rpc.sessionId, 'user') }
        break
      case 'clearOverlay':
        data = { ok: true, cleared: await service.clearOverlay(rpc.sessionId, params.ids) }
        break
      case 'revokeSession':
        data = {
          ok: true,
          changed: await service.revokeSession(rpc.sessionId, requireString(params, 'appId')),
        }
        break
      default:
        throw new Error(`unknown rpc op '${op}'`)
    }
    return textNotification(rpc.invocationId, data)
  }
}