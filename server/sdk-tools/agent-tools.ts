// First-party `agent-tools` in-process MCP server (local in-process hosting).
//
// Exposes custom agent-preset management (list / get / validate / create /
// update / delete) to the agent as `mcp__agent-tools__*`. Presets are the YAML
// documents under `<stateDir>/presets/` — the same catalog the settings editor
// and `/api/presets` write. The host owns the store, the shared write
// semantics (`server/preset-ops.ts`), the resolver diagnostics and the
// `settings-changed('agents')` broadcast, so this module only shapes the tool
// surface.
//
// Reads are annotated `readOnlyHint` — the permission-broker exemption — while
// create/update/delete prompt like any other MCP tool and join the git
// broadcast mutating set. Built-in presets are read-only: writes are rejected
// through the shared ops layer just as the REST routes reject them.

import { z } from 'zod'
import { parseAgentPresetYaml } from '../../shared/agent-preset.js'
import type { PresetSummary } from '../../shared/agent-preset.js'
import type { PresetDetail } from '../preset-ops.js'
import { pluginTool } from './plugin-tool.js'
import type { HostBuiltinToolServer } from './types.js'
import type { PluginToolDefinition } from '../tool-servers/types.js'
import { guard, json } from './call-result.js'

/** Server name — tool FQN is `mcp__agent-tools__{name}`. */
export const AGENT_TOOLS_SERVER_NAME = 'agent-tools'

/** Bare read-only tool names — permission-broker exemption via the registry. */
export const AGENT_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['list', 'get', 'validate'])

/** Bare mutating tool names — they create / rewrite / remove preset files. */
export const AGENT_MUTATING_TOOLS: ReadonlySet<string> = new Set(['create', 'update', 'delete'])

export interface AgentPresetCreateInput {
  yaml?: string
  name?: string
  description?: string
  prompt?: string
}

/** Structural slice of the host the agent tools need — declared locally so
 *  this module stays free of session internals and tests can pass a fake. */
export interface AgentToolsHost {
  list(): PresetSummary[]
  get(name: string): PresetDetail | null
  create(input: AgentPresetCreateInput): Promise<PresetDetail>
  update(name: string, yaml: string): Promise<PresetDetail>
  remove(name: string): Promise<void>
}

/** The tool definitions for the agent-tools server, bound to the host.
 *  Exported separately from the server builder so tests can assert the tool
 *  set / annotations and invoke handlers without owning an McpServer. */
export function buildAgentTools(host: AgentToolsHost): PluginToolDefinition<any>[] {
  const readOnly = { readOnlyHint: true }

  return [
    pluginTool(
      'list',
      'List agent presets (built-in and custom) with name, description, source and diagnostics. One entry per name: the active winner, with shadowed/duplicate warnings and unresolved composition references folded in.',
      {},
      async () => guard(async () => json({ presets: host.list() })),
      { annotations: readOnly },
    ),
    pluginTool(
      'get',
      'Read one agent preset: summary, raw YAML and diagnostics (including unresolved tool-server / MCP-server composition references). Built-in presets are read-only; a broken file with no active winner is returned so its YAML can be repaired.',
      { name: z.string().describe('preset name') },
      async (a) =>
        guard(async () => {
          const detail = host.get(a.name)
          if (!detail) throw new Error(`preset "${a.name}" not found`)
          return json(detail)
        }),
      { annotations: readOnly },
    ),
    pluginTool(
      'validate',
      'Validate agent preset YAML without touching disk: checks the document schema (required name, description and prompt; allowed fields and types). Returns { ok, diagnostics } and, when valid, the parsed name and description.',
      { yaml: z.string().describe('full preset YAML document') },
      async (a) =>
        guard(async () => {
          const parsed = parseAgentPresetYaml(a.yaml)
          if (!parsed.doc) return json({ ok: false, diagnostics: parsed.diagnostics })
          return json({
            ok: true,
            diagnostics: parsed.diagnostics,
            name: parsed.doc.name,
            description: parsed.doc.description,
          })
        }),
      { annotations: readOnly },
    ),
    pluginTool(
      'create',
      'Create a custom agent preset. Pass yaml for a full document (name, description, prompt plus optional tools, disallowedTools, model, skills, effort, permissionMode, mcpServers, hooks and composition), or omit it to create from name/description/prompt (prompt defaults to a one-line persona). Fails if a preset with that name already exists, built-ins included.',
      {
        yaml: z
          .string()
          .optional()
          .describe('full preset YAML document; when given, name/description/prompt are ignored'),
        name: z.string().optional().describe('preset name (minimal form; required when yaml is omitted)'),
        description: z.string().optional().describe('short description (minimal form; must be non-empty)'),
        prompt: z
          .string()
          .optional()
          .describe('system prompt (minimal form; defaults to a one-line persona when omitted)'),
      },
      async (a) => guard(async () => json(await host.create(a))),
    ),
    pluginTool(
      'update',
      "Replace an existing custom agent preset's YAML. The YAML's name must match; names are immutable and built-in presets are read-only. Read the current document with get first.",
      {
        name: z.string().describe('existing preset name'),
        yaml: z.string().describe('full replacement preset YAML; its name field must match'),
      },
      async (a) => guard(async () => json(await host.update(a.name, a.yaml))),
    ),
    pluginTool(
      'delete',
      'Delete a custom agent preset file. Built-in presets are read-only and unknown names error.',
      { name: z.string().describe('preset name') },
      async (a) =>
        guard(async () => {
          await host.remove(a.name)
          return json({ ok: true, name: a.name })
        }),
    ),
  ]
}

/** The agent-tools host built-in. requiresCwd is false — presets live under
 *  the state dir, independent of any session cwd. */
export function createAgentTools(host: AgentToolsHost): HostBuiltinToolServer {
  return {
    name: AGENT_TOOLS_SERVER_NAME,
    description: 'List, inspect, validate, create, update and delete custom agent presets',
    defaultEnabled: true,
    requiresCwd: false,
    tools: buildAgentTools(host),
  }
}
