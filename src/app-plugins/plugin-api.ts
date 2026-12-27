// The host API handed to a runtime-v2 client bundle's `activate(hostApi)`.
//
// Phase 1 keeps this hand-written and deliberately small: commands, a
// namespaced logger, plugin identity, and the activation's `effect`/`signal`
// lifetime surface. Everything that needs a server-side capability still goes
// through a plugin command, so the server's PermissionChecker remains the
// single gate. Phase 5 extracts this into the `plugin-api` runtime package;
// until then, treat this file as the contract.

import type { PluginCommandContext } from '../../shared/app-plugins/command-context.js'
import type { PluginSessionSettingValue } from '../../shared/app-plugins/session-settings.js'
import type { PluginCommandResult } from '../../shared/app-plugins/command-result.js'
import type { EffectScope, PluginEffectHost } from '../../shared/app-plugins/effect-scope.js'
import { SessionRpcError } from '../../shared/app-plugins/session-rpc.js'
import type { SessionRpcFailure, SessionRpcSuccess } from '../../shared/app-plugins/session-rpc.js'
import type { PluginPanelMount } from './panel-registry'
import { pluginPanelRegistry, settingsPagePanelKey } from './panel-registry'
import { panelUi } from './panel-ui-builders'
import type { PluginPanelUiKit, PluginPanelViewDefinition } from './panel-ui-builders'

export interface PluginClientHostApi extends PluginEffectHost {
  readonly pluginId: string
  readonly version: string
  /** Invoke one of this plugin's own server commands. `context` may be
   *  omitted for a global invocation; the server generates the real
   *  invocationId. */
  executeCommand(commandId: string, context?: Partial<PluginCommandContext>): Promise<PluginCommandResult>
  /** Read this plugin's session-scoped data through the client-safe session
   *  RPC route. Only the plugin's declared `clientData` command is reachable;
   *  the result is data, never a host-rendered command result. */
  sessionRpc(sessionId: string, op: string, params?: unknown): Promise<unknown>
  /** Write a partial patch to THIS plugin's per-session settings via the
   *  host's validated plugin-settings route (`null` clears a key back to the
   *  schema default). */
  updateSessionSettings(
    sessionId: string,
    patch: Record<string, PluginSessionSettingValue | null>,
  ): Promise<void>
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void
  /** Register the DOM surface for a panel declared in the manifest's
   *  `contributes.panels`. Returns an idempotent disposer. */
  registerPanel(panelId: string, mount: PluginPanelMount): () => void
  /** Register the DOM surface for a page declared in
   *  `contributes.settingsPages`; the host mounts it inside Plugin Center. */
  registerSettingsPage(pageId: string, mount: PluginPanelMount): () => void
  /** Host-rendered panel tree builders (plain objects; the host renders React).
   *  Panel-only — see `docs/plugin-api/panel-ui.md`. */
  readonly ui: PluginPanelUiKit
  /** Preferred panel registration (plugin API 2.10): host renders the UI tree
   *  returned by `definition.create(ctx).render()`. A DOM mount already
   *  registered for the same panel id wins (view registration is ignored with
   *  a warning). */
  registerPanelView(panelId: string, definition: PluginPanelViewDefinition): () => void
}

export interface PluginApiOptions {
  baseUrl?: string
  fetcher?: typeof fetch
  logger?: Pick<Console, 'debug' | 'info' | 'warn' | 'error'>
}

/** Extract a readable message from a failed JSON response body, falling back
 *  to the caller's status message when the body is not JSON or has no error. */
async function responseErrorDetail(res: Response, fallback: string): Promise<string> {
  try {
    const payload = (await res.json()) as { error?: { message?: string } | string }
    const detail = typeof payload.error === 'string' ? payload.error : payload.error?.message
    if (detail) return detail
  } catch {
    // non-JSON error body — keep the fallback
  }
  return fallback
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
        throw new Error(await responseErrorDetail(res, `command failed (HTTP ${res.status})`))
      }
      const payload = (await res.json()) as { result: PluginCommandResult }
      return payload.result
    },
    async sessionRpc(sessionId, op, params) {
      const url = `${baseUrl}/api/app-plugins/${encodeURIComponent(pluginId)}/sessions/${encodeURIComponent(sessionId)}/rpc`
      const res = await fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, params }),
      })
      let payload: unknown = null
      try {
        payload = await res.json()
      } catch {
        // non-JSON error body — fall back to the status below
      }
      const failure = (payload as SessionRpcFailure | null)?.ok === false
        ? (payload as SessionRpcFailure)
        : null
      if (!res.ok) {
        throw new SessionRpcError(
          failure?.error.code ?? 'rpc-error',
          failure?.error.message ?? `session rpc failed (HTTP ${res.status})`,
          res.status,
        )
      }
      const success = payload as SessionRpcSuccess | null
      if (!success || success.ok !== true) {
        throw new SessionRpcError('rpc-error', 'session rpc returned an invalid payload', res.status)
      }
      return success.data
    },
    async updateSessionSettings(sessionId, patch) {
      const url = `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/plugin-settings/${encodeURIComponent(pluginId)}`
      const res = await fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      if (!res.ok) {
        throw new Error(await responseErrorDetail(res, `updating session settings failed (HTTP ${res.status})`))
      }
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
    registerSettingsPage(pageId, mount) {
      if (scope.closed) {
        log.warn(`[plugin:${pluginId}] settings page '${pageId}' registered after teardown; ignored`)
        return () => {}
      }
      // Manifest contributions are qualified (`<pluginId>.<local>`) on the
      // host side; a client registers the local id. Normalize both forms so
      // the detail page finds the mount.
      const fullId = pageId.startsWith(`${pluginId}.`) ? pageId : `${pluginId}.${pageId}`
      return pluginPanelRegistry.register(pluginId, settingsPagePanelKey(fullId), mount)
    },
    ui: panelUi,
    registerPanelView(panelId, definition) {
      if (scope.closed) {
        log.warn(`[plugin:${pluginId}] panel view '${panelId}' registered after teardown; ignored`)
        return () => {}
      }
      return pluginPanelRegistry.registerView(pluginId, panelId, definition)
    },
  }
}
