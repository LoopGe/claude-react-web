// Declared per-route model capabilities.
//
// Capability is DECLARED for an exact model route, never guessed from an id
// substring. Resolution is
//
//   1. profile override — `ProviderProfile.modelCapabilities[<exact id>]`
//   2. shipped catalog  — the routes this app was tested against (exact ids,
//                         see SHIPPED_MODEL_CAPABILITIES below)
//   3. route default    — no thinking, no effort levels, no fast mode
//
// Each field resolves independently, so a declaration may override one fact
// (`{ thinking: true }`) and inherit the rest from the shipped catalog entry —
// the DSH "absent = inherit catalog" rule. A declared `false` / `[]` is an
// explicit opt-out, not a missing value.
//
// Why declarations instead of the old keyword table: on gateway/proxy
// deployments a configured id carries a provider prefix (`ppio/pa/...`) and
// says nothing about the model's real capabilities, so substring matching
// classified every non-Claude route as non-thinking. A route that DOES reason
// was unreachable: the UI chip was hidden AND the request-side gate stripped
// the field (see `anthropic-stream.ts`). The shipped catalog keeps the routes
// this app ships defaults for working without requiring any config; everything
// else is one declaration away.

import type { EffortLevel } from './sdk-shapes/index.js'

export type { EffortLevel }

/** What a route declares about itself. Omitted fields inherit the next tier. */
export interface ModelCapabilityDeclaration {
  /** Extended thinking: `true` = the route accepts a thinking config,
   *  `false` = explicitly non-thinking (the request gate must omit the field).
   *  Always-on-thinking routes still accept `{type:'disabled'}` on forks —
   *  that distinction is a wire-compat fact this phase does not model. */
  thinking?: boolean
  /** Reasoning-effort levels the route offers (`output_config.effort`). A level
   *  outside this list is omitted at build time, never sent as a 400. */
  effort?: readonly EffortLevel[]
  /** Fast mode (`speed:'fast'` + the beta header). Anthropic-specific. */
  fastMode?: boolean
}

/** The resolved, always-complete capability set for one route. */
export interface ModelCapabilities {
  thinking: boolean
  /** Readonly by contract: consumers that mirror it into a mutable session
   *  field copy it (`[...caps.effort]`) so no caller can mutate a shared
   *  default array. */
  effort: readonly EffortLevel[]
  fastMode: boolean
  /** Which tier answered: a profile declaration, the shipped catalog, or the
   *  route default. Diagnostic only — callers must never branch on it. */
  source: 'declared' | 'catalog' | 'default'
}

/** The answer for a route nobody declared anything about: fail-soft. Thinking
 *  is OFF because an undeclared route on a gateway is far more likely to
 *  reject the field than to ignore it (a 400 kills the turn, a hidden chip is
 *  a one-line config fix), and effort/fast mode are Anthropic wire features. */
export const DEFAULT_MODEL_CAPABILITIES: Readonly<ModelCapabilities> = Object.freeze({
  thinking: false,
  // Frozen, not a bare literal: Object.freeze is SHALLOW, and the resolver
  // returns this very object for every undeclared route — a mutable-cast push
  // would otherwise poison every later default resolution.
  effort: Object.freeze([]) as readonly EffortLevel[],
  fastMode: false,
  source: 'default',
})

/** The API's full effort ladder, as a runtime membership list (config
 *  validation and the live-control path both refuse an invalid level loudly
 *  instead of silently omitting it). */
export const EFFORT_LEVEL_VALUES: readonly EffortLevel[] = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])

const OPUS_LEVELS: readonly EffortLevel[] = EFFORT_LEVEL_VALUES
const SONNET_LEVELS: readonly EffortLevel[] = Object.freeze(['low', 'medium', 'high', 'max'])
const NO_LEVELS: readonly EffortLevel[] = Object.freeze([])

function entry(decl: ModelCapabilityDeclaration): ModelCapabilityDeclaration {
  return Object.freeze(decl)
}

/** The Claude routes this app ships and documents, declared by EXACT id — the
 *  replacement for the removed `opus`/`sonnet` substring table. Entries are
 *  copied from the vendor's per-model effort/thinking/fast-mode documentation;
 *  a gateway-prefixed id (`ppio/pa/...`) is a DIFFERENT route and has to be
 *  declared in the profile, because only the operator knows what that endpoint
 *  actually serves. Keep this list in step with `DEFAULTS.modelList`
 *  (config.test pins it). */
export const SHIPPED_MODEL_CAPABILITIES: Readonly<Record<string, ModelCapabilityDeclaration>> = Object.freeze({
  // Opus 4.8 / Opus 5 — the only fast-mode-eligible families.
  'claude-opus-4-8': entry({ thinking: true, effort: OPUS_LEVELS, fastMode: true }),
  'claude-opus-5': entry({ thinking: true, effort: OPUS_LEVELS, fastMode: true }),
  'claude-opus-5-5': entry({ thinking: true, effort: OPUS_LEVELS, fastMode: true }),
  'anthropic/claude-opus-5': entry({ thinking: true, effort: OPUS_LEVELS, fastMode: true }),
  'anthropic/claude-opus-4-8': entry({ thinking: true, effort: OPUS_LEVELS, fastMode: true }),
  // Other Opus ids: thinking + effort, no fast mode.
  'claude-opus-4-20250514': entry({ thinking: true, effort: OPUS_LEVELS }),
  'claude-opus-4-1': entry({ thinking: true, effort: OPUS_LEVELS }),
  'claude-opus-4-5': entry({ thinking: true, effort: OPUS_LEVELS }),
  'claude-opus-4-6': entry({ thinking: true, effort: OPUS_LEVELS }),
  'claude-opus-4-7': entry({ thinking: true, effort: OPUS_LEVELS }),
  // Sonnet family: thinking + 4 effort levels (no xhigh).
  'anthropic/claude-sonnet-4-20250514': entry({ thinking: true, effort: SONNET_LEVELS }),
  'claude-sonnet-4-20250514': entry({ thinking: true, effort: SONNET_LEVELS }),
  'claude-sonnet-4-5': entry({ thinking: true, effort: SONNET_LEVELS }),
  'claude-sonnet-4-6': entry({ thinking: true, effort: SONNET_LEVELS }),
  'claude-sonnet-5': entry({ thinking: true, effort: SONNET_LEVELS }),
  // Haiku: the ids this app lists are the non-thinking variants.
  'claude-haiku-3-5-20241022': entry({ thinking: false, effort: NO_LEVELS }),
  'claude-haiku-3-5': entry({ thinking: false, effort: NO_LEVELS }),
  'claude-haiku-4-5': entry({ thinking: false, effort: NO_LEVELS }),
  'claude-haiku-4-7': entry({ thinking: false, effort: NO_LEVELS }),
})

/** Do two resolved sets describe the same route behaviour?
 *
 *  Compared WITHOUT `source`: a route declared with the catalog's own values
 *  behaves exactly like one that inherits them, and treating those as different
 *  would make the settings card announce "N sessions still use the previous
 *  declaration" after an edit that changed nothing on the wire. */
export function sameCapabilities(a: ModelCapabilities, b: ModelCapabilities): boolean {
  if (a.thinking !== b.thinking || a.fastMode !== b.fastMode) return false
  if (a.effort.length !== b.effort.length) return false
  return a.effort.every((level, i) => level === b.effort[i])
}

/** A field a declaration can break. Absent on a whole-entry issue. */
export type CapabilityField = 'thinking' | 'effort' | 'fastMode'

/** Why a declaration is unusable. One vocabulary for every door: the load
 *  path logs these, the write path answers 400 with them, and the editor marks
 *  fields with them — so a rule can only disagree with itself in one place. */
export type CapabilityIssueReason =
  | 'empty-model-id'
  | 'not-an-object'
  | 'unknown-field'
  | 'thinking-not-boolean'
  | 'fastMode-not-boolean'
  | 'effort-not-array'
  | 'invalid-effort'

/** One refused declaration, addressable down to its field. */
export interface CapabilityIssue {
  /** Declared route the entry belongs to (`''` for the empty-id entry). */
  model: string
  field?: CapabilityField
  reason: CapabilityIssueReason
  /** Offending value a human needs to see (`thinkingg`, `"high-ish"`). */
  detail?: string
}

/** Everything a hand-written or typed declaration can get wrong, per entry.
 *
 *  Pure and total: callers choose the policy (the load path drops with a
 *  warning, the write path refuses with these issues, the editor draws them on
 *  the control the user touched). Returns at most one issue per entry — the
 *  first field in reading order — because a save is refused anyway and a run of
 *  red lines per row is noise.
 *
 *  Client-side reuse is the point: the rules are structural, so the settings
 *  card can predict a refusal without a round trip, and a mark it draws from
 *  the draft disappears as soon as the draft is corrected.
 */
export function declarationIssues(model: string, declaration: unknown): CapabilityIssue[] {
  if (!model) return [{ model, reason: 'empty-model-id' }]
  if (typeof declaration !== 'object' || declaration === null || Array.isArray(declaration)) {
    return [{ model, reason: 'not-an-object' }]
  }
  const fields = declaration as Record<string, unknown>
  const unknownKeys = Object.keys(fields).filter(
    (k) => k !== 'thinking' && k !== 'effort' && k !== 'fastMode',
  )
  if (unknownKeys.length > 0) {
    return [{ model, reason: 'unknown-field', detail: unknownKeys.join(', ') }]
  }
  if (fields.thinking !== undefined && typeof fields.thinking !== 'boolean') {
    return [{ model, field: 'thinking', reason: 'thinking-not-boolean' }]
  }
  if (fields.fastMode !== undefined && typeof fields.fastMode !== 'boolean') {
    return [{ model, field: 'fastMode', reason: 'fastMode-not-boolean' }]
  }
  if (fields.effort !== undefined) {
    if (!Array.isArray(fields.effort)) {
      return [{ model, field: 'effort', reason: 'effort-not-array' }]
    }
    for (const level of fields.effort) {
      if (typeof level !== 'string' || !(EFFORT_LEVEL_VALUES as readonly string[]).includes(level)) {
        return [{ model, field: 'effort', reason: 'invalid-effort', detail: String(level) }]
      }
    }
  }
  return []
}

/** The only shape a capability source needs: a profile carrying declarations.
 *  Structural (not the `ProviderProfile` type) so this module stays free of a
 *  profile ↔ capability type cycle. */
export interface ModelCapabilitySource {
  modelCapabilities?: Readonly<Record<string, ModelCapabilityDeclaration>>
}

function copyLevels(levels: readonly EffortLevel[] | undefined): readonly EffortLevel[] {
  return levels ? [...levels] : []
}

/** Resolve one route's capabilities: override → catalog → route default, with
 *  the tiers merged PER FIELD (a declaration that only sets `thinking` keeps
 *  the catalog's effort ladder). Never throws; a missing model is the default.
 */
export function resolveModelCapabilities(
  source: ModelCapabilitySource | undefined,
  model: string | undefined,
  catalog: Readonly<Record<string, ModelCapabilityDeclaration>> = SHIPPED_MODEL_CAPABILITIES,
): ModelCapabilities {
  const declared = model ? source?.modelCapabilities?.[model] : undefined
  const known = model ? catalog[model] : undefined
  // The frozen constant IS the default answer — one definition, so a change to
  // it cannot leave this branch behind. Its effort array is frozen and empty;
  // consumers that mirror it into a mutable field copy it (see ModelCapabilities).
  if (!declared && !known) return DEFAULT_MODEL_CAPABILITIES
  return {
    thinking: declared?.thinking ?? known?.thinking ?? false,
    effort: copyLevels(declared?.effort ?? known?.effort),
    fastMode: declared?.fastMode ?? known?.fastMode ?? false,
    source: declared ? 'declared' : 'catalog',
  }
}
