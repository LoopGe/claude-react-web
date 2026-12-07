// Host-registered built-in tool servers.
//
// The host's own in-process servers (`skills-tools` / `mcp-tools` /
// `marketplace-tools`, plus the dev-only `history-tools` / `appdebug`) register
// through the same ToolServerRegistry plugin contributions use, under the
// synthetic HOST_TOOL_PLUGIN_ID owner. Nothing about them is special-cased in
// the session MCP manager any more: one registry, one injection path.
//
// The per-call context is built from the v2 plugin host-service adapters
// (`createHostServices`) so the built-ins reach the same SessionManager and
// disk stores with the same method shapes a plugin would. The host is the
// trusted process itself, so its grant set is the full permission catalog
// (`params: {}` — the broadest form the model expresses: an omitted
// operations list grants every git write/sync operation).
//
// network.fetch is the one domain-scoped capability with no wildcard host
// form; no host built-in calls ctx.network, so the empty host list is inert.
// It is NOT a silently degraded service — any future built-in that needs
// network access must widen this deliberately.

import { resolve as resolvePath } from 'node:path'
import { createHostServices } from '../app-plugins/runtime-v2/host-services.js'
import { buildHostToolContext } from '../app-plugins/runtime-v2/host-tool-context.js'
import { ALL_PERMISSIONS, type NormalisedPermission } from '../../shared/app-plugins/permissions.js'
import { HOST_TOOL_PLUGIN_ID } from '../../shared/first-party.js'
import type { SessionManager } from '../session-manager.js'
import type { HostBuiltinToolServer } from '../sdk-tools/types.js'
import type { ToolServerRegistry } from './registry.js'

export interface HostToolServerDeps {
  registry: ToolServerRegistry
  sm: SessionManager
  /** State dir — the host identity's plugin data dir lives under
   *  `<stateDir>/app-plugins/data/<HOST_TOOL_PLUGIN_ID>`. */
  stateDir: string
}

/** Full trust: the host owns every service the plugin context exposes. */
export function hostToolServerPermissions(): NormalisedPermission[] {
  return ALL_PERMISSIONS.map((permission) => ({ permission, params: {} }))
}

/** Register one host built-in into the generic registry. Idempotent by server
 *  id — bootstrap may re-enter `createServerContext` in the same process.
 *  Returns true when this call performed the registration. */
export function registerHostBuiltinToolServer(
  deps: HostToolServerDeps,
  server: HostBuiltinToolServer,
): boolean {
  if (deps.registry.get(server.name) !== undefined) return false

  const dataDir = resolvePath(deps.stateDir, 'app-plugins', 'data', HOST_TOOL_PLUGIN_ID)
  const { services } = createHostServices({
    pluginId: HOST_TOOL_PLUGIN_ID,
    dataDir,
    stateDir: deps.stateDir,
    grants: hostToolServerPermissions(),
    sm: deps.sm,
  })

  deps.registry.register({
    serverId: server.name,
    pluginId: HOST_TOOL_PLUGIN_ID,
    source: 'bundled',
    title: server.name,
    description: server.description,
    defaultEnabled: server.defaultEnabled,
    requiresCwd: server.requiresCwd,
    tools: server.tools,
    // cwd comes from the SESSION, never the caller — same rule the plugin
    // pool's context factory follows. SessionManager.get throws on a vanished
    // session; the registry's handler wrapper turns that into a loud isError
    // tool result rather than injecting a stale context.
    createContext: ({ sessionId, signal, toolCallId }) =>
      buildHostToolContext({
        pluginId: HOST_TOOL_PLUGIN_ID,
        sessionId,
        cwd: deps.sm.get(sessionId).cwd ?? null,
        signal,
        toolCallId,
        services,
      }),
  })
  return true
}
