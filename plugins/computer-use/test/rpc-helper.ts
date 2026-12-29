// Test helper: register the computer-use RPC contract into a fake ctx and
// invoke its handlers with the same input validation the host performs.

import type { RpcContract } from '@claude-react-web/plugin-api/rpc'
import { validateRpcSchema } from '../../../shared/app-plugins/rpc.js'
import type { ComputerUseService } from '../src/computer-use-service.js'
import { registerComputerUseRpc } from '../src/rpc.js'

type Handler = (input: unknown, call: unknown) => unknown | Promise<unknown>

export function makeComputerUseRpc(service: ComputerUseService) {
  let handlers: Record<string, Handler> | null = null
  let contract: RpcContract | null = null
  const ctx = {
    rpc: {
      register: (registered: RpcContract, map: Record<string, Handler>) => {
        contract = registered
        handlers = map
        return { dispose() {}, events: { emit() {} } }
      },
    },
  } as never
  registerComputerUseRpc(ctx, service)
  if (!handlers || !contract) throw new Error('computer-use rpc did not register')

  return async (op: string, params?: Record<string, unknown>, sessionId = 'sess-1'): Promise<unknown> => {
    const handler = handlers![op]
    const def = contract!.methods[op]
    if (!handler || !def) throw new Error(`unknown rpc op '${op}'`)
    const check = await validateRpcSchema(def.input, params ?? {})
    if (!check.ok) throw new Error(check.issues.join('; '))
    const call = {
      invocationId: 'inv',
      pluginId: 'computer-use.claude-react-web',
      rpcId: contract!.id,
      method: op,
      sessionId,
      session: { provider: 'native', cwd: 'C:\\work' },
      signal: new AbortController().signal,
      error: (type: string, message: string, data?: unknown) =>
        Object.assign(new Error(message), { name: 'RpcHandlerError', type, data }),
    }
    const output = await handler(check.value, call)
    const outCheck = await validateRpcSchema(def.output, output)
    if (!outCheck.ok) throw new Error(`invalid output: ${outCheck.issues.join('; ')}`)
    return outCheck.value
  }
}
