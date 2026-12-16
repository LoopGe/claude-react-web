// Shared agent-preset catalog operations.
//
// The /api/presets routes and the first-party `agent-tools` server both call
// these functions, so the model and the UI execute the same read / create /
// update / delete semantics instead of two copies that can drift (the same
// split mcp-ops.ts gives the MCP config tools).
//
// Reads resolve the active winner per name and fold every shadowed/duplicate
// record's diagnostics plus the resolver's composition diagnostics into the
// summary. Writes keep the store's file-lease / atomic-write behavior and map
// store failures onto HttpError.

import { parseAgentPresetYaml } from '../shared/agent-preset.js'
import type { AgentPresetDiagnostic, PresetSummary } from '../shared/agent-preset.js'
import { HttpError } from './errors.js'
import type { PresetResolver } from './preset-resolver.js'
import type { PresetStore, StoredAgentPreset } from './preset-store.js'

export interface PresetDetail {
  preset: PresetSummary
  yaml: string
  diagnostics: AgentPresetDiagnostic[]
}

export interface CreatePresetInput {
  yaml?: unknown
  name?: unknown
  description?: unknown
  prompt?: unknown
}

export function summarizePreset(record: StoredAgentPreset): PresetSummary {
  return {
    name: record.doc.name,
    description: record.doc.description,
    // Legacy DTO field: presets have no disabled state.
    enabled: true,
    source: record.source,
    diagnostics: record.diagnostics,
  }
}

function hasErrors(diagnostics: readonly AgentPresetDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === 'error')
}

/** Merge diagnostic lists, keeping one entry per `severity|path|message`.
 *  Different paths stay distinct even when the message text matches. */
function mergeDiagnostics(lists: readonly (readonly AgentPresetDiagnostic[])[]): AgentPresetDiagnostic[] {
  const seen = new Set<string>()
  const merged: AgentPresetDiagnostic[] = []
  for (const list of lists) {
    for (const diagnostic of list) {
      const key = `${diagnostic.severity}|${diagnostic.path}|${diagnostic.message}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(diagnostic)
    }
  }
  return merged
}

/** The resolver owns composition references (tool servers, MCP servers);
 *  the store only parses YAML. Catalog rows must carry both so a YAML-valid
 *  preset whose references do not resolve does not look healthy. */
function resolverDiagnostics(resolver: PresetResolver, name: string): AgentPresetDiagnostic[] {
  const result = resolver.resolve(name)
  if (result.ok) return result.preset.diagnostics
  if (result.reason === 'invalid') return result.diagnostics
  return []
}

function pickWinner(group: readonly StoredAgentPreset[]): StoredAgentPreset {
  return (
    group.find((candidate) => candidate.source === 'custom' && !hasErrors(candidate.diagnostics)) ??
    group.find((candidate) => candidate.source === 'builtin') ??
    group[0]
  )
}

/** Whether `getPreset()` returned the active winner rather than an inactive
 *  broken/duplicate record. Broken records carry store errors; for the rest,
 *  the winner is the same record the catalog picks. */
function isActiveWinner(store: PresetStore, record: StoredAgentPreset): boolean {
  if (hasErrors(record.diagnostics)) return false
  const group = store.listPresets().filter((candidate) => candidate.doc.name === record.doc.name)
  return pickWinner(group) === record
}

function recordDiagnostics(
  store: PresetStore,
  resolver: PresetResolver,
  record: StoredAgentPreset,
): AgentPresetDiagnostic[] {
  return isActiveWinner(store, record)
    ? mergeDiagnostics([record.diagnostics, resolverDiagnostics(resolver, record.doc.name)])
    : record.diagnostics
}

/** One summary per preset name — the active winner with every record's
 *  diagnostics plus the resolver's composition diagnostics folded in. */
export function summarizePresetCatalog(store: PresetStore, resolver: PresetResolver): PresetSummary[] {
  const byName = new Map<string, StoredAgentPreset[]>()
  for (const record of store.listPresets()) {
    const group = byName.get(record.doc.name)
    if (group) group.push(record)
    else byName.set(record.doc.name, [record])
  }

  return [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, group]) => {
      const record = pickWinner(group)
      return {
        ...summarizePreset(record),
        diagnostics: mergeDiagnostics([
          group.flatMap((candidate) => candidate.diagnostics),
          resolverDiagnostics(resolver, name),
        ]),
      }
    })
}

/** Detail shape for one stored record: summary, raw YAML and diagnostics.
 *  Broken/inactive records are returned too so the editor/model can repair
 *  them; only the active winner gains the resolver's composition diagnostics. */
export function presetDetail(
  store: PresetStore,
  resolver: PresetResolver,
  record: StoredAgentPreset,
): PresetDetail {
  return {
    preset: summarizePreset(record),
    yaml: record.yaml,
    diagnostics: recordDiagnostics(store, resolver, record),
  }
}

export function readPresetDetail(
  store: PresetStore,
  resolver: PresetResolver,
  name: string,
): PresetDetail | null {
  const record = store.getPreset(name)
  return record ? presetDetail(store, resolver, record) : null
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function describeDiagnostics(diagnostics: readonly AgentPresetDiagnostic[]): string {
  return diagnostics
    .map((diagnostic) => (diagnostic.path ? `${diagnostic.path}: ${diagnostic.message}` : diagnostic.message))
    .join('; ')
}

/** The HttpError message carries the flattened diagnostics for non-HTTP
 *  callers (the agent-tools server); HTTP routes emit the structured body. */
function invalidPresetYaml(diagnostics: AgentPresetDiagnostic[]): HttpError {
  const detail = describeDiagnostics(diagnostics)
  return new HttpError(400, detail ? `invalid preset YAML: ${detail}` : 'invalid preset YAML', {
    error: 'invalid preset YAML',
    diagnostics,
  })
}

/** Map store failures onto HTTP. Target collisions and cross-process locks are
 *  conflicts; everything else a store write can reject is a bad request (the
 *  caller has already parsed and validated the YAML). */
function presetStoreWriteError(cause: unknown): HttpError {
  if (cause instanceof HttpError) return cause
  const message = errorMessage(cause)
  if (cause instanceof Error && cause.name === 'PresetTargetOccupiedError') {
    return new HttpError(409, message)
  }
  if (message.includes('locked by another process')) return new HttpError(409, message)
  return new HttpError(400, message)
}

async function withPresetWriteErrors<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write()
  } catch (err) {
    throw presetStoreWriteError(err)
  }
}

function requireWritableCustomPreset(store: PresetStore, name: string): StoredAgentPreset {
  const existing = store.getPreset(name)
  if (!existing) throw new HttpError(404, `preset "${name}" not found`)
  if (existing.source === 'builtin') throw new HttpError(403, `preset "${name}" is built-in and read-only`)
  return existing
}

/** Create a custom preset from either a full YAML document or the minimal
 *  name/description/prompt shape. Names are unique across built-ins and
 *  custom files (including broken records). */
export async function createPreset(store: PresetStore, input: CreatePresetInput): Promise<StoredAgentPreset> {
  if (input.yaml !== undefined) {
    if (typeof input.yaml !== 'string') throw new HttpError(400, 'yaml must be a string')
    const yamlText = input.yaml
    const { doc, diagnostics } = parseAgentPresetYaml(yamlText)
    if (!doc) throw invalidPresetYaml(diagnostics)
    // Create-only; updates go through updatePreset.
    if (store.getPreset(doc.name)) {
      throw new HttpError(409, `preset "${doc.name}" already exists`)
    }
    return withPresetWriteErrors(() => store.write(doc.name, yamlText))
  }

  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) throw new HttpError(400, 'name is required')
  const rawDescription = input.description
  if (rawDescription !== undefined && typeof rawDescription !== 'string') {
    throw new HttpError(400, 'description must be a string')
  }
  const rawPrompt = input.prompt
  if (rawPrompt !== undefined && typeof rawPrompt !== 'string') {
    throw new HttpError(400, 'prompt must be a string')
  }
  if (store.getPreset(name)) throw new HttpError(409, `preset "${name}" already exists`)
  const description = typeof rawDescription === 'string' ? rawDescription : ''
  const prompt = typeof rawPrompt === 'string' ? rawPrompt : undefined

  return withPresetWriteErrors(() => store.createFromMinimal({ name, description, prompt }))
}

/** Replace an existing custom preset's YAML. Built-ins are read-only and the
 *  YAML's own name must match — names are immutable. */
export async function updatePreset(
  store: PresetStore,
  name: string,
  yaml: unknown,
): Promise<StoredAgentPreset> {
  requireWritableCustomPreset(store, name)
  if (typeof yaml !== 'string') throw new HttpError(400, 'yaml is required')
  const yamlText = yaml
  const { doc, diagnostics } = parseAgentPresetYaml(yamlText)
  if (!doc) throw invalidPresetYaml(diagnostics)
  if (doc.name !== name) {
    throw new HttpError(400, `preset YAML declares name "${doc.name}", expected "${name}"`)
  }

  return withPresetWriteErrors(() => store.write(name, yamlText))
}

/** Delete the custom file for `name`; built-ins are read-only. A custom file
 *  shadowing a built-in is removable (the built-in resurfaces). */
export async function deletePreset(store: PresetStore, name: string): Promise<void> {
  requireWritableCustomPreset(store, name)
  await withPresetWriteErrors(() => store.remove(name))
}
