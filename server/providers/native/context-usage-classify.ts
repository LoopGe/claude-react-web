// Pure classification helpers for the native context-usage accounting.
// Maps tool calls to context buckets and produces short human-readable item
// labels from raw tool arguments. No I/O, no session state.

import type { ContextBucketId } from '../../../shared/context-usage.js'
import { parseToolInput } from './vocabulary/types.js'

export const FILE_TOOL_NAMES = new Set([
  'Read', 'Edit', 'Write', 'Glob', 'Grep', 'LS', 'NotebookEdit', 'AttachmentRead',
])

export const SHELL_TOOL_NAMES = new Set([
  'Bash', 'PowerShell', 'Monitor', 'ProcessOutput',
])

export const AGENT_TOOL_NAMES = new Set([
  'Agent', 'Task', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'TaskOutput',
])

export interface ToolCallClassification {
  bucket: ContextBucketId
  label: string
  toolName: string
  isMcp: boolean
}

/** Short single-line snippet for item labels. */
export function snippet(value: string, max = 56): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function argString(input: Record<string, unknown>, key: string): string {
  const value = input[key]
  return typeof value === 'string' ? value : ''
}

/** Pick the most descriptive target from a tool's arguments. */
export function toolTargetLabel(name: string, argsJson: string): string {
  const input = parseToolInput(argsJson)
  const candidate =
    argString(input, 'file_path')
    || argString(input, 'path')
    || argString(input, 'command')
    || argString(input, 'pattern')
    || argString(input, 'query')
    || argString(input, 'url')
    || argString(input, 'description')
    || argString(input, 'skill')
    || argString(input, 'id')
    || argString(input, 'name')
    || argString(input, 'prompt')
  if (candidate) return snippet(candidate)
  return name
}

/** Classify one tool call into a context bucket. MCP tools and anything not
 *  explicitly categorized fall into `other_tools` (we have no code-mode
 *  `execute` tool, so there is no codemode bucket). */
export function classifyToolCall(
  name: string,
  argsJson: string,
  mcpToolNames: ReadonlySet<string>,
): ToolCallClassification {
  const label = toolTargetLabel(name, argsJson)
  if (FILE_TOOL_NAMES.has(name)) return { bucket: 'files', label, toolName: name, isMcp: false }
  if (SHELL_TOOL_NAMES.has(name)) return { bucket: 'shell', label, toolName: name, isMcp: false }
  if (AGENT_TOOL_NAMES.has(name) || name.startsWith('team_')) {
    return { bucket: 'agents', label, toolName: name, isMcp: false }
  }
  return { bucket: 'other_tools', label, toolName: name, isMcp: mcpToolNames.has(name) }
}
