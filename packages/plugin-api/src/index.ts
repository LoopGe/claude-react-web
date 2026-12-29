// @claude-react-web/plugin-api — SDK for authoring App Plugins (manifest v2).
//
// A server half is an in-process ESM module with a default-exported
// `PluginServiceModule`:
//
//   import { definePlugin, defineToolServer, defineTool, ok } from '@claude-react-web/plugin-api'
//
//   export default definePlugin({
//     activate(ctx) {
//       ctx.tools.register('acme-tools', defineToolServer({
//         tools: [defineTool({ name: 'ping', description: 'Ping', input: {}, handler: async (_a, c) => ok(c.sessionId) })],
//       }))
//     },
//   })
//
// Bundle with esbuild/rollup into `dist/service.mjs`; the host never builds a
// plugin at install or activation time.

import { z } from 'zod'
import {
  MANIFEST_FILE,
  MANIFEST_VERSION,
  PLUGIN_API_VERSION,
  type CallToolResult,
  type PluginManifestV2,
  type PluginServiceModule,
  type PluginToolContext,
  type PluginToolDefinition,
  type PluginToolServerProvider,
} from './types.js'
import type { PluginClientHostApi } from './client.js'

export * from './types.js'
export * from './client.js'
export * from './rpc.js'
export { z }

/** Identity helper for a v2 manifest. Cheap shape checks only; the host runs
 *  the full validator (`shared/app-plugins/manifest-validator.ts`) on load. */
export function defineManifest<T extends PluginManifestV2>(manifest: T): T {
  if (manifest.manifestVersion !== MANIFEST_VERSION) {
    throw new Error(`crw-plugin.json must set "manifestVersion": ${MANIFEST_VERSION}`)
  }
  if (!manifest.engines?.pluginApi) {
    throw new Error('crw-plugin.json must declare engines.pluginApi (e.g. "^2.0.0")')
  }
  if (!manifest.runtime?.service && !manifest.runtime?.client) {
    throw new Error('crw-plugin.json runtime needs at least one of service / client')
  }
  return manifest
}

/** Identity helper for a server half. `activate` receives the session-bound
 *  host context; `deactivate` must release everything `activate` registered. */
export function definePlugin(module: PluginServiceModule): PluginServiceModule {
  if (typeof module.activate !== 'function') {
    throw new Error('definePlugin requires an activate(ctx) function')
  }
  return module
}

/** Identity helper for one MCP tool. `input` is a Zod raw shape, exactly as
 *  the host's in-process MCP server consumes it. */
export function defineTool<Input extends Record<string, unknown>>(
  tool: PluginToolDefinition<Input>,
): PluginToolDefinition<Input> {
  if (!tool.name) throw new Error('defineTool requires a name')
  if (!tool.description) throw new Error(`tool '${tool.name}' requires a description`)
  if (typeof tool.handler !== 'function') throw new Error(`tool '${tool.name}' requires a handler`)
  return tool
}

/** Identity helper for a Tool Provider's tool list. Register it under an id
 *  declared in the manifest's `contributes.toolServers`. */
export function defineToolServer(provider: PluginToolServerProvider): PluginToolServerProvider {
  if (!Array.isArray(provider.tools) || provider.tools.length === 0) {
    throw new Error('defineToolServer requires at least one tool')
  }
  const names = new Set<string>()
  for (const tool of provider.tools) {
    if (names.has(tool.name)) throw new Error(`duplicate tool '${tool.name}'`)
    names.add(tool.name)
  }
  return provider
}

/** Successful MCP tool result. `value` is JSON-stringified when it is not a
 *  string, so a handler can return a domain object directly. */
export function ok(value: unknown): CallToolResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return { content: [{ type: 'text', text }] }
}

/** Failed MCP tool result. The host surfaces `isError` to the model; it does
 *  not throw and does not change the session. */
export function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] }
}

/** JSON convenience alias for `ok`. */
export function json(value: unknown): CallToolResult {
  return ok(value)
}

/** Client half signature: default-export this function from `runtime.client`. */
export type PluginClientActivate = (host: PluginClientHostApi) => void | (() => void)

export { MANIFEST_FILE, MANIFEST_VERSION, PLUGIN_API_VERSION }
export type { PluginToolContext }
