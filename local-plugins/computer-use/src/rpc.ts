import type { PluginCommandHandler, PluginCommandResult } from '@claude-react-web/plugin-api'
import type { ComputerUseService } from './computer-use-service.js'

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
    if (op !== 'status') throw new Error(`unknown rpc op '${op}'`)
    return {
      type: 'notification',
      invocationId: rpc.invocationId,
      level: 'info',
      content: { kind: 'text', text: JSON.stringify(service.status(rpc.sessionId)) },
    }
  }
}