// Read-only YAML preset store.
//
// `<stateDir>/presets/*.yml|*.yaml` is the user-facing catalog; built-in
// presets are shipped as YAML strings and parsed through the same path, so a
// built-in and a user file cannot drift in validation. Each record keeps its
// raw YAML (for the editor) and a best-effort document even when parsing
// failed, so `listPresets()` can show broken files with their diagnostics.
//
// The store projects onto the native agent read surface: a valid preset is
// compiled to `StoredAgentDefinition` (preset-only `composition` stripped by
// `compileAgentPreset`). Resolution errors (bad file, missing `extends`
// target, cycle) keep a record listable/editable but exclude it from
// get/list/getEnabledDefinitions.

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, resolve as resolvePath } from 'node:path'
import { parseDocument } from 'yaml'
import type { AgentPresetDiagnostic, AgentPresetDocument } from '../shared/agent-preset.js'
import {
  AGENT_PRESET_VERSION,
  compileAgentPreset,
  mergeAgentPresets,
  parseAgentPresetYaml,
} from '../shared/agent-preset.js'
import type { AgentStoreReadSurface, StoredAgentDefinition } from '../shared/agent-definitions.js'
import { DEFAULT_DIR_NAME } from '../shared/transcript-format.js'
import { createLogger } from './log.js'
import { BUILTIN_PRESETS } from './preset-builtins.js'

const log = createLogger('preset-store')

/** How many `extends` hops a chain may take before resolution fails. */
const MAX_EXTENDS_DEPTH = 8

export interface StoredAgentPreset {
  /** Best-effort document. When the YAML failed to validate this carries the
   *  parseable fields (name, enabled, description, prompt) and the record sits
   *  in the inactive list — never in the compiled read surface. */
  doc: AgentPresetDocument
  yaml: string
  path: string | null
  source: 'builtin' | 'custom'
  diagnostics: AgentPresetDiagnostic[]
  updatedAt: number
  hash: string
}

export interface PresetStoreOptions {
  stateDir?: string
  /** Override the built-in YAML catalog (tests pass `[]`). */
  builtins?: readonly string[]
}

export interface ResolvedAgentPresetDoc {
  doc: AgentPresetDocument
  /** Root-first `extends` chain, e.g. `['base', 'child']`. */
  chain: string[]
  diagnostics: AgentPresetDiagnostic[]
}

function isYamlFileName(name: string): boolean {
  return /\.(ya?ml)$/i.test(name)
}

function fileStem(fileName: string): string {
  return basename(fileName, extname(fileName))
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function hasErrors(diagnostics: readonly AgentPresetDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === 'error')
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** Best-effort document for a file that failed validation: read the scalars a
 *  human can still recognize, fall back to the file name. Diagnostics on the
 *  record carry the real reason. */
function fallbackDoc(yamlText: string, fallbackName: string): AgentPresetDocument {
  let raw: Record<string, unknown> = {}
  try {
    const parsed = parseDocument(yamlText).toJS() as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      raw = parsed as Record<string, unknown>
    }
  } catch {
    // Unparseable YAML: the file stem is all we know.
  }
  const text = (value: unknown, fallback: string): string =>
    typeof value === 'string' && value.trim().length > 0 ? value : fallback
  return {
    version: AGENT_PRESET_VERSION,
    name: text(raw.name, fallbackName),
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    description: text(raw.description, ''),
    prompt: text(raw.prompt, ''),
  }
}

function parseRecord(input: {
  yaml: string
  path: string | null
  source: StoredAgentPreset['source']
  updatedAt: number
  fallbackName: string
}): StoredAgentPreset {
  const { doc, diagnostics } = parseAgentPresetYaml(input.yaml)
  return {
    doc: doc ?? fallbackDoc(input.yaml, input.fallbackName),
    yaml: input.yaml,
    path: input.path,
    source: input.source,
    diagnostics,
    updatedAt: input.updatedAt,
    hash: hashText(input.yaml),
  }
}

function unreadableRecord(path: string, fallbackName: string, cause: unknown): StoredAgentPreset {
  return {
    doc: {
      version: AGENT_PRESET_VERSION,
      name: fallbackName,
      enabled: true,
      description: '',
      prompt: '',
    },
    yaml: '',
    path,
    source: 'custom',
    diagnostics: [{ path: '', message: `failed to read preset file: ${errorMessage(cause)}`, severity: 'error' }],
    updatedAt: 0,
    hash: '',
  }
}

export class PresetStore implements AgentStoreReadSurface {
  private readonly dir: string
  private readonly builtinYaml: readonly string[]
  /** Valid winners by preset name (custom beats built-in). */
  private active = new Map<string, StoredAgentPreset>()
  /** Broken/duplicate files and shadowed built-ins, listable but excluded from
   *  the read surface. */
  private inactive: StoredAgentPreset[] = []
  /** First inactive record per name, so a broken file stays addressable. */
  private inactiveByName = new Map<string, StoredAgentPreset>()

  constructor(opts: PresetStoreOptions = {}) {
    const stateDir = resolvePath(opts.stateDir ?? join(homedir(), DEFAULT_DIR_NAME))
    this.dir = join(stateDir, 'presets')
    this.builtinYaml = opts.builtins ?? BUILTIN_PRESETS
  }

  /** Absolute `<stateDir>/presets` directory. */
  get presetsDir(): string {
    return this.dir
  }

  async load(): Promise<StoredAgentPreset[]> {
    await this.syncFromDisk()
    return this.listPresets()
  }

  /** Re-scan built-ins and `<presetsDir>/*.yml|*.yaml`, then swap the maps in
   *  one step so a concurrent reader never observes a half-built catalog. */
  async syncFromDisk(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true })

    const builtins = this.builtinYaml.map((yaml, index) =>
      parseRecord({
        yaml,
        path: null,
        source: 'builtin',
        updatedAt: 0,
        fallbackName: `builtin-${index + 1}`,
      }),
    )

    let fileNames: string[] = []
    try {
      const entries = await fs.readdir(this.dir, { withFileTypes: true })
      fileNames = entries
        .filter((entry) => entry.isFile() && isYamlFileName(entry.name))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.error(`failed to scan ${this.dir}: ${errorMessage(err)}`)
      }
    }

    const customs: StoredAgentPreset[] = []
    for (const fileName of fileNames) {
      const path = join(this.dir, fileName)
      try {
        const [yaml, stats] = await Promise.all([fs.readFile(path, 'utf8'), fs.stat(path)])
        customs.push(
          parseRecord({ yaml, path, source: 'custom', updatedAt: stats.mtimeMs, fallbackName: fileStem(fileName) }),
        )
      } catch (err) {
        log.error(`failed to read preset ${path}: ${errorMessage(err)}`)
        customs.push(unreadableRecord(path, fileStem(fileName), err))
      }
    }

    const active = new Map<string, StoredAgentPreset>()
    const inactive: StoredAgentPreset[] = []
    const inactiveByName = new Map<string, StoredAgentPreset>()
    const retainInactive = (record: StoredAgentPreset) => {
      inactive.push(record)
      if (!inactiveByName.has(record.doc.name)) inactiveByName.set(record.doc.name, record)
    }

    for (const record of builtins) {
      if (hasErrors(record.diagnostics)) {
        log.error(`built-in preset "${record.doc.name}" failed validation`)
        retainInactive(record)
        continue
      }
      active.set(record.doc.name, record)
    }

    for (const record of customs) {
      const name = record.doc.name
      if (hasErrors(record.diagnostics)) {
        retainInactive(record)
        continue
      }
      const existing = active.get(name)
      if (!existing) {
        active.set(name, record)
        continue
      }
      if (existing.source === 'builtin') {
        existing.diagnostics.push({
          path: 'name',
          message: `shadowed by custom preset "${name}"`,
          severity: 'warning',
        })
        log.warn(`built-in preset "${name}" is shadowed by ${record.path ?? 'a custom preset'}`)
        // Keep the shadowed built-in listable (with its warning) while the
        // custom record stays the active winner.
        retainInactive(existing)
        active.set(name, record)
        continue
      }
      // Two user files declaring the same name: sorted scan order keeps the
      // first, the loser stays listable with a warning.
      record.diagnostics.push({
        path: 'name',
        message: `duplicate preset name "${name}"; ${existing.path ?? 'an earlier preset'} wins`,
        severity: 'warning',
      })
      log.warn(`duplicate preset name "${name}" in ${record.path ?? 'a preset file'}; keeping ${existing.path ?? 'the first'}`)
      retainInactive(record)
    }

    this.active = active
    this.inactive = inactive
    this.inactiveByName = inactiveByName
  }

  listPresets(): StoredAgentPreset[] {
    return [...this.active.values(), ...this.inactive]
  }

  getPreset(name: string): StoredAgentPreset | undefined {
    return this.active.get(name) ?? this.inactiveByName.get(name)
  }

  /** Resolve `extends` into one merged document. Returns `undefined` only for
   *  an unknown name; a known preset with resolution errors comes back with
   *  error diagnostics (and is excluded from the compiled read surface). */
  resolveDoc(name: string): ResolvedAgentPresetDoc | undefined {
    const record = this.active.get(name) ?? this.inactiveByName.get(name)
    if (!record) return undefined
    return this.resolveRecord(record, [])
  }

  private resolveRecord(record: StoredAgentPreset, dependents: readonly string[]): ResolvedAgentPresetDoc {
    const name = record.doc.name

    if (dependents.includes(name)) {
      const chain = [...dependents].reverse()
      chain.push(name)
      return {
        doc: record.doc,
        chain,
        diagnostics: [
          {
            path: 'composition.extends',
            message: `extends cycle detected: ${chain.join(' -> ')}`,
            severity: 'error',
          },
        ],
      }
    }
    if (dependents.length >= MAX_EXTENDS_DEPTH) {
      return {
        doc: record.doc,
        chain: [...dependents].reverse().concat(name),
        diagnostics: [
          {
            path: 'composition.extends',
            message: `extends chain exceeds ${MAX_EXTENDS_DEPTH} levels`,
            severity: 'error',
          },
        ],
      }
    }
    if (hasErrors(record.diagnostics)) {
      return { doc: record.doc, chain: [name], diagnostics: [...record.diagnostics] }
    }

    const parentName = record.doc.composition?.extends
    if (parentName === undefined) {
      return { doc: record.doc, chain: [name], diagnostics: [...record.diagnostics] }
    }

    const parentRecord = this.active.get(parentName) ?? this.inactiveByName.get(parentName)
    if (!parentRecord) {
      return {
        doc: record.doc,
        chain: [name],
        diagnostics: [
          {
            path: 'composition.extends',
            message: `preset "${name}" extends "${parentName}", which is not defined`,
            severity: 'error',
          },
        ],
      }
    }

    const parent = this.resolveRecord(parentRecord, [name, ...dependents])
    if (hasErrors(parent.diagnostics)) return parent
    return {
      doc: mergeAgentPresets(parent.doc, record.doc),
      chain: [...parent.chain, name],
      diagnostics: [...parent.diagnostics, ...record.diagnostics],
    }
  }

  get(name: string): StoredAgentDefinition | undefined {
    const resolved = this.resolveDoc(name)
    if (!resolved || hasErrors(resolved.diagnostics)) return undefined
    const preset = this.getPreset(name)
    if (!preset) return undefined
    return compileAgentPreset(resolved.doc, { createdAt: 0, updatedAt: preset.updatedAt })
  }

  has(name: string): boolean {
    return this.get(name) !== undefined
  }

  list(): StoredAgentDefinition[] {
    const definitions: StoredAgentDefinition[] = []
    for (const name of this.active.keys()) {
      const definition = this.get(name)
      if (definition) definitions.push(definition)
    }
    return definitions
  }

  /** Enabled definitions in SDK `Options.agents` shape (bookkeeping stripped),
   *  mirroring `enabledAgentDefinition` from the native lookup. */
  getEnabledDefinitions(): Record<
    string,
    Omit<StoredAgentDefinition, 'name' | 'enabled' | 'createdAt' | 'updatedAt'>
  > {
    const out: Record<string, Omit<StoredAgentDefinition, 'name' | 'enabled' | 'createdAt' | 'updatedAt'>> = {}
    for (const def of this.list()) {
      if (!def.enabled) continue
      const { name: _name, enabled: _enabled, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = def
      out[def.name] = rest
    }
    return out
  }
}