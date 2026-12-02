import type { PluginToolServerProvider } from '../../../server/tool-servers/types.js'

export interface GitToolsActivateCtx {
  tools: {
    z: typeof import('zod')
    defineTool: (def: PluginToolDefinition) => PluginToolDefinition
    register(serverId: string, provider: PluginToolServerProvider): {
      serverId: string
      leaseId: string
      active: boolean
      dispose(): void
    }
  }
}

export function activate(ctx: GitToolsActivateCtx): Promise<void>
