// Provider-profile resolution + validation. Pure functions, no import of the
// live `config` singleton (config.ts imports these, never the reverse — the
// only imports here from config.ts are TYPE-only, erased at runtime).

import type { ProviderProfile } from './config.js'
import type { EffortLevel } from '../shared/model-capability.js'
import {
  EFFORT_LEVEL_VALUES,
  type ModelCapabilityDeclaration,
} from '../shared/model-capability.js'
import { isReservedProfileTemplateId } from '../shared/profile-templates.js'
import { createLogger } from './log.js'

const log = createLogger('profiles')

// Reserved POST /profiles template keywords already warned about this process.
// coerceProfileEntries also runs per PUT (index resolution), so without this
// guard one hand-edited reserved id would re-emit its line on every save.
const warnedReservedIds = new Set<string>()

/** The six legacy top-level credential/model fields migrated into profiles[0]. */
export interface LegacyProfileFields {
  authToken?: string
  baseUrl?: string
  modelList?: string[]
  modelContextWindows?: Record<string, number>
  recapModel?: string
  commitMessageModel?: string
}

/** Keep exact model-id overrides whose capacities are positive safe integers.
 *  Invalid entries are dropped independently so one bad value cannot hide the
 *  usable overrides. Keys are deliberately not trimmed or normalized: lookup
 *  uses the complete request model id verbatim. */
export function coerceModelContextWindows(raw: unknown): Record<string, number> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const entries: Array<[string, number]> = []
  for (const [model, contextWindow] of Object.entries(raw)) {
    if (!model || typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
      log.warn(`dropping invalid model context window for ${model || '(empty model id)'}`)
      continue
    }
    entries.push([model, contextWindow])
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

/** Why one declaration was refused. Kept small and machine-readable: the
 *  settings surface maps it onto the exact control the user edited, and the
 *  load path turns it back into the log line it has always written. */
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
  /** The field the entry broke; absent for a whole-entry problem. */
  field?: 'thinking' | 'effort' | 'fastMode'
  reason: CapabilityIssueReason
  /** Offending value a human needs to see (`thinkingg`, `"high-ish"`). */
  detail?: string
}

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
    if (!model) {
      issues.push({ model, reason: 'empty-model-id' })
      continue
    }
    if (typeof declaration !== 'object' || declaration === null || Array.isArray(declaration)) {
      issues.push({ model, reason: 'not-an-object' })
      continue
    }
    const fields = declaration as Record<string, unknown>
    const unknownKeys = Object.keys(fields).filter((k) => k !== 'thinking' && k !== 'effort' && k !== 'fastMode')
    if (unknownKeys.length > 0) {
      issues.push({ model, reason: 'unknown-field', detail: unknownKeys.join(', ') })
      continue
    }
    if (fields.thinking !== undefined && typeof fields.thinking !== 'boolean') {
      issues.push({ model, field: 'thinking', reason: 'thinking-not-boolean' })
      continue
    }
    if (fields.fastMode !== undefined && typeof fields.fastMode !== 'boolean') {
      issues.push({ model, field: 'fastMode', reason: 'fastMode-not-boolean' })
      continue
    }
    let effort: EffortLevel[] | undefined
    if (fields.effort !== undefined) {
      if (!Array.isArray(fields.effort)) {
        issues.push({ model, field: 'effort', reason: 'effort-not-array' })
        continue
      }
      const levels: EffortLevel[] = []
      let malformed: string | undefined
      for (const level of fields.effort) {
        if (typeof level !== 'string' || !(EFFORT_LEVEL_VALUES as readonly string[]).includes(level)) {
          malformed = String(level)
          break
        }
        // Duplicate levels collapse: the wire sends one value per level, and a
        // repeated entry would only make the stored array drift from the union.
        if (!levels.includes(level as EffortLevel)) levels.push(level as EffortLevel)
      }
      if (malformed !== undefined) {
        issues.push({ model, field: 'effort', reason: 'invalid-effort', detail: malformed })
        continue
      }
      effort = levels
    }
    entries.push([model, Object.freeze({
      ...(fields.thinking !== undefined ? { thinking: fields.thinking as boolean } : {}),
      ...(effort !== undefined ? { effort: Object.freeze(effort) } : {}),
      ...(fields.fastMode !== undefined ? { fastMode: fields.fastMode as boolean } : {}),
    })])
  }
  return {
    value: entries.length > 0 ? Object.freeze(Object.fromEntries(entries)) : undefined,
    issues,
  }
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
    if (left.thinking !== right.thinking || left.fastMode !== right.fastMode) return false
    const le = left.effort ?? []
    const re = right.effort ?? []
    return le.length === re.length && le.every((level, i) => level === re[i])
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
    const baseUrl = typeof e.baseUrl === 'string' && e.baseUrl.trim()
      ? e.baseUrl.trim().replace(/\/+$/, '')
      : fallback.baseUrl
    const modelList = normalizeModelList(e.modelList, fallback.modelList)
    const modelContextWindows = coerceModelContextWindows(e.modelContextWindows)
    const modelCapabilities = coerceModelCapabilities(e.modelCapabilities)
    const recapModel = typeof e.recapModel === 'string' && e.recapModel.trim()
      ? e.recapModel.trim() : fallback.recapModel
    const commitMessageModel = typeof e.commitMessageModel === 'string' && e.commitMessageModel.trim()
      ? e.commitMessageModel.trim() : fallback.commitMessageModel
    const authToken = typeof e.authToken === 'string' ? e.authToken.trim() : ''
    byId.set(id, {
      index,
      profile: {
        id, name, authToken, baseUrl, modelList,
        ...(modelContextWindows ? { modelContextWindows: Object.freeze(modelContextWindows) } : {}),
        ...(modelCapabilities ? { modelCapabilities } : {}),
        recapModel, commitMessageModel,
      },
    })
  }
  return [...byId.values()]
}

/** `coerceProfileEntries` without the raw indices — the reader's view. */
export function coerceProfiles(raw: unknown, fallback: ProviderProfile): ProviderProfile[] {
  return coerceProfileEntries(raw, fallback).map((entry) => entry.profile)
}

/** Build a ProviderProfile from the six legacy top-level fields (migration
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
    modelList: normalizeModelList(f.modelList, fallback.modelList),
    ...(modelContextWindows ? { modelContextWindows: Object.freeze(modelContextWindows) } : {}),
    recapModel: typeof f.recapModel === 'string' && f.recapModel.trim()
      ? f.recapModel.trim() : fallback.recapModel,
    commitMessageModel: typeof f.commitMessageModel === 'string' && f.commitMessageModel.trim()
      ? f.commitMessageModel.trim() : fallback.commitMessageModel,
  }
}
