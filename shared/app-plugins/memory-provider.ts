// Shared memory-provider contract (plugin API 2.8.0).
//
// A plugin declaring `contributes.memoryProvider` registers one handler
// through `ctx.memoryProvider.register`. The host's memory-loop adapter calls
// the handler for a live native session: resolve roots, build the prompt
// section, produce turn-start recall entries, and run the turn-end
// consolidation check. The handler owns all memory policy and storage; the
// host owns the durable supplement, the recall card frame, permission-root
// containment and the background subagent runner.

import type { LocalizedText } from './localized-text.js'

export interface PluginMemoryProviderExternalStore {
  /** Qualified id from the `memoryStores` registry (`<pluginId>.<local>`). */
  id: string
  title: LocalizedText
  dir: string
}

export interface PluginMemoryProviderResolveInput {
  sessionId: string
  cwd: string
  /** Effective per-session settings (schema defaults merged with overrides). */
  settings: Record<string, unknown>
  /** Host-resolved read-only stores for this cwd (`memoryStores` registry). */
  externalStores: PluginMemoryProviderExternalStore[]
  /** Host-owned read-only session-log tree (consolidation source material). */
  sessionLogsDir: string
}

export interface PluginMemoryProviderRoots {
  ownDir: string
  /** Extra read-only roots the provider needs (e.g. the session-log tree). */
  readRoots?: string[]
}

export interface PluginMemoryProviderRootsView {
  ownDir: string
  externalStores: PluginMemoryProviderExternalStore[]
  readRoots: string[]
}

export interface PluginMemoryProviderSessionContext {
  sessionId: string
  cwd: string
  settings: Record<string, unknown>
  roots: PluginMemoryProviderRootsView
  /** Host-held in-memory per-live-session state object (not persisted). */
  state: Record<string, unknown>
}

export interface PluginMemoryProviderSectionInput extends PluginMemoryProviderSessionContext {
  signal: AbortSignal
}

export interface PluginMemoryProviderAuxRequest {
  purpose: string
  system: string
  userContent: string
  maxTokens?: number
  signal?: AbortSignal
}

/** Host-bound auxiliary completion helper: uses the session's auxiliary model
 *  and records usage under the memory-recall bucket. */
export interface PluginMemoryProviderAux {
  request(req: PluginMemoryProviderAuxRequest): Promise<string>
}

export interface PluginMemoryProviderRecallInput extends PluginMemoryProviderSessionContext {
  queryText: string
  /** Model-read paths tracked by the host ("already read" exclusion keys). */
  readPaths: readonly string[]
  aux: PluginMemoryProviderAux
  signal: AbortSignal
}

export interface PluginMemoryProviderRecallResult {
  /** Text persisted as a `session/supplement` and injected into model history. */
  text: string
  /** Recall-card entries; the host renders `system/memory_recall` from paths. */
  entries: Array<{ path: string }>
}

export interface PluginMemoryProviderSubagentRequest {
  prompt: string
  /** Appended to the nested subagent base system prompt. */
  systemSection?: string
  /** Tool allowlist (e.g. `['Read','Write','Edit']`); host validates/filters. */
  tools: string[]
  /** Extra containment roots; write must stay inside the provider's ownDir. */
  extraRoots?: { read?: string[]; write?: string[] }
  /** `'aux'` = session profile recapModel fallback session model. */
  model?: 'session' | 'aux'
  label: string
  subagentType?: string
  silentCompletion?: boolean
}

export interface PluginMemoryProviderSubagentHandle {
  runId: string
  settled: Promise<{ isError: boolean; text: string }>
}

export interface PluginMemoryProviderTurnEndInput extends PluginMemoryProviderSessionContext {
  config: Record<string, unknown>
  launchSubagent(req: PluginMemoryProviderSubagentRequest): Promise<PluginMemoryProviderSubagentHandle>
}

export interface PluginMemoryProviderHandler {
  resolve(
    input: PluginMemoryProviderResolveInput,
  ): PluginMemoryProviderRoots | null | Promise<PluginMemoryProviderRoots | null>
  section(input: PluginMemoryProviderSectionInput): string | null | Promise<string | null>
  recall(
    input: PluginMemoryProviderRecallInput,
  ): PluginMemoryProviderRecallResult | null | Promise<PluginMemoryProviderRecallResult | null>
  turnEnd(input: PluginMemoryProviderTurnEndInput): void | Promise<void>
}
