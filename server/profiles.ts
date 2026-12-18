// Provider-profile resolution + validation. Pure functions, no import of the
// live `config` singleton (config.ts imports these, never the reverse — the
// only imports here from config.ts are TYPE-only, erased at runtime).

import type { ProviderProfile } from './config.js'
import {
  defaultBaseUrlForProtocol, defaultModelsForProtocol, isProviderProtocol, profileProtocol, type ProviderProtocol,
} from '../shared/profile.js'
import {
  declarationIssues,
  normalizeModelCapabilityDeclaration,
  type CapabilityIssue,
  type ModelCapabilityDeclaration,
} from '../shared/model-capability.js'
import { isReservedProfileTemplateId } from '../shared/profile-templates.js'
import { isPositiveTokenCount, positiveTokenCount } from '../shared/model-facts.js'
import { createLogger } from './log.js'

const log = createLogger('profiles')

// Reserved POST /profiles template keywords already warned about this process.
// coerceProfileEntries also runs per PUT (index resolution), so without this
// guard one hand-edited reserved id would re-emit its line on every save.
const warnedReservedIds = new Set<string>()

/** The five legacy top-level credential/model fields migrated into profiles[0]. */
export interface LegacyProfileFields {
  authToken?: string
  baseUrl?: string
  modelList?: string[]
  modelContextWindows?: Record<string, number>
  recapModel?: string
}

/** Keep exact model-id overrides whose values are positive safe integers.
 *  Invalid entries are dropped independently so one bad value cannot hide the
 *  usable overrides. Keys are deliberately not trimmed or normalized: lookup
 *  uses the complete request model id verbatim. */
function coercePositiveTokenMap(raw: unknown, label: string): Record<string, number> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const entries: Array<[string, number]> = []
  for (const [model, value] of Object.entries(raw)) {
    if (!model || !isPositiveTokenCount(value)) {
      log.warn(`dropping invalid model ${label} for ${model || '(empty model id)'}`)
      continue
    }
    entries.push([model, value])
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

export function coerceModelContextWindows(raw: unknown): Record<string, number> | undefined {
  return coercePositiveTokenMap(raw, 'context window')
}

/** Keep exact model-id output caps whose values are positive safe integers.
 *  Same independent-entry policy as the context-window map. */
export function coerceModelMaxOutputTokens(raw: unknown): Record<string, number> | undefined {
  return coercePositiveTokenMap(raw, 'output cap')
}

/** The profile-level output cap: a positive safe integer, or absent/0 = follow
 *  the global default. An unusable value is dropped with a warning. */
export function coerceProfileMaxOutputTokens(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === 0) return undefined
  const cap = positiveTokenCount(raw)
  if (cap !== undefined) return cap
  log.warn('dropping invalid profile maxOutputTokens (expected a positive whole token count, or 0 to inherit)')
  return undefined
}

/** One refused declaration, addressable down to its field. The vocabulary
 *  lives in `shared/model-capability` so the settings editor can predict a
 *  refusal from the draft it already holds, without a round trip. */
export type {
  CapabilityField,
  CapabilityIssue,
  CapabilityIssueReason,
} from '../shared/model-capability.js'

/** The result of reading one raw `modelCapabilities` value. */
export interface ModelCapabilityDescription {
  /** Every well-formed declaration, frozen; undefined when none survived. */
  value: Record<string, ModelCapabilityDeclaration> | undefined
  /** Refused declarations, in declaration order. */
  issues: CapabilityIssue[]
}

/** Read one raw `modelCapabilities` value, reporting what it refused instead
 *  of only logging it. One bad entry never hides the usable ones — entries are
 *  independent — and a typo'd key (`thinkingg`) is NOT silently read as "no
 *  thinking": it refuses that entry with `unknown-field`.
 *
 *  The rules live in {@link declarationIssues} (shared): this function only
 *  applies the policy — keep what is well-formed, collect what is not — so the
 *  editor and the server can never disagree about what "well-formed" means.
 *
 *  Callers choose the policy: the load path warns and drops (a hand-edited
 *  config.json must still boot), the write path answers 400 with these issues
 *  (a settings save must not silently discard what the user typed).
 *
 *  Keys stay verbatim: lookup is the complete request model id.
 */
export function describeModelCapabilities(raw: unknown): ModelCapabilityDescription {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { value: undefined, issues: [] }
  }
  const entries: Array<[string, ModelCapabilityDeclaration]> = []
  const issues: CapabilityIssue[] = []
  for (const [model, declaration] of Object.entries(raw)) {
    const refused = declarationIssues(model, declaration)
    if (refused.length > 0) {
      issues.push(...refused)
      continue
    }
    entries.push([model, normalizeModelCapabilityDeclaration(declaration as Record<string, unknown>)])
  }
  return {
    value: entries.length > 0 ? Object.freeze(Object.fromEntries(entries)) : undefined,
    issues,
  }
}

/** Semantic equality of two canonical declarations, including level order. */
function sameCanonicalDeclaration(a: ModelCapabilityDeclaration, b: ModelCapabilityDeclaration): boolean {
  if (a.thinking !== b.thinking || a.fastMode !== b.fastMode || a.defaultEffort !== b.defaultEffort) return false
  const ra = a.reasoningEfforts
  const rb = b.reasoningEfforts
  if (ra === false || rb === false) return ra === rb
  if (ra === undefined || rb === undefined) return ra === rb
  const ae = Object.entries(ra)
  const be = Object.entries(rb)
  return ae.length === be.length && ae.every(([id, wire], i) => be[i]![0] === id && be[i]![1] === wire)
}

/** The one sentence an issue becomes, shared by the load warning and any
 *  caller that has to show it as text. */
export function capabilityIssueMessage(issue: CapabilityIssue): string {
  const head = issue.model
    ? `dropping model capability declaration for ${issue.model}: `
    : 'dropping a model capability declaration with an empty model id'
  switch (issue.reason) {
    case 'empty-model-id':
      return head
    case 'not-an-object':
      return `${head}not an object`
    case 'unknown-field':
      return `${head}unknown field(s) ${issue.detail ?? ''}`
    case 'thinking-not-boolean':
      return `${head}thinking must be a boolean`
    case 'fastMode-not-boolean':
      return `${head}fastMode must be a boolean`
    case 'effort-not-array':
      return `${head}effort must be an array`
    case 'invalid-effort':
      return `${head}invalid effort level ${issue.detail ?? ''}`
    case 'effort-conflict':
      return `${head}effort and reasoningEfforts cannot both be declared`
    case 'reasoning-efforts-not-object':
      return `${head}reasoningEfforts must be an object or false`
    case 'reasoning-efforts-empty':
      return `${head}reasoningEfforts must declare at least one level or be false`
    case 'invalid-reasoning-level':
      return `${head}invalid reasoning level id ${issue.detail ?? ''}`
    case 'invalid-reasoning-wire':
      return `${head}reasoningEfforts.${issue.detail ?? ''} needs a non-empty API value or blank to send none`
    case 'default-effort-invalid':
      return `${head}defaultEffort must be a valid reasoning level id`
    case 'default-effort-not-offered':
      return `${head}defaultEffort ${issue.detail ?? ''} is not offered by this model`
  }
}

/** Keep exact model-id declarations whose fields are well-formed. One bad
 *  entry is dropped independently (with a warning) so it cannot hide usable
 *  declarations. Load never throws — see {@link describeModelCapabilities}.
 */
export function coerceModelCapabilities(
  raw: unknown,
): Record<string, ModelCapabilityDeclaration> | undefined {
  const description = describeModelCapabilities(raw)
  for (const issue of description.issues) log.warn(capabilityIssueMessage(issue))
  return description.value
}

/** The declarations a new profile keeps when it is copied from a template:
 *  only the ids it will actually serve. A declaration for a model outside the
 *  new list is unreachable by construction, so carrying it over would only
 *  recreate the orphan state a copy is supposed to start without. */
export function declarationsForModelList(
  capabilities: Readonly<Record<string, ModelCapabilityDeclaration>> | undefined,
  modelList: readonly string[],
): Record<string, ModelCapabilityDeclaration> | undefined {
  if (!capabilities) return undefined
  const kept: Record<string, ModelCapabilityDeclaration> = {}
  for (const model of modelList) {
    const declaration = capabilities[model]
    if (declaration !== undefined) kept[model] = declaration
  }
  return Object.keys(kept).length > 0 ? Object.freeze(kept) : undefined
}

/** The entries a copied profile keeps: only ids the new model list serves. */
function positiveTokenMapForModelList(
  map: Readonly<Record<string, number>> | undefined,
  modelList: readonly string[],
): Record<string, number> | undefined {
  if (!map) return undefined
  const kept: Record<string, number> = {}
  for (const model of modelList) {
    const value = map[model]
    if (value !== undefined) kept[model] = value
  }
  return Object.keys(kept).length > 0 ? Object.freeze(kept) : undefined
}

/** The context-window overrides a copied profile keeps: same rule as
 *  declarations — only ids the new model list serves. */
export function contextWindowsForModelList(
  windows: Readonly<Record<string, number>> | undefined,
  modelList: readonly string[],
): Record<string, number> | undefined {
  return positiveTokenMapForModelList(windows, modelList)
}

/** The output-cap overrides a copied profile keeps: same rule as context
 *  windows — only ids the new model list serves. */
export function modelMaxOutputTokensForModelList(
  caps: Readonly<Record<string, number>> | undefined,
  modelList: readonly string[],
): Record<string, number> | undefined {
  return positiveTokenMapForModelList(caps, modelList)
}

/** Did this save actually change the context-window map? Empty and absent are
 *  the same "no overrides" state; the settings card submits the whole map on
 *  every save. */
export function sameContextWindowMaps(
  a: Readonly<Record<string, number>> | undefined,
  b: Readonly<Record<string, number>> | undefined,
): boolean {
  const aEntries = a ? Object.entries(a) : []
  const bEntries = b ? Object.entries(b) : []
  if (aEntries.length !== bEntries.length) return false
  return aEntries.every(([model, value]) => b?.[model] === value)
}

/** Did this save actually change the per-model output-cap map? Same numeric-map
 *  equality as the context-window map: absent and empty are the same state. */
export const sameModelMaxOutputTokenMaps = sameContextWindowMaps

/** Did this save actually change the declaration map?
 *
 *  The settings card submits the whole map on every save (a name change
 *  included), so "the key was present" is not evidence of an edit. Only a real
 *  difference may be reported as one — otherwise every unrelated save would
 *  announce stale sessions. */
export function sameDeclarationMaps(
  a: Readonly<Record<string, ModelCapabilityDeclaration>> | undefined,
  b: Readonly<Record<string, ModelCapabilityDeclaration>> | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  return aKeys.every((model) => {
    const left = a[model]
    const right = b[model]
    if (!right) return false
    return sameCanonicalDeclaration(
      normalizeModelCapabilityDeclaration(left as Record<string, unknown>),
      normalizeModelCapabilityDeclaration(right as Record<string, unknown>),
    )
  })
}

/** modelList[0], or '' for an empty list. */
export function profileDefaultModel(profile: ProviderProfile): string {
  return profile.modelList[0] ?? ''
}

export function findProfile(
  profiles: readonly ProviderProfile[],
  id: string | undefined,
): ProviderProfile | undefined {
  if (!id) return undefined
  return profiles.find((p) => p.id === id)
}

/** Never throws: empty profiles / dangling id fall back to profiles[0], then
 *  to the caller-supplied synthetic fallback (DEFAULTS-derived). */
export function resolveActiveProfile(
  profiles: readonly ProviderProfile[],
  activeProfileId: string | undefined,
  fallback: ProviderProfile,
): ProviderProfile {
  if (profiles.length === 0) return fallback
  return findProfile(profiles, activeProfileId) ?? profiles[0]
}

/** Mask a token for the wire: '****' + last 4 chars. Undefined for blank. */
export function maskToken(token: string | undefined): string | undefined {
  if (!token) return undefined
  return '****' + token.slice(-4)
}

/** The coercion's id normalization, exposed so writers can match exactly the
 *  entries the reader resolves — a raw string compare misses a padded id. */
export function normalizeProfileId(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : ''
}

/** Sanitize a configured model list: keep only non-blank string ids, falling
 *  back to `fallback` when nothing usable survives.
 *
 *  Deciding on the FILTERED result rather than the raw array's length is the
 *  whole point: a stored all-blank list (['']) has length > 0 but yields
 *  nothing, and `modelList: []` then reads as "unset" everywhere downstream
 *  (`config.defaultModel` becomes '', and the session-planning paths lose the
 *  user's gateway ids). This is the ONE definition of that rule — every reader
 *  and writer of the field goes through it, so they cannot drift apart. */
export function normalizeModelList(raw: unknown, fallback: readonly string[]): string[] {
  const kept = Array.isArray(raw)
    ? raw.filter((m): m is string => typeof m === 'string' && !!m.trim()).map((m) => m.trim())
    : []
  return kept.length > 0 ? kept : [...fallback]
}

/** A coerced profile paired with the index it came from in the RAW (untrusted)
 *  array. Callers that WRITE a profile back need this: the reader resolves the
 *  active profile out of `coerceProfiles`, and only the raw index identifies
 *  the same entry on disk once malformed entries have been dropped and ids
 *  have been trimmed. */
export interface CoercedProfileEntry {
  profile: ProviderProfile
  index: number
}

/** Keep a valid wire protocol; an absent value stays absent (resolves to
 *  anthropic via profileProtocol), an invalid one is dropped with a warning. */
export function coerceProfileProtocol(raw: unknown): ProviderProtocol | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (isProviderProtocol(raw)) return raw
  log.warn(`dropping invalid profile protocol ${JSON.stringify(raw)} (expected "anthropic" or "openai-chat")`)
  return undefined
}

/** Narrow untrusted JSON into ProviderProfile[], keeping each surviving
 *  entry's raw index. Malformed entries are dropped (never blocks config
 *  load); missing scalar fields fall back to the synthetic fallback; a blank
 *  authToken is allowed (matches the unset-token starter state — the server
 *  still refuses to spawn without one).
 *
 *  `coerceProfiles` is this function's projection, so the normalization is
 *  defined exactly once: trimmed ids, last-wins on a duplicate id, malformed
 *  entries dropped. A writer that re-derives any of that by hand will disagree
 *  with the reader about which entry is which. */
export function coerceProfileEntries(raw: unknown, fallback: ProviderProfile): CoercedProfileEntry[] {
  if (!Array.isArray(raw)) return []
  const byId = new Map<string, CoercedProfileEntry>()
  for (let index = 0; index < raw.length; index++) {
    const entry = raw[index]
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      log.warn('dropping malformed profile (not an object)')
      continue
    }
    const e = entry as Record<string, unknown>
    const id = normalizeProfileId(e.id)
    const name = typeof e.name === 'string' ? e.name.trim() : ''
    if (!id || !name) {
      log.warn('dropping profile with a missing/blank id or name')
      continue
    }
    // POST /profiles reserves 'blank' / 'active' as template keywords, so a
    // profile carrying one as its id (only possible via a hand-edited
    // config.json — generated ids are 'default' / 'p_*') can never be
    // selected as a template by that name: the keyword wins. The entry stays
    // usable everywhere else, but the operator needs to know at load time.
    if (isReservedProfileTemplateId(id) && !warnedReservedIds.has(id)) {
      warnedReservedIds.add(id)
      log.warn(`profile id "${id}" collides with a reserved POST /profiles template keyword; that keyword creates a template, not this profile`)
    }
    const protocol = coerceProfileProtocol(e.protocol)
    const baseUrl = typeof e.baseUrl === 'string' && e.baseUrl.trim()
      ? e.baseUrl.trim().replace(/\/+$/, '')
      : protocol === 'openai-chat' ? defaultBaseUrlForProtocol(protocol) : fallback.baseUrl
    // A missing/all-blank modelList falls back to the PROTOCOL's scaffold list:
    // an openai-chat profile must never inherit the Anthropic default ids.
    const modelList = normalizeModelList(
      e.modelList,
      defaultModelsForProtocol(protocol ?? profileProtocol(fallback), fallback.modelList),
    )
    const modelContextWindows = coerceModelContextWindows(e.modelContextWindows)
    const modelCapabilities = coerceModelCapabilities(e.modelCapabilities)
    const maxOutputTokens = coerceProfileMaxOutputTokens(e.maxOutputTokens)
    const modelMaxOutputTokens = coerceModelMaxOutputTokens(e.modelMaxOutputTokens)
    const recapModel = typeof e.recapModel === 'string' && e.recapModel.trim()
      ? e.recapModel.trim() : fallback.recapModel
    const authToken = typeof e.authToken === 'string' ? e.authToken.trim() : ''
    byId.set(id, {
      index,
      profile: {
        id, name, authToken, baseUrl, modelList,
        ...(protocol ? { protocol } : {}),
        ...(modelContextWindows ? { modelContextWindows: Object.freeze(modelContextWindows) } : {}),
        ...(modelCapabilities ? { modelCapabilities } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(modelMaxOutputTokens ? { modelMaxOutputTokens: Object.freeze(modelMaxOutputTokens) } : {}),
        recapModel,
      },
    })
  }
  return [...byId.values()]
}

/** `coerceProfileEntries` without the raw indices — the reader's view. */
export function coerceProfiles(raw: unknown, fallback: ProviderProfile): ProviderProfile[] {
  return coerceProfileEntries(raw, fallback).map((entry) => entry.profile)
}

/** Build a ProviderProfile from the legacy top-level fields (migration
 *  helper). Missing fields fall back to the synthetic fallback. */
export function profileFromLegacyFields(
  f: LegacyProfileFields,
  fallback: ProviderProfile,
): ProviderProfile {
  const modelContextWindows = coerceModelContextWindows(f.modelContextWindows)
  return {
    id: 'default',
    name: 'Default',
    authToken: typeof f.authToken === 'string' ? f.authToken.trim() : '',
    baseUrl: typeof f.baseUrl === 'string' && f.baseUrl.trim()
      ? f.baseUrl.trim().replace(/\/+$/, '') : fallback.baseUrl,
    protocol: 'anthropic',
    modelList: normalizeModelList(f.modelList, fallback.modelList),
    ...(modelContextWindows ? { modelContextWindows: Object.freeze(modelContextWindows) } : {}),
    recapModel: typeof f.recapModel === 'string' && f.recapModel.trim()
      ? f.recapModel.trim() : fallback.recapModel,
  }
}
