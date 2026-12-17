import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { definePlugin, defineToolServer } from '@claude-react-web/plugin-api'
import { ComputerUseService } from './computer-use-service.js'
import { createComputerUseAdminCommands } from './admin.js'
import { createComputerUseRpc } from './rpc.js'
import { buildComputerUseTools } from './tools.js'

export const PLUGIN_ID = 'dev.example.computer-use'
export const TOOL_SERVER_ID = 'example-computer-use'

export function helperExecutablePath(): string {
  return fileURLToPath(new URL('../dist/win-x64/CuaHelper.exe', import.meta.url))
}

function clampConfig(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

export default definePlugin({
  async activate(ctx) {
    const config = await ctx.config.get()
    const service = new ComputerUseService({
      helperPath: helperExecutablePath(),
      exists: existsSync,
      maxImageSide: clampConfig(config[`${PLUGIN_ID}.maxImageSide`], 64, 8000, 2000),
      maxScreenshotBytes: clampConfig(config[`${PLUGIN_ID}.maxScreenshotBytes`], 64 * 1024, 5 * 1024 * 1024, 4_718_592),
      storage: ctx.storage,
      log: ctx.log,
    })
    ctx.effect(() => () => service.dispose(), 'computer-use helper')
    ctx.commands.register('rpc', createComputerUseRpc(service))
    for (const [id, handler] of Object.entries(createComputerUseAdminCommands(service))) {
      ctx.commands.register(id, handler)
    }
    const tools = buildComputerUseTools(ctx.tools.z, ctx.tools.defineTool, service)
    ctx.tools.register(TOOL_SERVER_ID, defineToolServer({ tools }))
  },
  deactivate() {},
})