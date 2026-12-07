// The host API handed to a runtime-v2 client bundle's `activate(hostApi)`.
//
// Phase 1 keeps this hand-written and deliberately small: commands, a
// namespaced logger, plugin identity, and the activation's `effect`/`signal`
// lifetime surface. Everything that needs a server-side capability still goes
// through a plugin command, so the server's PermissionChecker remains the
// single gate. Phase 5 extracts this into the `plugin-api` runtime package;
// until then, treat this file as the contract.

import type { PluginCommandContext } from '../../shared/app-plugins/command-context.js'
import type { PluginCommandResult } from '../../shared/app-plugins/command-result.js'
import type { EffectScope, PluginEffectHost } from '../../shared/app-plugins/effect-scope.js'
import type { PluginPanelMount } from './panel-registry'
import { pluginPanelRegistry } from './panel-registry'

export interface PluginClientHostApi extends PluginEffectHost {
  readonly pluginId: string
  readonly version: string
  /** Invoke one of this plugin's own server commands. `context` may be
   *  omitted for a global invocation; the server generates the real
   *  invocationId. */
  executeCommand(commandId: string, context?: Partial<PluginCommandContext>): Promise<PluginCommandResult>
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void
  /** Register the DOM surface for a panel declared in the manifest's
   *  `contributes.panels`. Returns an idempotent disposer. */
  registerPanel(panelId: string, mount: PluginPanelMount): () => void
}

export interface PluginApiOptions {
  baseUrl?: string
  fetcher?: typeof fetch
  logger?: Pick<Console, 'debug' | 'info' | 'warn' | 'error'>
}

export function createPluginHostApi(
  pluginId: string,
  version: string,
  opts: PluginApiOptions & { scope: EffectScope },
): PluginClientHostApi {
  const baseUrl = opts.baseUrl ?? ''
  const fetcher = opts.fetcher ?? fetch
  const log = opts.logger ?? console
  const { scope } = opts

  return {
    pluginId,
    version,
    signal: scope.signal,
    effect: (execute, label) => scope.effect(execute, label),
    async executeCommand(commandId, context) {
      const url = `${baseUrl}/api/app-plugins/${encodeURIComponent(pluginId)}/commands/${encodeURIComponent(commandId)}`
      // A v2 client command uses local ids (`run`); accept both that and the
      // already-qualified `<pluginId>.run` form.
      const qualified = commandId.startsWith(`${pluginId}.`) ? commandId : `${pluginId}.${commandId}`
      const body = {
        context: {
          invocationId: 'client',
          commandId: qualified,
          invokedAt: Date.now(),
          source: 'global',
          ...context,
        },
      }
      const res = await fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        let message = `command failed (HTTP ${res.status})`
        try {
          const payload = (await res.json()) as { error?: { message?: string } | string }
          const detail = typeof payload.error === 'string' ? payload.error : payload.error?.message
          if (detail) message = detail
        } catch {
          // non-JSON error body — keep the status message
        }
        throw new Error(message)
      }
      const payload = (await res.json()) as { result: PluginCommandResult }
      return payload.result
    },
    log(level, message) {
      log[level](`[plugin:${pluginId}] ${message}`)
    },
    registerPanel(panelId, mount) {
      if (scope.closed) {
        log.warn(`[plugin:${pluginId}] panel '${panelId}' registered after teardown; ignored`)
        return () => {}
      }
      return pluginPanelRegistry.register(pluginId, panelId, mount)
    },
  }
}
