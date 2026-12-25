// Browser-only host API types.
//
// Kept out of `types.ts` on purpose: the shared manifest module is typechecked
// by the host's DOM-free Node program, and `HTMLElement` would drag lib.dom
// into it. The package entry re-exports these, so the public SDK surface is
// unchanged.

import type { PluginCommandContext, PluginCommandResult, PluginEffectHost } from './types.js'

export interface PluginPanelStateUpdate {
  /** Host-assigned monotonic revision for this panel/session. */
  revision: number
  state: unknown
}

/** Host services a panel may use. Each entry is optional so a plugin keeps
 *  working against an older host with its own fallback. */
export interface PluginPanelServices {
  notify?(level: 'info' | 'success' | 'error', message: string): void
  /** Pushed Git snapshots. `@claude-react-web/plugin-client` provides the
   *  typed `watchGitSnapshots` wrapper and frame type. */
  watchGitSnapshot?(listener: (frame: unknown) => void): () => void
  /** Subscribe to plugin-published panel state for this panel + session
   *  (see `PluginCtx.panelState.publish`). Absent on older hosts → poll RPC. */
  watchPanelState?(
    pluginId: string,
    panelId: string,
    listener: (update: PluginPanelStateUpdate) => void,
  ): () => void
  /** Resolve a key in the host's shared plugin-panel namespace; pass an
   *  English fallback for hosts without a translator. */
  translate?(key: string, params?: Record<string, string | number>): string
  translatePlural?(base: string, count: number, params?: Record<string, string | number>): string
}

/** Context handed to a panel's mount function. */
export interface PluginPanelContext {
  pluginId: string
  panelId: string
  sessionId: string
  cwd?: string
  /** Close the host surface that owns this panel. */
  close(): void
  services?: PluginPanelServices
}

/** Mount the panel's DOM into `container`; return a cleanup function. */
export type PluginPanelMount = (
  container: HTMLElement,
  context: PluginPanelContext,
) => void | (() => void) | Promise<void | (() => void)>

/** The error `sessionRpc` throws. The host's class carries the same `code`
 *  and `status`; this published interface lets a plugin type its catch
 *  branches without importing host internals. */
export interface SessionRpcError extends Error {
  readonly code: string
  readonly status?: number
}

export interface PluginClientHostApi extends PluginEffectHost {
  readonly pluginId: string
  readonly version: string
  executeCommand(commandId: string, context?: Partial<PluginCommandContext>): Promise<PluginCommandResult>
  /** Read this plugin's session-scoped data through the client-safe session
   *  RPC route. Only the plugin's declared `clientData` command is reachable;
   *  the result is data, never a host-rendered command result. Throws a
   *  `SessionRpcError` on failure. */
  sessionRpc(sessionId: string, op: string, params?: unknown): Promise<unknown>
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void
  registerPanel(panelId: string, mount: PluginPanelMount): () => void
  /** Mount a page declared in `contributes.settingsPages` inside Plugin Center. */
  registerSettingsPage(pageId: string, mount: PluginPanelMount): () => void
}