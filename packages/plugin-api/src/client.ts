// Browser-only host API types.
//
// Kept out of `types.ts` on purpose: the shared manifest module is typechecked
// by the host's DOM-free Node program, and `HTMLElement` would drag lib.dom
// into it. The package entry re-exports these, so the public SDK surface is
// unchanged.

import type { PluginCommandContext, PluginCommandResult, PluginEffectHost } from './types.js'

export interface PluginPanelMount {
  element: HTMLElement
  dispose(): void
}

export interface PluginClientHostApi extends PluginEffectHost {
  readonly pluginId: string
  readonly version: string
  executeCommand(commandId: string, context?: Partial<PluginCommandContext>): Promise<PluginCommandResult>
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void
  registerPanel(panelId: string, mount: PluginPanelMount): () => void
}