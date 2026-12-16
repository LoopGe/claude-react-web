// Production registration of the first-party config tool servers
// (`skills-tools`, `mcp-tools`, `agent-tools`). The Claude marketplace tool
// server now lives in the `claude-plugins` App Plugin, which owns the
// marketplace store.
//
// The servers themselves own only their tool surfaces; this module builds the
// hosts they call into — the live SessionManager (session-scoped MCP attach and
// skill reload), the MCP config store, and the YAML preset catalog — using the
// same ops the HTTP routes use, so the agent and the UI cannot drift apart.
//
// Host methods read `deps.*` at call time rather than capturing the underlying
// function or store at construction, so a host stays valid when a dependency
// is swapped after registration (tests do this; nothing in production does).
//
// Registration goes through the generic ToolServerRegistry under the synthetic
// host identity; `registerHostBuiltinToolServer` is idempotent by server id, so
// bootstrap may run this more than once in a re-entered process.

import type { SessionManager } from '../session-manager.js'
import type { McpConfigStore } from '../mcp-config.js'
import type { PresetResolver } from '../preset-resolver.js'
import type { PresetStore, StoredAgentPreset } from '../preset-store.js'
import type { ToolServerRegistry } from '../tool-servers/registry.js'
import { registerHostBuiltinToolServer } from '../tool-servers/builtin-servers.js'
import { maskSecrets, testMcpConnection } from '../mcp-config.js'
import { createMcpServer, removeMcpServer, setMcpServerEnabled, updateMcpServer } from '../mcp-ops.js'
import {
  createPreset,
  deletePreset,
  presetDetail,
  readPresetDetail,
  summarizePresetCatalog,
  updatePreset,
} from '../preset-ops.js'
import { HttpError } from '../errors.js'
import { createSkillsTools, type SkillsToolsHost } from './skills-tools.js'
import { createMcpTools, type McpToolsHost } from './mcp-tools.js'
import { createAgentTools, type AgentToolsHost } from './agent-tools.js'

export interface ConfigToolsDeps {
  /** The process-wide generic registry (or a fresh one in tests). */
  registry: ToolServerRegistry
  sm: SessionManager
  mcpStore: McpConfigStore
  presetStore: PresetStore
  presetResolver: PresetResolver
  /** Publish `settings-changed('agents')` after a preset write. */
  onAgentsChange: () => void
  /** State dir for the host identity's plugin data dir / secrets root. */
  stateDir: string
}

export function registerConfigToolServers(deps: ConfigToolsDeps): void {
  const skillsHost: SkillsToolsHost = {
    reloadSkillsForCwd: (cwd) => deps.sm.reloadSkillsForCwd(cwd),
  }

  const mcpHost: McpToolsHost = {
    list: () => deps.mcpStore.list().map(maskSecrets),
    get: (name) => {
      const server = deps.mcpStore.get(name)
      return server ? maskSecrets(server) : null
    },
    create: (input) => maskSecrets(createMcpServer(deps.mcpStore, input)),
    update: (name, input) => maskSecrets(updateMcpServer(deps.mcpStore, name, input)),
    remove: (name) => removeMcpServer(deps.mcpStore, name),
    setEnabled: (name, enabled) => maskSecrets(setMcpServerEnabled(deps.mcpStore, name, enabled)),
    attach: (sessionId, name) => deps.sm.attachGlobalMcpServer(sessionId, name),
    detach: (sessionId, name) => deps.sm.detachGlobalMcpServer(sessionId, name),
    test: async (name) => {
      const server = deps.mcpStore.get(name)
      if (!server) throw new HttpError(404, `MCP server "${name}" not found`)
      return testMcpConnection(server, { includeTools: true })
    },
  }

  const withAgentsWrite = async (write: () => Promise<StoredAgentPreset>) => {
    const record = await write()
    deps.onAgentsChange()
    return presetDetail(deps.presetStore, deps.presetResolver, record)
  }

  const agentHost: AgentToolsHost = {
    list: () => summarizePresetCatalog(deps.presetStore, deps.presetResolver),
    get: (name) => readPresetDetail(deps.presetStore, deps.presetResolver, name),
    create: (input) => withAgentsWrite(() => createPreset(deps.presetStore, input)),
    update: (name, yaml) => withAgentsWrite(() => updatePreset(deps.presetStore, name, yaml)),
    remove: async (name) => {
      await deletePreset(deps.presetStore, name)
      deps.onAgentsChange()
    },
  }

  for (const server of [
    createSkillsTools(skillsHost),
    createMcpTools(mcpHost),
    createAgentTools(agentHost),
  ]) {
    registerHostBuiltinToolServer(deps, server)
  }
}
