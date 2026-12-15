// Declarative agent preset vocabulary: a YAML document is the writable truth
// for a custom agent. `compileAgentPreset` narrows it to the existing
// `StoredAgentDefinition` read surface; the preset-only `composition` block is
// stripped there and interpreted by the session-create resolver instead.

import { LineCounter, parseDocument, stringify } from 'yaml'
import type { AgentMcpServerSpec, StoredAgentDefinition } from './agent-definitions.js'
import { isSdkAgentPermissionMode } from './agent-definitions.js'
import type { SdkAgentPermissionMode } from './permission-modes.js'
import type { SessionHooksConfig } from './hooks.js'
import { validateSessionHooksConfig } from './hooks.js'

export const AGENT_PRESET_VERSION = 1

/** `inherit` keeps the session default, `none` disables the category, and an
 *  array selects exactly those entries. */
export type AgentPresetSelection = 'inherit' | 'none' | string[]

export type AgentPresetThinking =
  | 'adaptive'
  | { type: 'adaptive' }
  | { type: 'disabled' }
  | { type: 'enabled'; budgetTokens?: number }

export interface AgentPresetComposition {
  extends?: string
  toolServers?: Record<string, boolean>
  contributionSources?: AgentPresetSelection
  mcpServers?: AgentPresetSelection
  thinking?: AgentPresetThinking
}

export interface AgentPresetDocument {
  version: number
  name: string
  /** Legacy YAML field: accepted for old files and preserved on round-trip,
   *  but presets have no disabled state — compile always yields enabled true. */
  enabled: boolean
  description: string
  prompt: string
  tools?: string[]
  disallowedTools?: string[]
  model?: string
  mcpServers?: AgentMcpServerSpec[]
  criticalSystemReminder_EXPERIMENTAL?: string
  skills?: string[]
  initialPrompt?: string
  maxTurns?: number
  autoCompactWindow?: number
  background?: boolean
  omitClaudeMd?: boolean
  memory?: 'user' | 'project' | 'local'
  effort?: ('low' | 'medium' | 'high' | 'xhigh' | 'max') | number
  permissionMode?: SdkAgentPermissionMode
  observer?: string
  observerMessage?: string
  hooks?: SessionHooksConfig
  composition?: AgentPresetComposition
}

export interface AgentPresetDiagnostic {
  path: string
  message: string
  severity: 'error' | 'warning'
  line?: number
  column?: number
}

export type AgentPresetSource = 'builtin' | 'custom'

/** Catalog-card DTO returned by GET /api/presets. */
export interface PresetSummary {
  name: string
  description: string
  /** Legacy field, always true: presets are never disabled. */
  enabled: boolean
  source: AgentPresetSource
  diagnostics: AgentPresetDiagnostic[]
}

/** Session-create option fragment derived from a preset's composition. */
export interface ResolvedPresetSession {
  enabledPlugins?: string[]
  enabledMcpServers?: string[]
  firstPartyTools?: Record<string, boolean>
  thinking?: unknown
}

/** Wire DTO returned by GET /api/presets/:name/resolved. */
export interface ResolvedPreset {
  name: string
  definition: StoredAgentDefinition
  session: ResolvedPresetSession
  diagnostics: AgentPresetDiagnostic[]
}

/** Agent fields a child may override wholesale. `name`, `enabled` and
 *  `composition` merge on their own terms; `version` is not an agent field. */
const AGENT_FIELD_KEYS = [
  'description', 'prompt', 'tools', 'disallowedTools', 'model', 'mcpServers',
  'criticalSystemReminder_EXPERIMENTAL', 'skills', 'initialPrompt', 'maxTurns',
  'autoCompactWindow', 'background', 'omitClaudeMd', 'memory', 'effort',
  'permissionMode', 'observer', 'observerMessage', 'hooks',
] as const satisfies readonly (keyof AgentPresetDocument)[]

const TOP_LEVEL_KEYS = ['version', 'name', 'enabled', ...AGENT_FIELD_KEYS, 'composition'] as const

const COMPOSITION_KEYS = [
  'extends', 'toolServers', 'contributionSources', 'mcpServers', 'thinking',
] as const

const TOP_LEVEL_KEY_SET = new Set<string>(TOP_LEVEL_KEYS)
const COMPOSITION_KEY_SET = new Set<string>(COMPOSITION_KEYS)

const MEMORY_VALUES = ['user', 'project', 'local'] as const
const EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh', 'max'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readRequiredString(
  raw: Record<string, unknown>,
  key: string,
  diagnostics: AgentPresetDiagnostic[],
): string {
  const value = raw[key]
  if (typeof value !== 'string' || value.trim().length === 0) {
    diagnostics.push({ path: key, message: 'must be a non-empty string', severity: 'error' })
    return ''
  }
  return value
}

function readOptionalString(
  raw: Record<string, unknown>,
  key: string,
  diagnostics: AgentPresetDiagnostic[],
): string | undefined {
  const value = raw[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim().length === 0) {
    diagnostics.push({ path: key, message: 'must be a non-empty string', severity: 'error' })
    return undefined
  }
  return value
}

function readOptionalStringArray(
  raw: Record<string, unknown>,
  key: string,
  diagnostics: AgentPresetDiagnostic[],
): string[] | undefined {
  const value = raw[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim().length === 0)) {
    diagnostics.push({ path: key, message: 'must be an array of non-empty strings', severity: 'error' })
    return undefined
  }
  return value as string[]
}

function readOptionalBoolean(
  raw: Record<string, unknown>,
  key: string,
  diagnostics: AgentPresetDiagnostic[],
): boolean | undefined {
  const value = raw[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    diagnostics.push({ path: key, message: 'must be a boolean', severity: 'error' })
    return undefined
  }
  return value
}

function readOptionalFiniteNumber(
  raw: Record<string, unknown>,
  key: string,
  diagnostics: AgentPresetDiagnostic[],
): number | undefined {
  const value = raw[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    diagnostics.push({ path: key, message: 'must be a finite number', severity: 'error' })
    return undefined
  }
  return value
}

/** Accepts a server name or an inline name→config map. The process config's
 *  own field surface is validated where it is consumed; here a preset only has
 *  to carry the SDK-shaped `AgentMcpServerSpec`. */
function readOptionalMcpServers(
  raw: Record<string, unknown>,
  key: string,
  diagnostics: AgentPresetDiagnostic[],
): AgentMcpServerSpec[] | undefined {
  const value = raw[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    diagnostics.push({ path: key, message: 'must be an array of server names or name→config mappings', severity: 'error' })
    return undefined
  }
  let valid = true
  value.forEach((entry, index) => {
    const path = `${key}[${index}]`
    if (typeof entry === 'string') {
      if (entry.trim().length === 0) {
        diagnostics.push({ path, message: 'server name must be non-empty', severity: 'error' })
        valid = false
      }
      return
    }
    if (!isPlainObject(entry) || Object.keys(entry).length === 0) {
      diagnostics.push({ path, message: 'must be a non-empty server name or a name→config mapping', severity: 'error' })
      valid = false
      return
    }
    for (const [name, config] of Object.entries(entry)) {
      if (name.trim().length === 0 || !isPlainObject(config)) {
        diagnostics.push({ path: `${path}.${name}`, message: 'server config must be an object', severity: 'error' })
        valid = false
      }
    }
  })
  return valid ? (value as AgentMcpServerSpec[]) : undefined
}

function readOptionalEnum<T extends string>(
  raw: Record<string, unknown>,
  key: string,
  values: readonly T[],
  diagnostics: AgentPresetDiagnostic[],
): T | undefined {
  const value = raw[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    diagnostics.push({ path: key, message: `must be one of ${values.join(', ')}`, severity: 'error' })
    return undefined
  }
  return value as T
}

function readOptionalEffort(
  raw: Record<string, unknown>,
  diagnostics: AgentPresetDiagnostic[],
): AgentPresetDocument['effort'] | undefined {
  const value = raw.effort
  if (value === undefined) return undefined
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && (EFFORT_VALUES as readonly string[]).includes(value)) {
    return value as (typeof EFFORT_VALUES)[number]
  }
  diagnostics.push({
    path: 'effort',
    message: `must be a finite number or one of ${EFFORT_VALUES.join(', ')}`,
    severity: 'error',
  })
  return undefined
}

function readOptionalHooks(
  raw: Record<string, unknown>,
  diagnostics: AgentPresetDiagnostic[],
): SessionHooksConfig | undefined {
  if (raw.hooks === undefined) return undefined
  const result = validateSessionHooksConfig(raw.hooks)
  if (result.ok) return result.value
  for (const error of result.errors) {
    const path = error.path === 'hooks' ? 'hooks' : `hooks.${error.path}`
    diagnostics.push({ path, message: error.message, severity: 'error' })
  }
  return undefined
}

function readSelection(
  value: unknown,
  path: string,
  diagnostics: AgentPresetDiagnostic[],
): AgentPresetSelection | undefined {
  if (value === 'inherit' || value === 'none') return value
  if (
    Array.isArray(value) &&
    value.every((item) => typeof item === 'string' && item.trim().length > 0)
  ) {
    return value as string[]
  }
  diagnostics.push({
    path,
    message: "must be 'inherit', 'none', or an array of non-empty strings",
    severity: 'error',
  })
  return undefined
}

function readThinking(
  value: unknown,
  path: string,
  diagnostics: AgentPresetDiagnostic[],
): AgentPresetThinking | undefined {
  if (value === 'adaptive') return value
  if (!isPlainObject(value)) {
    diagnostics.push({
      path,
      message: "must be 'adaptive' or a mapping with type 'adaptive', 'disabled' or 'enabled'",
      severity: 'error',
    })
    return undefined
  }
  const type = value.type
  if (type === 'adaptive' || type === 'disabled') {
    const extra = Object.keys(value).filter((key) => key !== 'type')
    for (const key of extra) {
      diagnostics.push({ path: `${path}.${key}`, message: 'unknown field', severity: 'error' })
    }
    return extra.length === 0 ? { type } : undefined
  }
  if (type === 'enabled') {
    const extra = Object.keys(value).filter((key) => key !== 'type' && key !== 'budgetTokens')
    for (const key of extra) {
      diagnostics.push({ path: `${path}.${key}`, message: 'unknown field', severity: 'error' })
    }
    const budget = value.budgetTokens
    if (budget !== undefined && (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0)) {
      diagnostics.push({ path: `${path}.budgetTokens`, message: 'must be a positive number', severity: 'error' })
      return undefined
    }
    if (extra.length > 0) return undefined
    return budget === undefined ? { type: 'enabled' } : { type: 'enabled', budgetTokens: budget }
  }
  diagnostics.push({
    path,
    message: "type must be 'adaptive', 'disabled' or 'enabled'",
    severity: 'error',
  })
  return undefined
}

function validateComposition(
  raw: unknown,
  diagnostics: AgentPresetDiagnostic[],
): AgentPresetComposition | undefined {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) {
    diagnostics.push({ path: 'composition', message: 'must be an object', severity: 'error' })
    return undefined
  }
  for (const key of Object.keys(raw)) {
    if (!COMPOSITION_KEY_SET.has(key)) {
      diagnostics.push({ path: `composition.${key}`, message: `unknown field "${key}"`, severity: 'error' })
    }
  }
  const composition: AgentPresetComposition = {}

  if (raw.extends !== undefined) {
    if (typeof raw.extends !== 'string' || raw.extends.trim().length === 0) {
      diagnostics.push({ path: 'composition.extends', message: 'must be a non-empty preset name', severity: 'error' })
    } else {
      composition.extends = raw.extends
    }
  }

  if (raw.toolServers !== undefined) {
    if (!isPlainObject(raw.toolServers)) {
      diagnostics.push({ path: 'composition.toolServers', message: 'must be a mapping of tool-server name to boolean', severity: 'error' })
    } else {
      const toolServers: Record<string, boolean> = {}
      for (const [name, enabled] of Object.entries(raw.toolServers)) {
        if (name.trim().length === 0) {
          diagnostics.push({ path: 'composition.toolServers', message: 'tool-server names must be non-empty', severity: 'error' })
        } else if (typeof enabled !== 'boolean') {
          diagnostics.push({ path: `composition.toolServers.${name}`, message: 'must be a boolean', severity: 'error' })
        } else {
          toolServers[name] = enabled
        }
      }
      composition.toolServers = toolServers
    }
  }

  if (raw.contributionSources !== undefined) {
    const selection = readSelection(raw.contributionSources, 'composition.contributionSources', diagnostics)
    if (selection !== undefined) composition.contributionSources = selection
  }

  if (raw.mcpServers !== undefined) {
    const selection = readSelection(raw.mcpServers, 'composition.mcpServers', diagnostics)
    if (selection !== undefined) composition.mcpServers = selection
  }

  if (raw.thinking !== undefined) {
    const thinking = readThinking(raw.thinking, 'composition.thinking', diagnostics)
    if (thinking !== undefined) composition.thinking = thinking
  }

  return composition
}

export function validateAgentPresetDocument(
  raw: unknown,
): { ok: true; value: AgentPresetDocument } | { ok: false; diagnostics: AgentPresetDiagnostic[] } {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      diagnostics: [{ path: '', message: 'preset must be a mapping', severity: 'error' }],
    }
  }

  const diagnostics: AgentPresetDiagnostic[] = []
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEY_SET.has(key)) {
      diagnostics.push({ path: key, message: `unknown field "${key}"`, severity: 'error' })
    }
  }

  // A hand-written preset may omit the version or the on/off switch: an
  // absent version means the current format, and an absent flag means enabled.
  const value: AgentPresetDocument = {
    version: AGENT_PRESET_VERSION,
    name: '',
    enabled: true,
    description: '',
    prompt: '',
  }

  if (raw.version !== undefined) {
    if (typeof raw.version !== 'number' || !Number.isInteger(raw.version)) {
      diagnostics.push({ path: 'version', message: 'must be an integer', severity: 'error' })
    } else if (raw.version > AGENT_PRESET_VERSION) {
      diagnostics.push({
        path: 'version',
        message: `unsupported preset version ${raw.version}; this host supports version ${AGENT_PRESET_VERSION}`,
        severity: 'error',
      })
    } else if (raw.version < 1) {
      diagnostics.push({ path: 'version', message: 'must be at least 1', severity: 'error' })
    } else {
      value.version = raw.version
    }
  }

  value.name = readRequiredString(raw, 'name', diagnostics)
  if (raw.enabled !== undefined) {
    const enabled = readOptionalBoolean(raw, 'enabled', diagnostics)
    if (enabled !== undefined) value.enabled = enabled
  }
  value.description = readRequiredString(raw, 'description', diagnostics)
  value.prompt = readRequiredString(raw, 'prompt', diagnostics)

  const tools = readOptionalStringArray(raw, 'tools', diagnostics)
  if (tools !== undefined) value.tools = tools
  const disallowedTools = readOptionalStringArray(raw, 'disallowedTools', diagnostics)
  if (disallowedTools !== undefined) value.disallowedTools = disallowedTools
  const model = readOptionalString(raw, 'model', diagnostics)
  if (model !== undefined) value.model = model
  const mcpServers = readOptionalMcpServers(raw, 'mcpServers', diagnostics)
  if (mcpServers !== undefined) value.mcpServers = mcpServers
  const criticalSystemReminder = readOptionalString(raw, 'criticalSystemReminder_EXPERIMENTAL', diagnostics)
  if (criticalSystemReminder !== undefined) value.criticalSystemReminder_EXPERIMENTAL = criticalSystemReminder
  const skills = readOptionalStringArray(raw, 'skills', diagnostics)
  if (skills !== undefined) value.skills = skills
  const initialPrompt = readOptionalString(raw, 'initialPrompt', diagnostics)
  if (initialPrompt !== undefined) value.initialPrompt = initialPrompt
  const maxTurns = readOptionalFiniteNumber(raw, 'maxTurns', diagnostics)
  if (maxTurns !== undefined) value.maxTurns = maxTurns
  const autoCompactWindow = readOptionalFiniteNumber(raw, 'autoCompactWindow', diagnostics)
  if (autoCompactWindow !== undefined) {
    if (autoCompactWindow <= 0) {
      diagnostics.push({ path: 'autoCompactWindow', message: 'must be a positive number', severity: 'error' })
    } else {
      value.autoCompactWindow = autoCompactWindow
    }
  }
  const background = readOptionalBoolean(raw, 'background', diagnostics)
  if (background !== undefined) value.background = background
  const omitClaudeMd = readOptionalBoolean(raw, 'omitClaudeMd', diagnostics)
  if (omitClaudeMd !== undefined) value.omitClaudeMd = omitClaudeMd
  const memory = readOptionalEnum(raw, 'memory', MEMORY_VALUES, diagnostics)
  if (memory !== undefined) value.memory = memory
  const effort = readOptionalEffort(raw, diagnostics)
  if (effort !== undefined) value.effort = effort

  const permissionMode = raw.permissionMode
  if (permissionMode !== undefined) {
    if (!isSdkAgentPermissionMode(permissionMode)) {
      diagnostics.push({
        path: 'permissionMode',
        message: 'must be an SDK permission mode',
        severity: 'error',
      })
    } else {
      value.permissionMode = permissionMode
    }
  }

  const observer = readOptionalString(raw, 'observer', diagnostics)
  if (observer !== undefined) value.observer = observer
  const observerMessage = readOptionalString(raw, 'observerMessage', diagnostics)
  if (observerMessage !== undefined) value.observerMessage = observerMessage
  const hooks = readOptionalHooks(raw, diagnostics)
  if (hooks !== undefined) value.hooks = hooks

  const composition = validateComposition(raw.composition, diagnostics)
  if (composition !== undefined) value.composition = composition

  if (diagnostics.length > 0) return { ok: false, diagnostics }
  return { ok: true, value }
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export function parseAgentPresetYaml(
  yaml: string,
): { doc?: AgentPresetDocument; diagnostics: AgentPresetDiagnostic[] } {
  const lineCounter = new LineCounter()
  let parsed: ReturnType<typeof parseDocument>
  try {
    parsed = parseDocument(yaml, { uniqueKeys: true, lineCounter })
  } catch (cause) {
    return {
      diagnostics: [{ path: '', message: errorMessage(cause), severity: 'error' }],
    }
  }

  if (parsed.errors.length > 0) {
    return {
      diagnostics: parsed.errors.map((error) => {
        const pos = lineCounter.linePos(error.pos[0])
        return {
          path: '',
          message: error.message,
          severity: 'error' as const,
          line: pos.line,
          column: pos.col,
        }
      }),
    }
  }

  let raw: unknown
  try {
    raw = parsed.toJS({ maxAliasCount: 100 })
  } catch (cause) {
    return {
      diagnostics: [{ path: '', message: errorMessage(cause), severity: 'error' }],
    }
  }

  const result = validateAgentPresetDocument(raw)
  if (!result.ok) return { diagnostics: result.diagnostics }
  return { doc: result.value, diagnostics: [] }
}

function orderedComposition(composition: AgentPresetComposition): Record<string, unknown> {
  const ordered: Record<string, unknown> = {}
  if (composition.extends !== undefined) ordered.extends = composition.extends
  if (composition.toolServers !== undefined) ordered.toolServers = { ...composition.toolServers }
  if (composition.contributionSources !== undefined) ordered.contributionSources = composition.contributionSources
  if (composition.mcpServers !== undefined) ordered.mcpServers = composition.mcpServers
  if (composition.thinking !== undefined) ordered.thinking = composition.thinking
  return ordered
}

export function serializeAgentPreset(doc: AgentPresetDocument): string {
  const ordered: Record<string, unknown> = {
    version: doc.version,
    name: doc.name,
    enabled: doc.enabled,
    description: doc.description,
    prompt: doc.prompt,
  }
  if (doc.tools !== undefined) ordered.tools = doc.tools
  if (doc.disallowedTools !== undefined) ordered.disallowedTools = doc.disallowedTools
  if (doc.model !== undefined) ordered.model = doc.model
  if (doc.mcpServers !== undefined) ordered.mcpServers = doc.mcpServers
  if (doc.criticalSystemReminder_EXPERIMENTAL !== undefined) {
    ordered.criticalSystemReminder_EXPERIMENTAL = doc.criticalSystemReminder_EXPERIMENTAL
  }
  if (doc.skills !== undefined) ordered.skills = doc.skills
  if (doc.initialPrompt !== undefined) ordered.initialPrompt = doc.initialPrompt
  if (doc.maxTurns !== undefined) ordered.maxTurns = doc.maxTurns
  if (doc.autoCompactWindow !== undefined) ordered.autoCompactWindow = doc.autoCompactWindow
  if (doc.background !== undefined) ordered.background = doc.background
  if (doc.omitClaudeMd !== undefined) ordered.omitClaudeMd = doc.omitClaudeMd
  if (doc.memory !== undefined) ordered.memory = doc.memory
  if (doc.effort !== undefined) ordered.effort = doc.effort
  if (doc.permissionMode !== undefined) ordered.permissionMode = doc.permissionMode
  if (doc.observer !== undefined) ordered.observer = doc.observer
  if (doc.observerMessage !== undefined) ordered.observerMessage = doc.observerMessage
  if (doc.hooks !== undefined) ordered.hooks = doc.hooks
  if (doc.composition !== undefined) ordered.composition = orderedComposition(doc.composition)

  const text = stringify(ordered, { lineWidth: 0 })
  return text.endsWith('\n') ? text : `${text}\n`
}

export function compileAgentPreset(
  doc: AgentPresetDocument,
  meta: { createdAt?: number; updatedAt?: number } = {},
): StoredAgentDefinition {
  const definition: StoredAgentDefinition = {
    name: doc.name,
    // Presets have no disabled state; a legacy `enabled: false` is ignored.
    enabled: true,
    description: doc.description,
    prompt: doc.prompt,
    createdAt: meta.createdAt ?? 0,
    updatedAt: meta.updatedAt ?? 0,
  }
  if (doc.tools !== undefined) definition.tools = [...doc.tools]
  if (doc.disallowedTools !== undefined) definition.disallowedTools = [...doc.disallowedTools]
  if (doc.model !== undefined) definition.model = doc.model
  if (doc.mcpServers !== undefined) definition.mcpServers = [...doc.mcpServers]
  if (doc.criticalSystemReminder_EXPERIMENTAL !== undefined) {
    definition.criticalSystemReminder_EXPERIMENTAL = doc.criticalSystemReminder_EXPERIMENTAL
  }
  if (doc.skills !== undefined) definition.skills = [...doc.skills]
  if (doc.initialPrompt !== undefined) definition.initialPrompt = doc.initialPrompt
  if (doc.maxTurns !== undefined) definition.maxTurns = doc.maxTurns
  if (doc.autoCompactWindow !== undefined) definition.autoCompactWindow = doc.autoCompactWindow
  if (doc.background !== undefined) definition.background = doc.background
  if (doc.omitClaudeMd !== undefined) definition.omitClaudeMd = doc.omitClaudeMd
  if (doc.memory !== undefined) definition.memory = doc.memory
  if (doc.effort !== undefined) definition.effort = doc.effort
  if (doc.permissionMode !== undefined) definition.permissionMode = doc.permissionMode
  if (doc.observer !== undefined) definition.observer = doc.observer
  if (doc.observerMessage !== undefined) definition.observerMessage = doc.observerMessage
  if (doc.hooks !== undefined) definition.hooks = doc.hooks
  return definition
}

function copyDefinedField<K extends keyof AgentPresetDocument>(
  target: AgentPresetDocument,
  source: AgentPresetDocument,
  key: K,
): void {
  if (source[key] !== undefined) target[key] = source[key]
}

function mergeComposition(
  base: AgentPresetComposition | undefined,
  child: AgentPresetComposition | undefined,
): AgentPresetComposition | undefined {
  if (base === undefined && child === undefined) return undefined
  const merged: AgentPresetComposition = { ...base }
  delete merged.extends
  if (child !== undefined) {
    if (child.extends !== undefined) delete merged.extends
    if (child.toolServers !== undefined) {
      merged.toolServers = { ...base?.toolServers, ...child.toolServers }
    }
    if (child.contributionSources !== undefined) merged.contributionSources = child.contributionSources
    if (child.mcpServers !== undefined) merged.mcpServers = child.mcpServers
    if (child.thinking !== undefined) merged.thinking = child.thinking
  }
  return merged
}

export function mergeAgentPresets(
  base: AgentPresetDocument,
  child: AgentPresetDocument,
): AgentPresetDocument {
  const merged: AgentPresetDocument = { ...base }
  for (const key of AGENT_FIELD_KEYS) copyDefinedField(merged, child, key)
  merged.name = child.name
  merged.enabled = child.enabled
  const composition = mergeComposition(base.composition, child.composition)
  if (composition === undefined) {
    delete merged.composition
  } else {
    merged.composition = composition
  }
  return merged
}

export function emptyComposition(): AgentPresetComposition {
  return {}
}