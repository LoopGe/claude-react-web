// Declared per-route model capabilities.
//
// Capability is DECLARED for an exact model route, never guessed from an id
// substring. Resolution is
//
//   1. profile override — `ProviderProfile.modelCapabilities[<exact id>]`
//   2. shipped catalog  — the routes this app was tested against (exact ids,
//                         see SHIPPED_MODEL_CAPABILITIES below)
//   3. route default    — no thinking, no reasoning levels, no fast mode
//
// Each field resolves independently, so a declaration may override one fact
// (`{ thinking: true }`) and inherit the rest from the shipped catalog entry —
// the DSH "absent = inherit catalog" rule. A declared `false` is an explicit
// opt-out, not a missing value.
//
// Reasoning levels follow the DSH shape: level ids are opaque strings owned by
// the model route, each mapped to the API value it sends (`reasoningEfforts`),
// plus an optional `defaultEffort`. A legacy `effort: string[]` declaration is
// still read and normalized to an identity map. The canonical low/medium/high/
// xhigh/max ids survive only as catalog defaults and migration seeds.

/** Opaque reasoning-effort id. Stored/sent only as declared by the model. */
export type ReasoningEffortId = string

/** Backwards-compatible name for the same opaque id. */
export type EffortLevel = ReasoningEffortId

/** The API value a level sends. `null` / empty string means "do not send an
 *  effort field at all" (an off/omit level). */
export type ReasoningWireValue = string | null

/** Client-safe display metadata for one selectable reasoning level. */
export interface EffortOption {
  readonly id: ReasoningEffortId
  readonly name: string
}

/** One selectable reasoning level plus the wire value it sends. */
export interface ReasoningEffortOption extends EffortOption {
  readonly wire: ReasoningWireValue
}

/** Resolved reasoning metadata for one exact model route. */
export interface ModelReasoning {
  /** Ordered least → greatest, in declaration order. */
  readonly efforts: readonly ReasoningEffortOption[]
  readonly defaultEffort?: ReasoningEffortId
}

/** What a route declares about itself. Omitted fields inherit the next tier. */
export interface ModelCapabilityDeclaration {
  /** Extended thinking: `true` = the route accepts a thinking config,
   *  `false` = explicitly non-thinking (the request gate must omit the field). */
  thinking?: boolean
  /**
   * Selectable reasoning levels in DSH shape: key = offered level id, value =
   * API/wire spelling sent for it (e.g. `{ max: 'ultra' }`). `null` (or empty
   * string) means "send no effort field" for that level. `false` declares a
   * route with no reasoning levels; absent inherits the shipped catalog.
   */
  reasoningEfforts?: false | Readonly<Record<ReasoningEffortId, ReasoningWireValue>>
  /** Default level when a session names none; must be offered by the resolved levels. */
  defaultEffort?: ReasoningEffortId
  /** Fast mode (`speed:'fast'` + the beta header). Anthropic-specific. */
  fastMode?: boolean
  /** Legacy effort subset; read and normalized into `reasoningEfforts`. */
  effort?: readonly ReasoningEffortId[]
}

/** The resolved, always-complete capability set for one route. */
export interface ModelCapabilities {
  thinking: boolean
  /** Resolved reasoning metadata (offered levels, wire values, default). */
  reasoning: ModelReasoning
  /** @deprecated Derived level ids for callers that have not moved to
   *  `reasoning` yet; removed once every caller reads the metadata object. */
  effort: readonly ReasoningEffortId[]
  fastMode: boolean
  /** Which tier answered: a profile declaration, the shipped catalog, or the
   *  route default. Diagnostic only — callers must never branch on it. */
  source: 'declared' | 'catalog' | 'default'
}

/** The answer for a route nobody declared anything about: fail-soft. Thinking
 *  is OFF because an undeclared route on a gateway is far more likely to reject
 *  the field than ignore it (a 400 kills the turn, a hidden chip is a one-line
 *  config fix). */
const EMPTY_REASONING: ModelReasoning = Object.freeze({
  efforts: Object.freeze([]) as readonly ReasoningEffortOption[],
})

export const DEFAULT_MODEL_CAPABILITIES: Readonly<ModelCapabilities> = Object.freeze({
  thinking: false,
  reasoning: EMPTY_REASONING,
  // Frozen, not a bare literal: Object.freeze is SHALLOW, and the resolver
  // returns this very object for every undeclared route — a mutable-cast push
  // would otherwise poison every later default resolution.
  effort: Object.freeze([]) as readonly ReasoningEffortId[],
  fastMode: false,
  source: 'default',
})

/** The canonical ladder, kept for catalog defaults and legacy migration. It is
 *  NOT a validation whitelist: model declarations may use any valid id. */
export const CANONICAL_EFFORT_IDS: readonly ReasoningEffortId[] = Object.freeze([
  'low', 'medium', 'high', 'xhigh', 'max',
])

/** @deprecated historical name for {@link CANONICAL_EFFORT_IDS}. */
export const EFFORT_LEVEL_VALUES: readonly ReasoningEffortId[] = CANONICAL_EFFORT_IDS

const CANONICAL_EFFORT_NAMES: Readonly<Record<string, string>> = Object.freeze({
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
})

/** Valid level ids are non-empty, bounded and safe as object keys / CSS data
 *  attributes. Opaque otherwise: `off`, `minimal`, `turbo` are all valid. */
const EFFORT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/

export function isValidEffortId(value: unknown): value is ReasoningEffortId {
  return typeof value === 'string' && EFFORT_ID_PATTERN.test(value)
}

/** Display label derived from a level id: canonical ids keep their established
 *  capitalization; custom ids capitalize the first letter. */
export function reasoningEffortName(id: ReasoningEffortId): string {
  return CANONICAL_EFFORT_NAMES[id] ?? (id.length > 0 ? id[0]!.toUpperCase() + id.slice(1) : id)
}

/** @deprecated historical name for {@link reasoningEffortName}. */
export function effortLevelName(id: ReasoningEffortId): string {
  return reasoningEffortName(id)
}

function identityWireMap(
  ids: readonly ReasoningEffortId[],
): Readonly<Record<ReasoningEffortId, ReasoningWireValue>> {
  const map: Record<ReasoningEffortId, ReasoningWireValue> = {}
  for (const id of ids) map[id] = id
  return Object.freeze(map)
}

function entry(decl: ModelCapabilityDeclaration): ModelCapabilityDeclaration {
  return Object.freeze(decl)
}

const OPUS_EFFORTS = identityWireMap(CANONICAL_EFFORT_IDS)
const SONNET_EFFORTS = identityWireMap(['low', 'medium', 'high', 'max'])

/** The Claude routes this app ships and documents, declared by EXACT id. */
export const SHIPPED_MODEL_CAPABILITIES: Readonly<Record<string, ModelCapabilityDeclaration>> = Object.freeze({
  // Opus 4.8 / Opus 5 — the only fast-mode-eligible families.
  'claude-opus-4-8': entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: 'high', fastMode: true }),
  'claude-opus-5': entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: 'high', fastMode: true }),
  'claude-opus-5-5': entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: 'high', fastMode: true }),
  'anthropic/claude-opus-5': entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: 'high', fastMode: true }),
  'anthropic/claude-opus-4-8': entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: 'high', fastMode: true }),
  // Other Opus ids: thinking + effort, no fast mode.
  'claude-opus-4-20250514': entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: 'high' }),
  'claude-opus-4-1': entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: 'high' }),
  'claude-opus-4-5': entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: 'high' }),
  'claude-opus-4-6': entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: 'high' }),
  'claude-opus-4-7': entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: 'high' }),
  // Sonnet family: thinking + 4 effort levels (no xhigh).
  'anthropic/claude-sonnet-4-20250514': entry({ thinking: true, reasoningEfforts: SONNET_EFFORTS, defaultEffort: 'high' }),
  'claude-sonnet-4-20250514': entry({ thinking: true, reasoningEfforts: SONNET_EFFORTS, defaultEffort: 'high' }),
  'claude-sonnet-4-5': entry({ thinking: true, reasoningEfforts: SONNET_EFFORTS, defaultEffort: 'high' }),
  'claude-sonnet-4-6': entry({ thinking: true, reasoningEfforts: SONNET_EFFORTS, defaultEffort: 'high' }),
  'claude-sonnet-5': entry({ thinking: true, reasoningEfforts: SONNET_EFFORTS, defaultEffort: 'high' }),
  // Haiku: the ids this app lists are the non-thinking variants.
  'claude-haiku-3-5-20241022': entry({ thinking: false, reasoningEfforts: false }),
  'claude-haiku-3-5': entry({ thinking: false, reasoningEfforts: false }),
  'claude-haiku-4-5': entry({ thinking: false, reasoningEfforts: false }),
  'claude-haiku-4-7': entry({ thinking: false, reasoningEfforts: false }),
})

/** Do two resolved sets describe the same route behaviour?
 *
 *  Compared WITHOUT `source`: a route declared with the catalog's own values
 *  behaves exactly like one that inherits them, and treating those as different
 *  would make the settings card announce "N sessions still use the previous
 *  declaration" after an edit that changed nothing on the wire. */
export function sameCapabilities(a: ModelCapabilities, b: ModelCapabilities): boolean {
  if (a.thinking !== b.thinking || a.fastMode !== b.fastMode) return false
  if (a.reasoning.defaultEffort !== b.reasoning.defaultEffort) return false
  const ae = a.reasoning.efforts
  const be = b.reasoning.efforts
  if (ae.length !== be.length) return false
  for (let i = 0; i < ae.length; i += 1) {
    const left = ae[i]!
    const right = be[i]!
    if (left.id !== right.id || left.name !== right.name || left.wire !== right.wire) return false
  }
  return true
}

/** A field a declaration can break. */
export type CapabilityField = 'thinking' | 'fastMode' | 'effort' | 'reasoningEfforts' | 'defaultEffort'

/** Why a declaration is unusable. One vocabulary for every door. */
export type CapabilityIssueReason =
  | 'empty-model-id'
  | 'not-an-object'
  | 'unknown-field'
  | 'thinking-not-boolean'
  | 'fastMode-not-boolean'
  | 'effort-not-array'
  | 'invalid-effort'
  | 'effort-conflict'
  | 'reasoning-efforts-not-object'
  | 'reasoning-efforts-empty'
  | 'invalid-reasoning-level'
  | 'invalid-reasoning-wire'
  | 'default-effort-invalid'
  | 'default-effort-not-offered'

/** One refused declaration, addressable down to its field. */
export interface CapabilityIssue {
  /** Declared route the entry belongs to (`''` for the empty-id entry). */
  model: string
  field?: CapabilityField
  reason: CapabilityIssueReason
  /** Offending value a human needs to see (`thinkingg`, `"high-ish"`). */
  detail?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Normalize one raw wire value: `null` / blank means "send no effort field";
 *  surrounding whitespace is trimmed; any other shape is rejected. */
export function normalizeReasoningWireValue(value: unknown): ReasoningWireValue | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return value === '' ? null : undefined
  return trimmed
}

function normalizeWire(value: unknown): ReasoningWireValue | undefined {
  return normalizeReasoningWireValue(value)
}

/** One normalized level entry (id + wire) from a declaration. */
type EffortEntry = readonly [id: ReasoningEffortId, wire: ReasoningWireValue]

type LevelSource =
  | { kind: 'explicit-none' }
  | { kind: 'levels'; entries: readonly EffortEntry[] }

/**
 * Canonical stored declaration: unknown/malformed shapes are dropped, legacy
 * `effort` arrays become identity `reasoningEfforts` in array order (`[]` →
 * `false`), and blank wires become `null`. The one normalizer shared by the
 * server storage path and the settings editor/JSON door so they cannot drift.
 */
export function normalizeModelCapabilityDeclaration(
  declaration: ModelCapabilityDeclaration | Readonly<Record<string, unknown>> | undefined,
): ModelCapabilityDeclaration {
  if (!isPlainObject(declaration)) return Object.freeze({})
  const fields = declaration as Record<string, unknown>
  const out: {
    thinking?: boolean
    reasoningEfforts?: false | Readonly<Record<ReasoningEffortId, ReasoningWireValue>>
    defaultEffort?: ReasoningEffortId
    fastMode?: boolean
  } = {}
  if (typeof fields.thinking === 'boolean') out.thinking = fields.thinking
  if (fields.reasoningEfforts === false) {
    out.reasoningEfforts = false
  } else if (isPlainObject(fields.reasoningEfforts)) {
    const map: Record<ReasoningEffortId, ReasoningWireValue> = {}
    for (const [id, rawWire] of Object.entries(fields.reasoningEfforts)) {
      if (!isValidEffortId(id)) continue
      const wire = normalizeWire(rawWire)
      if (wire === undefined) continue
      map[id] = wire
    }
    out.reasoningEfforts = Object.freeze(map)
  } else if (Array.isArray(fields.effort)) {
    const seen = new Set<ReasoningEffortId>()
    const map: Record<ReasoningEffortId, ReasoningWireValue> = {}
    for (const id of fields.effort) {
      if (!isValidEffortId(id) || seen.has(id)) continue
      seen.add(id)
      map[id] = id
    }
    out.reasoningEfforts = Object.keys(map).length === 0 ? false : Object.freeze(map)
  }
  if (typeof fields.defaultEffort === 'string' && fields.defaultEffort.length > 0) {
    out.defaultEffort = fields.defaultEffort
  }
  if (typeof fields.fastMode === 'boolean') out.fastMode = fields.fastMode
  return Object.freeze(out)
}

/** Normalize one declaration's effort fields (legacy array or DSH dict).
 *  Invalid entries are skipped here; `declarationIssues` is the gate that
 *  refuses malformed declarations at write doors. */
function levelSourceOf(declaration: ModelCapabilityDeclaration | undefined): LevelSource | undefined {
  if (declaration === undefined) return undefined
  const normalized = normalizeModelCapabilityDeclaration(declaration)
  if (normalized.reasoningEfforts === false) return { kind: 'explicit-none' }
  if (normalized.reasoningEfforts !== undefined) {
    return { kind: 'levels', entries: Object.entries(normalized.reasoningEfforts) }
  }
  return undefined
}

function levelsOf(source: LevelSource | undefined): readonly EffortEntry[] {
  return source?.kind === 'levels' ? source.entries : []
}

/** The effective level source for a resolved route: declared, else catalog. */
function chosenLevelSource(
  declared: ModelCapabilityDeclaration | undefined,
  known: ModelCapabilityDeclaration | undefined,
): LevelSource | undefined {
  return levelSourceOf(declared) ?? levelSourceOf(known)
}

function buildReasoning(
  entries: readonly (readonly [ReasoningEffortId, ReasoningWireValue])[],
  defaultEffort: ReasoningEffortId | undefined,
): ModelReasoning {
  const efforts = entries.map(([id, wire]) => Object.freeze({
    id,
    name: reasoningEffortName(id),
    wire,
  }))
  return Object.freeze({
    efforts: Object.freeze(efforts),
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
  })
}

/** The only shape a capability source needs: a profile carrying declarations. */
export interface ModelCapabilitySource {
  modelCapabilities?: Readonly<Record<string, ModelCapabilityDeclaration>>
}

/**
 * Resolve one route's capabilities: override → catalog → route default, per
 * field. Never throws; a missing model is the default.
 */
export function resolveModelCapabilities(
  source: ModelCapabilitySource | undefined,
  model: string | undefined,
  catalog: Readonly<Record<string, ModelCapabilityDeclaration>> = SHIPPED_MODEL_CAPABILITIES,
): ModelCapabilities {
  const declared = model ? source?.modelCapabilities?.[model] : undefined
  const known = model ? catalog[model] : undefined
  if (!declared && !known) return DEFAULT_MODEL_CAPABILITIES

  const entries = levelsOf(chosenLevelSource(declared, known))

  const declaredDefault = declared?.defaultEffort
  const knownDefault = known?.defaultEffort
  const offered = new Set(entries.map(([id]) => id))
  const defaultEffort = declaredDefault !== undefined && offered.has(declaredDefault)
    ? declaredDefault
    : knownDefault !== undefined && offered.has(knownDefault)
      ? knownDefault
      : undefined

  const reasoning = buildReasoning(entries, defaultEffort)
  return {
    thinking: declared?.thinking ?? known?.thinking ?? false,
    reasoning,
    // Transitional derived view for callers that still read `effort`.
    effort: Object.freeze(reasoning.efforts.map(effort => effort.id)),
    fastMode: declared?.fastMode ?? known?.fastMode ?? false,
    source: declared ? 'declared' : 'catalog',
  }
}

/**
 * Resolve the wire spelling for a requested level. A supported request wins;
 * an absent or no-longer-offered request falls back to the model default (or
 * sends nothing when no default exists) — never to another offered level.
 * A level whose wire is `null` deliberately sends no effort field.
 */
export function resolveEffortWire(
  reasoning: ModelReasoning,
  requested: ReasoningEffortId | undefined,
): string | undefined {
  const wireOf = (id: ReasoningEffortId | undefined): string | undefined => {
    if (id === undefined) return undefined
    const option = reasoning.efforts.find(effort => effort.id === id)
    if (option === undefined || option.wire === null || option.wire === '') return undefined
    return option.wire
  }
  if (requested !== undefined) {
    const exact = reasoning.efforts.find(effort => effort.id === requested)
    if (exact !== undefined) return wireOf(exact.id)
  }
  return wireOf(reasoning.defaultEffort)
}

/** Effective offered level ids a declaration would resolve to (declared or catalog). */
function effectiveLevelIds(
  model: string,
  fields: Record<string, unknown>,
  catalog: Readonly<Record<string, ModelCapabilityDeclaration>>,
): ReadonlySet<ReasoningEffortId> {
  const declared = fields as ModelCapabilityDeclaration
  return new Set(levelsOf(chosenLevelSource(declared, catalog[model])).map(([id]) => id))
}

/** Everything a hand-written or typed declaration can get wrong, per entry. */
export function declarationIssues(
  model: string,
  declaration: unknown,
  catalog: Readonly<Record<string, ModelCapabilityDeclaration>> = SHIPPED_MODEL_CAPABILITIES,
): CapabilityIssue[] {
  if (!model) return [{ model, reason: 'empty-model-id' }]
  if (!isPlainObject(declaration)) {
    return [{ model, reason: 'not-an-object' }]
  }
  const fields = declaration as Record<string, unknown>
  const allowed = new Set(['thinking', 'fastMode', 'effort', 'reasoningEfforts', 'defaultEffort'])
  const unknownKeys = Object.keys(fields).filter((k) => !allowed.has(k))
  if (unknownKeys.length > 0) {
    return [{ model, reason: 'unknown-field', detail: unknownKeys.join(', ') }]
  }
  if (fields.thinking !== undefined && typeof fields.thinking !== 'boolean') {
    return [{ model, field: 'thinking', reason: 'thinking-not-boolean' }]
  }
  if (fields.fastMode !== undefined && typeof fields.fastMode !== 'boolean') {
    return [{ model, field: 'fastMode', reason: 'fastMode-not-boolean' }]
  }
  if (fields.effort !== undefined && fields.reasoningEfforts !== undefined) {
    return [{ model, field: 'reasoningEfforts', reason: 'effort-conflict' }]
  }
  if (fields.effort !== undefined) {
    if (!Array.isArray(fields.effort)) {
      return [{ model, field: 'effort', reason: 'effort-not-array' }]
    }
    for (const level of fields.effort) {
      if (!isValidEffortId(level)) {
        return [{ model, field: 'effort', reason: 'invalid-effort', detail: String(level) }]
      }
    }
  }
  if (fields.reasoningEfforts !== undefined && fields.reasoningEfforts !== false) {
    const value = fields.reasoningEfforts
    if (!isPlainObject(value)) {
      return [{ model, field: 'reasoningEfforts', reason: 'reasoning-efforts-not-object' }]
    }
    const entries = Object.entries(value)
    if (entries.length === 0) {
      return [{ model, field: 'reasoningEfforts', reason: 'reasoning-efforts-empty' }]
    }
    for (const [level, wire] of entries) {
      if (!isValidEffortId(level)) {
        return [{ model, field: 'reasoningEfforts', reason: 'invalid-reasoning-level', detail: level }]
      }
      if (wire !== null && wire !== '' && (typeof wire !== 'string' || wire.trim().length === 0)) {
        return [{ model, field: 'reasoningEfforts', reason: 'invalid-reasoning-wire', detail: level }]
      }
    }
  }
  if (fields.defaultEffort !== undefined) {
    if (!isValidEffortId(fields.defaultEffort)) {
      return [{ model, field: 'defaultEffort', reason: 'default-effort-invalid', detail: String(fields.defaultEffort) }]
    }
    const offered = effectiveLevelIds(model, fields, catalog)
    if (!offered.has(fields.defaultEffort)) {
      return [{ model, field: 'defaultEffort', reason: 'default-effort-not-offered', detail: fields.defaultEffort }]
    }
  }
  return []
}
