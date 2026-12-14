// Maps a compiled preset's `composition` block to the session-create option
// fragment. The catalog ports are injected so this module stays pure: it never
// reads the live tool-server, plugin or MCP registries itself.

import { compileAgentPreset } from '../shared/agent-preset.js'
import type { AgentPresetDiagnostic, AgentPresetSelection } from '../shared/agent-preset.js'
import type { StoredAgentDefinition } from '../shared/agent-definitions.js'
import type { PresetStore } from './preset-store.js'

export interface PresetCatalogPorts {
  selectionTokens(): string[]
  toolServerNames(): string[]
  mcpServerNames(): string[]
}

export interface ResolvedPresetSession {
  enabledPlugins?: string[]
  enabledMcpServers?: string[]
  firstPartyTools?: Record<string, boolean>
  thinking?: unknown
}

export interface ResolvedPreset {
  name: string
  definition: StoredAgentDefinition
  session: ResolvedPresetSession
  diagnostics: AgentPresetDiagnostic[]
}

function hasErrors(diagnostics: readonly AgentPresetDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === 'error')
}

/** `inherit`/absent keeps the session default (undefined), `none` clears the
 *  category ([]), and a list selects exactly those entries after validation. */
function resolveSelection(
  selection: AgentPresetSelection | undefined,
  knownNames: () => string[],
  path: string,
  label: string,
  diagnostics: AgentPresetDiagnostic[],
): string[] | undefined {
  if (selection === undefined || selection === 'inherit') return undefined
  if (selection === 'none') return []

  const known = new Set(knownNames())
  const selected: string[] = []
  const seen = new Set<string>()
  for (const name of selection) {
    if (!known.has(name)) {
      diagnostics.push({ path, message: `unknown ${label} "${name}"`, severity: 'error' })
      continue
    }
    if (seen.has(name)) continue
    seen.add(name)
    selected.push(name)
  }
  return selected
}

export function createPresetResolver(store: PresetStore, ports: PresetCatalogPorts): {
  resolve(name: string): ResolvedPreset | null
} {
  return {
    resolve(name: string): ResolvedPreset | null {
      const resolved = store.resolveDoc(name)
      if (!resolved) return null

      const diagnostics = [...resolved.diagnostics]
      if (hasErrors(diagnostics)) return null

      const preset = store.getPreset(name)
      if (!preset) return null

      const composition = resolved.doc.composition
      const session: ResolvedPresetSession = {}

      if (composition?.toolServers !== undefined) {
        const known = new Set(ports.toolServerNames())
        for (const toolServer of Object.keys(composition.toolServers)) {
          if (!known.has(toolServer)) {
            diagnostics.push({
              path: `composition.toolServers.${toolServer}`,
              message: `unknown tool server "${toolServer}"`,
              severity: 'error',
            })
          }
        }
        session.firstPartyTools = { ...composition.toolServers }
      }

      const enabledPlugins = resolveSelection(
        composition?.contributionSources,
        () => ports.selectionTokens(),
        'composition.contributionSources',
        'contribution source',
        diagnostics,
      )
      if (enabledPlugins !== undefined) session.enabledPlugins = enabledPlugins

      const enabledMcpServers = resolveSelection(
        composition?.mcpServers,
        () => ports.mcpServerNames(),
        'composition.mcpServers',
        'MCP server',
        diagnostics,
      )
      if (enabledMcpServers !== undefined) session.enabledMcpServers = enabledMcpServers

      if (composition?.thinking !== undefined) session.thinking = composition.thinking

      // Reference errors above join the store's resolution errors: any error
      // means the preset is unusable. Warnings ride along with a success.
      if (hasErrors(diagnostics)) return null

      return {
        name: resolved.doc.name,
        definition: compileAgentPreset(resolved.doc, { updatedAt: preset.updatedAt }),
        session,
        diagnostics,
      }
    },
  }
}