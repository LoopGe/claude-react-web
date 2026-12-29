// MCP guidance and slash-command catalog helpers for the native prompt.
// Pure projections over the live MCP connections and discovered command rows;
// no session state lives here.

import type { NativeMcpConnections } from '../mcp/connections.js'
import {
  BUILTIN_COMMANDS,
  mcpPromptArguments,
  mcpPromptCommandRows,
  type NativeCommand,
} from '../commands.js'
import { renderMcpPromptMessages } from '../mcp/prompt-render.js'
import type { NativeSkillCommand } from '../skills.js'

/** The `# MCP Server Instructions` section, exactly the CLI's wording: the
 *  handshake advisory text of every connected server that supplied any.
 *  Empty when nothing supplied instructions, so it never occupies a prompt
 *  slot for a plain tools-only setup. Read per turn so a reconnect or a
 *  `setMcpServers` replace lands on the next round. */
export function mcpInstructionsSection(mcp: NativeMcpConnections | undefined): string {
  if (!mcp || typeof mcp.instructions !== 'function') return ''
  const entries = mcp.instructions()
  if (entries.length === 0) return ''
  const blocks = entries.map((entry) => `## ${entry.server}\n${entry.instructions}`)
  return [
    '# MCP Server Instructions',
    'The following MCP servers have provided instructions for how to use their tools and resources:',
    ...blocks,
  ].join('\n')
}

/** MCP prompt rows of the CURRENTLY connected servers. Read at catalog /
 *  turn time (not cached on the session): the connections own the prompt
 *  discovery, so a reconnect or a `setMcpServers` replace is reflected
 *  without a second source of truth. */
export function mcpPromptCommands(mcp: NativeMcpConnections | undefined): NativeCommand[] {
  // The method guard keeps a partially-shaped connections stub (tests build
  // one) from breaking the whole catalog fetch.
  if (!mcp || typeof mcp.promptCommands !== 'function') return []
  return mcpPromptCommandRows(mcp.promptCommands())
}

/** Resolve a `/mcp__<server>__<prompt> args` row: map the typed positional
 *  arguments, call `prompts/get`, render the returned messages to text. */
export async function renderMcpPromptCommand(
  mcp: NativeMcpConnections | undefined,
  cmd: NativeCommand,
  args: string,
  signal: AbortSignal,
): Promise<string> {
  const spec = cmd.mcpPrompt
  if (!spec || !mcp) throw new Error(`MCP prompt command is not available: ${cmd.name}`)
  const promptArguments = mcpPromptArguments(cmd, args)
  const result = await mcp.getPrompt(spec.server, spec.prompt, promptArguments, signal)
  return renderMcpPromptMessages(spec.server, result)
}

/** The full slash surface: builtin rows, then discovered custom rows, then
 *  qualified plugin rows, then the current skill view's rows — deduped by
 *  lowercased name so a command wins a same-name skill, a builtin wins a
 *  same-name custom file, and a plugin command wins a same-name plugin
 *  skill. Display names stay as authored; only the dedupe key is
 *  case-folded. */
export function commandCatalog(
  custom: readonly NativeCommand[],
  plugin: readonly NativeCommand[],
  skillCommands: readonly NativeSkillCommand[],
  mcpPrompts: readonly NativeCommand[] = [],
): NativeSkillCommand[] {
  const out: NativeSkillCommand[] = []
  const seen = new Set<string>()
  const push = (row: NativeSkillCommand): void => {
    const key = row.name.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(row)
  }
  for (const cmd of BUILTIN_COMMANDS) {
    push({ name: cmd.name, description: cmd.description, argumentHint: cmd.argumentHint, builtin: true })
  }
  for (const cmd of custom) {
    push({ name: cmd.name, description: cmd.description, argumentHint: cmd.argumentHint })
  }
  for (const cmd of plugin) {
    push({ name: cmd.name, description: cmd.description, argumentHint: cmd.argumentHint })
  }
  for (const cmd of mcpPrompts) {
    push({ name: cmd.name, description: cmd.description, argumentHint: cmd.argumentHint })
  }
  for (const row of skillCommands) push(row)
  return out
}
