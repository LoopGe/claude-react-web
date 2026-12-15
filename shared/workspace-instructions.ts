// Resolved workspace-instruction chain configuration, shared by the host
// config loader, the host readers/composer and the native instruction
// controller. Defaults equal the behavior the chain had when every knob was a
// module constant.

export interface WorkspaceInstructionConfig {
  /** UTF-8 byte budget for each instruction chain (user-global, project) in
   *  one rendered message. `0` disables workspace-instruction loading. */
  readonly maxBytes: number
  /** Maximum UTF-8 bytes read from one instruction source file; larger files
   *  are skipped and reported as unavailable. */
  readonly maxSourceBytes: number
  /** Directory-entry names that mark the project base while walking upward
   *  from the session working directory. Empty = no marker (base is cwd). */
  readonly projectRootMarkers: readonly string[]
  /** Ordered per-directory base candidates accepted from memory sources. */
  readonly instructionFileCandidates: readonly string[]
  /** Ordered per-directory local-overlay candidates accepted after the base
   *  candidates. Empty disables local overlays. */
  readonly localInstructionFileCandidates: readonly string[]
}

export const DEFAULT_WORKSPACE_INSTRUCTION_CONFIG: WorkspaceInstructionConfig = Object.freeze({
  maxBytes: 65_536,
  maxSourceBytes: 1_048_576,
  projectRootMarkers: Object.freeze(['.git']),
  instructionFileCandidates: Object.freeze(['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md']),
  localInstructionFileCandidates: Object.freeze(['AGENTS.local.md', 'CLAUDE.local.md']),
})

export interface ResolvedWorkspaceInstructionConfig {
  config: WorkspaceInstructionConfig
  warnings: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Directory-entry name: one path segment, no traversal or separators. */
function sanitizeMarker(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  if (name === '' || name === '.' || name === '..') return null
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return null
  return name
}

/** Same-directory candidate path: relative POSIX subpath, no traversal. */
function sanitizeCandidate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  if (name === '' || name.includes('\0') || name.includes('\\')) return null
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return null
  const segments = name.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null
  return segments.join('/')
}

function resolveStringList(
  raw: unknown,
  fallback: readonly string[],
  sanitize: (value: unknown) => string | null,
  field: string,
  warnings: string[],
): string[] {
  if (raw === undefined) return [...fallback]
  if (!Array.isArray(raw)) {
    warnings.push(`workspaceInstructions.${field}: expected an array of strings; using the default`)
    return [...fallback]
  }
  const out: string[] = []
  const seen = new Set<string>()
  let dropped = 0
  for (const entry of raw) {
    const value = sanitize(entry)
    if (value === null || seen.has(value)) {
      dropped += 1
      continue
    }
    seen.add(value)
    out.push(value)
  }
  if (raw.length > 0 && out.length === 0) {
    warnings.push(`workspaceInstructions.${field}: no valid entries; using the default`)
    return [...fallback]
  }
  if (dropped > 0) {
    warnings.push(`workspaceInstructions.${field}: ignored ${dropped} invalid or duplicate entr${dropped === 1 ? 'y' : 'ies'}`)
  }
  return out
}

/** Validate one raw `workspaceInstructions` config object field by field.
 *  Invalid fields keep their default and append a warning; an explicit empty
 *  array is valid (it means "none"), while a non-empty array whose entries are
 *  all invalid falls back to the default instead of silently disabling. */
export function resolveWorkspaceInstructionConfig(raw: unknown): ResolvedWorkspaceInstructionConfig {
  const defaults = DEFAULT_WORKSPACE_INSTRUCTION_CONFIG
  const warnings: string[] = []
  if (raw === undefined || raw === null) return { config: defaults, warnings }
  if (!isRecord(raw)) {
    warnings.push('workspaceInstructions: expected an object; using defaults')
    return { config: defaults, warnings }
  }

  let maxBytes = defaults.maxBytes
  if (raw.maxBytes !== undefined) {
    const value = raw.maxBytes
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) maxBytes = value
    else warnings.push(`workspaceInstructions.maxBytes: expected a non-negative safe integer; using ${defaults.maxBytes}`)
  }

  let maxSourceBytes = defaults.maxSourceBytes
  if (raw.maxSourceBytes !== undefined) {
    const value = raw.maxSourceBytes
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) maxSourceBytes = value
    else warnings.push(`workspaceInstructions.maxSourceBytes: expected a positive safe integer; using ${defaults.maxSourceBytes}`)
  }

  const projectRootMarkers = resolveStringList(
    raw.projectRootMarkers,
    defaults.projectRootMarkers,
    sanitizeMarker,
    'projectRootMarkers',
    warnings,
  )
  const instructionFileCandidates = resolveStringList(
    raw.instructionFileCandidates,
    defaults.instructionFileCandidates,
    sanitizeCandidate,
    'instructionFileCandidates',
    warnings,
  )
  const localRaw = resolveStringList(
    raw.localInstructionFileCandidates,
    defaults.localInstructionFileCandidates,
    sanitizeCandidate,
    'localInstructionFileCandidates',
    warnings,
  )
  const baseSet = new Set(instructionFileCandidates)
  const localInstructionFileCandidates = localRaw.filter((name) => {
    if (!baseSet.has(name)) return true
    warnings.push(`workspaceInstructions.localInstructionFileCandidates: dropped duplicate "${name}" already listed in instructionFileCandidates`)
    return false
  })

  return {
    config: Object.freeze({
      maxBytes,
      maxSourceBytes,
      projectRootMarkers: Object.freeze(projectRootMarkers),
      instructionFileCandidates: Object.freeze(instructionFileCandidates),
      localInstructionFileCandidates: Object.freeze(localInstructionFileCandidates),
    }),
    warnings,
  }
}

/** Ordered per-directory candidate names: base files first, local overlays after. */
export function orderedInstructionCandidates(config: WorkspaceInstructionConfig): readonly string[] {
  return [...config.instructionFileCandidates, ...config.localInstructionFileCandidates]
}

/** Conventional candidate names from the built-in defaults; a name in this
 *  set is dropped from reads once the config omits it. */
const CONVENTIONAL_INSTRUCTION_CANDIDATES: ReadonlySet<string> = new Set(
  orderedInstructionCandidates(DEFAULT_WORKSPACE_INSTRUCTION_CONFIG),
)

/** Whether a per-directory project candidate may be used under a config:
 *  configured names pass (in configured order), removed conventional names
 *  are filtered out, and custom names contributed by plugins stay allowed
 *  (ranked after configured ones unless listed). */
export function isInstructionCandidateAllowed(
  candidate: string,
  configuredCandidates: ReadonlySet<string>,
): boolean {
  return configuredCandidates.has(candidate) || !CONVENTIONAL_INSTRUCTION_CANDIDATES.has(candidate)
}

/** Canonical serialization for identity/cache keys: fixed field order, so a
 *  semantically equal config with a different property order never churns a
 *  baseline or misses the read cache. */
export function serializeWorkspaceInstructionConfig(config: WorkspaceInstructionConfig): string {
  return JSON.stringify({
    maxBytes: config.maxBytes,
    maxSourceBytes: config.maxSourceBytes,
    projectRootMarkers: config.projectRootMarkers,
    instructionFileCandidates: config.instructionFileCandidates,
    localInstructionFileCandidates: config.localInstructionFileCandidates,
  })
}