import { existsSync } from 'node:fs'
import { sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { definePlugin, defineToolServer } from '@claude-react-web/plugin-api'
import { ComputerUseService } from './computer-use-service.js'
import type { PanelMediaFrame } from './rpc-types.js'
import { createComputerUseAdminCommands } from './admin.js'
import { createComputerUseRpc } from './rpc.js'
import { buildComputerUseTools } from './tools.js'

export const PLUGIN_ID = 'computer-use.claude-react-web'
export const TOOL_SERVER_ID = 'computer-use'

/** Redirect the `app.asar` segment nearest the module to its `asarUnpack`
 *  mirror. Electron's patched `fs` can read inside app.asar, but
 *  `child_process.spawn` hands the path to the OS, which cannot execute a file
 *  inside the archive (HELPER_SPAWN_FAILED / ENOENT). */
export function redirectAsarPath(filePath: string, separator: string = sep): string {
  const marker = `${separator}app.asar${separator}`
  const index = filePath.lastIndexOf(marker)
  if (index < 0) return filePath
  return `${filePath.slice(0, index)}${separator}app.asar.unpacked${separator}${filePath.slice(index + marker.length)}`
}

export function resolveHelperExecutablePath(moduleUrl: string): string {
  return redirectAsarPath(fileURLToPath(new URL('../dist/win-x64/CuaHelper.exe', moduleUrl)))
}

export function helperExecutablePath(): string {
  return resolveHelperExecutablePath(import.meta.url)
}

function clampConfig(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

export default definePlugin({
  async activate(ctx) {
    const config = await ctx.config.get()
    const panelMedia = (ctx as {
      panelMedia?: { publish?: (panelId: string, sessionId: string, frame: PanelMediaFrame) => boolean }
    }).panelMedia
    // Keep the sink undefined on hosts without panel media so the service can
    // report STREAM_UNAVAILABLE instead of capturing into a no-op sink.
    const publishPanelMedia = typeof panelMedia?.publish === 'function'
      ? (sessionId: string, frame: PanelMediaFrame): boolean => {
          try {
            return panelMedia.publish!('computer-use', sessionId, frame) === true
          } catch (error) {
            ctx.log.warn(`panel media publish failed: ${error instanceof Error ? error.message : String(error)}`)
            return false
          }
        }
      : undefined
    const service = new ComputerUseService({
      helperPath: helperExecutablePath(),
      exists: existsSync,
      maxImageSide: clampConfig(config[`${PLUGIN_ID}.maxImageSide`], 64, 8000, 2000),
      maxScreenshotBytes: clampConfig(config[`${PLUGIN_ID}.maxScreenshotBytes`], 64 * 1024, 5 * 1024 * 1024, 4_718_592),
      overlayFeedback: config[`${PLUGIN_ID}.overlayFeedback`] !== false,
      actionFrame: config[`${PLUGIN_ID}.actionFrame`] === true,
      storage: ctx.storage,
      log: ctx.log,
      publishPanelState: (sessionId, state) => {
        try {
          const panelState = (ctx as { panelState?: { publish?: (panelId: string, sessionId: string, state: unknown) => void } }).panelState
          panelState?.publish?.('computer-use', sessionId, state)
        } catch (error) {
          ctx.log.warn(`panel state publish failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
      ...(publishPanelMedia ? { publishPanelMedia } : {}),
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