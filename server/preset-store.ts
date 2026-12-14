// YAML preset store.
//
// `<stateDir>/presets/*.yml|*.yaml` is the user-facing catalog and the only
// writable truth; built-in presets are shipped as YAML strings and parsed
// through the same path, so a built-in and a user file cannot drift in
// validation. Each record keeps its raw YAML (for the editor) and a
// best-effort document even when parsing failed, so `listPresets()` can show
// broken files with their diagnostics.
//
// Writes are immediate and atomic (`writeTextAtomic` under a cross-process
// file lease). New files get a deterministic safe name derived from the preset
// name; an update keeps the path a scanned custom file already has, so
// hand-named files are repaired in place instead of duplicated.
//
// The one-shot legacy upgrade reads `agent-definitions.json`, writes each
// valid entry as a YAML preset, and only then renames the JSON to a unique
// `.migrated[.N]` backup — a failed write leaves the JSON in place for the
// next boot. Entries the upgrade cannot carry over are reported by name and
// reason instead of disappearing silently.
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
  emptyComposition,
  mergeAgentPresets,
  parseAgentPresetYaml,
  serializeAgentPreset,
  validateAgentPresetDocument,
} from '../shared/agent-preset.js'
import type { AgentStoreReadSurface, StoredAgentDefinition } from '../shared/agent-definitions.js'
import { DEFAULT_DIR_NAME } from '../shared/transcript-format.js'
import { coerceStoredAgentDefinition } from './agent-definition-store.js'
import { acquireFileWriteLease } from './file-lease.js'
import { writeTextAtomic } from './json-file-store.js'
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

export interface LegacyMigrationResult {
  migrated: string[]
  skipped: Array<{ name: string; reason: string }>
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

/** Deterministic file name for a store-created preset, so renaming a preset is
 *  the only way to land in a different file. The hash suffix keeps names whose
 *  sanitized prefixes collide apart. */
function safeFileName(name: string): string {
  const prefix = name.trim().replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60)
  return `${prefix}-${createHash('sha256').update(name).digest('hex').slice(0, 8)}.yml`
}

function assertWritableName(name: string): void {
  if (name.includes('/') || name.includes('\n')) {
    throw new Error(`preset name "${name}" cannot contain "/" or a newline`)
  }
}

/** The deterministic target path holds a file that is not the record being
 *  written (a hand-named preset, or an unreadable leftover). Refuse instead of
 *  letting the atomic rename replace it. */
class PresetTargetOccupiedError extends Error {
  constructor(name: string, path: string) {
    super(`preset "${name}" cannot be saved: ${path} is already occupied by another file`)
    this.name = 'PresetTargetOccupiedError'
  }
}

/** Whether a non-directory entry exists at `path`. Directories are excluded on
 *  purpose: rename cannot replace one, so the write fails loudly on its own. */
async function pathHoldsFile(path: string): Promise<boolean> {
  try {
    return !(await fs.lstat(path)).isDirectory()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    // The path cannot be inspected; treat it as occupied rather than risk
    // replacing whatever is there.
    return true
  }
}

/** Windows reports transient sharing violations and directory races on
 *  rename; retry those briefly instead of failing the whole migration. */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'])
const RENAME_ATTEMPTS = 5
const RENAME_RETRY_BASE_MS = 25

async function pathExists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (!code || !RENAME_RETRY_CODES.has(code) || attempt >= RENAME_ATTEMPTS) throw err
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_BASE_MS * attempt))
    }
  }
}

/** First free `<legacyFile>.migrated[.N]` path; an existing backup is never
 *  overwritten. */
async function uniqueBackupPath(legacyFile: string): Promise<string> {
  const base = `${legacyFile}.migrated`
  let candidate = base
  for (let index = 1; await pathExists(candidate); index++) {
    candidate = `${base}.${index}`
  }
  return candidate
}

/** Why the assembled preset document cannot be stored, or undefined when it is
 *  valid. The name check mirrors `assertWritableName`, which every other write
 *  edge enforces but coerced legacy values bypass. */
function presetDocumentProblem(doc: AgentPresetDocument): string | undefined {
  const validation = validateAgentPresetDocument(doc)
  if (!validation.ok) {
    return `invalid preset document: ${describeDiagnostics(validation.diagnostics)}`
  }
  try {
    assertWritableName(doc.name)
  } catch {
    return 'invalid preset document: name must not contain "/" or a newline'
  }
  return undefined
}

function describeDiagnostics(diagnostics: readonly AgentPresetDiagnostic[]): string {
  return diagnostics
    .map((diagnostic) => (diagnostic.path ? `${diagnostic.path}: ${diagnostic.message}` : diagnostic.message))
    .join('; ')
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
  private readonly legacyFile: string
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
    this.legacyFile = join(stateDir, 'agent-definitions.json')
    this.builtinYaml = opts.builtins ?? BUILTIN_PRESETS
  }

  /** Absolute `<stateDir>/presets` directory. */
  get presetsDir(): string {
    return this.dir
  }

  async load(): Promise<StoredAgentPreset[]> {
    try {
      const { migrated, skipped } = await this.migrateLegacyDefinitions()
      if (migrated.length > 0) {
        log.info(
          `migrated ${migrated.length} legacy agent definition${migrated.length === 1 ? '' : 's'} to presets: ${migrated.join(', ')}`,
        )
      }
      for (const entry of skipped) {
        log.warn(`skipped legacy agent ${JSON.stringify(entry.name)}: ${entry.reason}`)
      }
    } catch (err) {
      // Leave the JSON in place: the next boot retries the migration. Files
      // written before the failure are valid presets, so the scan below still
      // shows them.
      log.error(
        `legacy agent migration failed; ${this.legacyFile} is left in place: ${errorMessage(err)}`,
      )
    }
    await this.syncFromDisk()
    return this.listPresets()
  }

  /** Writes land on disk before their promise resolves, so the base store's
   *  flush surface (bootstrap/shutdown) has nothing to drain. */
  flush(): Promise<void> {
    return Promise.resolve()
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

  /** Create a custom preset from the minimal dialog shape. The prompt falls
   *  back to a one-line persona so the preset is immediately usable. */
  async createFromMinimal(input: {
    name: string
    description: string
    prompt?: string
  }): Promise<StoredAgentPreset> {
    const name = input.name.trim()
    assertWritableName(name)
    if (this.getPreset(name)) {
      throw new Error(`preset "${name}" already exists`)
    }
    const doc: AgentPresetDocument = {
      version: AGENT_PRESET_VERSION,
      name,
      enabled: true,
      description: input.description,
      prompt: input.prompt?.trim() || `You are ${name}. ${input.description}`.trim(),
    }
    const validation = validateAgentPresetDocument(doc)
    if (!validation.ok) {
      throw new Error(`invalid preset "${name}": ${describeDiagnostics(validation.diagnostics)}`)
    }
    const path = join(this.dir, safeFileName(name))
    await this.writeYamlFile(path, serializeAgentPreset(doc), name)
    await this.syncFromDisk()
    return this.recordAtPath(path, name)
  }

  /** Save YAML for `name`. A new name creates its deterministic file; an
   *  existing custom file keeps its path (hand-named files included). The
   *  YAML's own `name` must match — names are immutable. */
  async write(name: string, yaml: string): Promise<StoredAgentPreset> {
    assertWritableName(name)
    const existing = this.findCustom(name)
    if (!existing && this.getPreset(name)?.source === 'builtin') {
      throw new Error(`preset "${name}" is built-in and read-only`)
    }
    const { doc, diagnostics } = parseAgentPresetYaml(yaml)
    if (!doc || diagnostics.length > 0) {
      throw new Error(
        `invalid preset YAML for "${name}": ${describeDiagnostics(diagnostics) || 'missing document'}`,
      )
    }
    if (doc.name !== name) {
      throw new Error(`preset YAML declares name "${doc.name}", expected "${name}"`)
    }
    const path = existing?.path ?? join(this.dir, safeFileName(name))
    await this.writeYamlFile(path, yaml, name, { inPlace: existing !== undefined })
    await this.syncFromDisk()
    return this.recordAtPath(path, name)
  }

  /** Flip the on/off switch without touching any other field. */
  async setEnabled(name: string, enabled: boolean): Promise<void> {
    const record = this.findCustom(name) ?? this.getPreset(name)
    if (!record) throw new Error(`preset "${name}" not found`)
    if (record.source === 'builtin') {
      throw new Error(`preset "${name}" is built-in and read-only`)
    }
    const { doc } = parseAgentPresetYaml(record.yaml)
    if (!doc) {
      throw new Error(`preset "${name}" has invalid YAML and cannot be toggled`)
    }
    await this.write(name, serializeAgentPreset({ ...doc, enabled }))
  }

  /** Delete the custom file for `name`; built-ins are read-only. A custom
   *  file shadowing a built-in is removable (the built-in resurfaces). */
  async remove(name: string): Promise<void> {
    const custom = this.findCustom(name)
    if (!custom) {
      if (this.listPresets().some((preset) => preset.doc.name === name && preset.source === 'builtin')) {
        throw new Error(`preset "${name}" is built-in and read-only`)
      }
      throw new Error(`preset "${name}" not found`)
    }
    const lease = acquireFileWriteLease(
      `${custom.path}.lock`,
      (detail) => new Error(`preset "${name}" is locked by another process (${detail})`),
    )
    try {
      await fs.rm(custom.path, { force: true })
    } finally {
      lease.release()
    }
    await this.syncFromDisk()
  }

  /** One-shot upgrade from the JSON agent store. Every valid definition is
   *  written as a YAML preset; the JSON file is renamed to a unique
   *  `.migrated[.N]` backup only after every write succeeds, so a failure
   *  leaves the source intact for the next boot (already-written presets are
   *  skipped then). Entries that cannot be carried over come back in
   *  `skipped` with the reason instead of disappearing silently. */
  async migrateLegacyDefinitions(): Promise<LegacyMigrationResult> {
    let raw: string
    try {
      raw = await fs.readFile(this.legacyFile, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { migrated: [], skipped: [] }
      }
      throw err
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      throw new Error(`legacy ${basename(this.legacyFile)} is not valid JSON: ${errorMessage(err)}`)
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`legacy ${basename(this.legacyFile)} is not an array`)
    }

    const existingNames = await this.collectExistingNames()
    const migrated: string[] = []
    const skipped: LegacyMigrationResult['skipped'] = []

    for (const [index, value] of parsed.entries()) {
      const definition = coerceStoredAgentDefinition(value)
      if (!definition) {
        const rawName = (value as { name?: unknown } | null)?.name
        skipped.push({
          name: typeof rawName === 'string' && rawName.trim() ? rawName : `#${index}`,
          reason: 'invalid agent definition shape',
        })
        continue
      }
      const { createdAt: _createdAt, updatedAt: _updatedAt, ...agentFields } = definition
      const doc: AgentPresetDocument = {
        version: AGENT_PRESET_VERSION,
        ...agentFields,
        composition: emptyComposition(),
      }
      const documentProblem = presetDocumentProblem(doc)
      if (documentProblem) {
        skipped.push({ name: definition.name, reason: documentProblem })
        continue
      }
      if (existingNames.has(definition.name)) {
        skipped.push({ name: definition.name, reason: 'a preset with this name already exists' })
        continue
      }
      const target = join(this.dir, safeFileName(definition.name))
      try {
        await this.writeYamlFile(target, serializeAgentPreset(doc), definition.name)
      } catch (err) {
        if (err instanceof PresetTargetOccupiedError) {
          skipped.push({ name: definition.name, reason: 'target file already exists' })
          continue
        }
        throw err
      }
      existingNames.add(definition.name)
      migrated.push(definition.name)
    }

    await renameWithRetry(this.legacyFile, await uniqueBackupPath(this.legacyFile))
    return { migrated, skipped }
  }

  private async writeYamlFile(
    path: string,
    yaml: string,
    name: string,
    options: { inPlace?: boolean } = {},
  ): Promise<void> {
    const lease = acquireFileWriteLease(
      `${path}.lock`,
      (detail) => new Error(`preset "${name}" is locked by another process (${detail})`),
    )
    try {
      // A create on a new name targets safeFileName(name), which may already
      // hold a hand-named preset (its declared name differs) or an unreadable
      // file the scan could not associate with this name. The rename would
      // silently replace it, so refuse while holding the write lease.
      if (!options.inPlace && (await pathHoldsFile(path))) {
        throw new PresetTargetOccupiedError(name, path)
      }
      await writeTextAtomic(this.dir, path, yaml)
    } finally {
      lease.release()
    }
  }

  private findCustom(name: string): (StoredAgentPreset & { path: string }) | undefined {
    return this.listPresets().find(
      (preset): preset is StoredAgentPreset & { path: string } =>
        preset.doc.name === name && preset.source === 'custom' && preset.path !== null,
    )
  }

  private recordAtPath(path: string, name: string): StoredAgentPreset {
    const record = this.listPresets().find((preset) => preset.path === path)
    if (!record) throw new Error(`preset "${name}" was written to ${path} but could not be read back`)
    return record
  }

  /** Names a migration would collide with: built-ins and every preset the
   *  store or the presets directory already knows, including hand-named files
   *  whose deterministic path would not match their declared name. */
  private async collectExistingNames(): Promise<Set<string>> {
    const names = new Set<string>([...this.active.keys(), ...this.inactiveByName.keys()])
    for (const yaml of this.builtinYaml) {
      const { doc } = parseAgentPresetYaml(yaml)
      if (doc) names.add(doc.name)
    }
    let entries
    try {
      entries = await fs.readdir(this.dir, { withFileTypes: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return names
      throw err
    }
    for (const entry of entries) {
      if (!entry.isFile() || !isYamlFileName(entry.name)) continue
      const path = join(this.dir, entry.name)
      try {
        const yaml = await fs.readFile(path, 'utf8')
        const { doc } = parseAgentPresetYaml(yaml)
        names.add(doc?.name ?? fallbackDoc(yaml, fileStem(entry.name)).name)
      } catch (err) {
        log.warn(`could not inspect ${path} before migration: ${errorMessage(err)}`)
      }
    }
    return names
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
      const {
        name: _name,
        enabled: _enabled,
        createdAt: _createdAt,
        updatedAt: _updatedAt,
        hooks: _h,
        ...rest
      } = def
      out[def.name] = rest
    }
    return out
  }
}