// One PluginToolContext builder for in-process tool servers.
//
// Plugin service halves (runtime-v2/pool.ts registers their `ctx.tools` server)
// and host built-ins (tool-servers/builtin-servers.ts) receive the same
// service bundle shape from `createHostServices`; the context assembly lives
// here once so the two registration paths cannot drift.

import type { PluginToolContext } from '../../tool-servers/types.js'
import type { HostServiceBundle } from './host-services.js'

export interface HostToolContextInput {
  pluginId: string
  sessionId: string
  /** The calling session's cwd (null when it has none); resolved by the
   *  caller from the session, never from a build-time binding. */
  cwd: string | null
  signal: AbortSignal
  toolCallId: string
  services: HostServiceBundle['services']
}

export function buildHostToolContext(input: HostToolContextInput): PluginToolContext {
  const { pluginId, sessionId, cwd, signal, toolCallId, services } = input
  return {
    pluginId,
    sessionId,
    cwd,
    toolCallId,
    signal,
    log: services.log,
    git: services.git.forSession(sessionId, { signal }),
    ai: services.ai,
    storage: services.storage,
    secrets: services.secrets,
    config: services.config,
    workspace: {
      read: (path) => services.workspace.read(sessionId, path),
      write: (path, body) => services.workspace.write(sessionId, path, body),
    },
    session: {
      read: () => services.session.read(sessionId),
      send: (text) => services.session.send(sessionId, text),
      interrupt: () => services.session.interrupt(sessionId),
      list: () => services.session.list(),
      contextUsage: () => services.session.contextUsage(sessionId),
      compact: () => services.session.compact(sessionId),
    },
    network: services.network,
    dialogs: {
      approve: (request, api) =>
        services.dialogs.approve(sessionId, request, {
          signal: api?.signal ? AbortSignal.any([api.signal, signal]) : signal,
          toolCallId,
        }),
    },
  }
}