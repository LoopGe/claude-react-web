import type { ProviderProfile } from './profile.js'
import { positiveTokenCount, type NativeModelFacts } from './model-facts.js'

// Shipped per-route output caps.
//
// Exact request model ids only: a gateway-prefixed id (ppio/claude-opus-4-8)
// is a DIFFERENT route and is never derived by stripping — only a profile
// declaration or an endpoint listing describes it. Absence is honest: the
// resolver falls through to listing / profile / global, never to a guessed
// value.
//
// Values verified against the reference table DSH ships
// (pi-ai@1.3.0, dist/providers/data/anthropic.json). Ids the table does not
// carry are deliberately absent until a vendor-verified value lands.

/** The hard fallback when no tier configures a cap: the historical native
 *  request cap. Shared so the server resolver and the settings hints cannot
 *  disagree. */
export const DEFAULT_OUTPUT_CAP = 16_384

export const SHIPPED_MODEL_OUTPUT_TOKENS: Readonly<Record<string, number>> = Object.freeze({
  'claude-fable-5': 128_000,
  'claude-fable-5-1': 128_000,
  'claude-haiku-4-5': 64_000,
  'claude-haiku-4-5-20251001': 64_000,
  'claude-haiku-5-5': 128_000,
  'claude-opus-4-5': 64_000,
  'claude-opus-4-5-20251101': 64_000,
  'claude-opus-4-6': 128_000,
  'claude-opus-4-7': 128_000,
  'claude-opus-4-8': 128_000,
  'claude-opus-5': 128_000,
  'claude-opus-5-5': 128_000,
  'claude-sonnet-4-5': 64_000,
  'claude-sonnet-4-5-20250929': 64_000,
  'claude-sonnet-4-6': 128_000,
  'claude-sonnet-5': 128_000,
  'claude-sonnet-5-5': 128_000,
  // Prefixed routes the app itself ships are separate exact ids.
  'anthropic/claude-opus-4-8': 128_000,
  'anthropic/claude-opus-5': 128_000,
})

export type OutputCapSource = 'override' | 'listing' | 'catalog' | 'profile' | 'global' | 'fallback'

export interface OutputCapResolution {
  cap: number
  /** Diagnostic only — callers must never branch on this. */
  source: OutputCapSource
}

export interface OutputCapInput {
  model: string
  profile: Pick<ProviderProfile, 'maxOutputTokens' | 'modelMaxOutputTokens'>
  /** `config.maxOutputTokens`; 0/absent = unset. */
  globalMaxOutputTokens: number
  /** Endpoint facts for this exact model, when cached. */
  facts?: NativeModelFacts
  /** Resolved context window for the current model, when known. */
  contextWindow?: number
  /** Hard fallback when no tier configures a cap. */
  fallback?: number
}

/**
 * Resolve the per-request output cap. Highest specificity first:
 *   1. the profile's exact-model override (user intent wins over facts);
 *   2. an endpoint LISTING fact (clamped by the route ceiling);
 *   3. a shipped-catalog fact (clamped by the route ceiling);
 *   4. the profile ceiling / default;
 *   5. the global default;
 *   6. the hard fallback (`DEFAULT_OUTPUT_CAP`).
 * The result is always clamped to the resolved context window. Facts and
 * ceilings can only lower a value; nothing here raises a provider maximum.
 *
 * Shared by the server's request path and the settings card's "blank follows
 * …" hints, so the two can never disagree about the tier order.
 */
export function resolveOutputCap(input: OutputCapInput): OutputCapResolution {
  const window = positiveTokenCount(input.contextWindow)
  const clampWindow = (cap: number): number => (window === undefined ? cap : Math.min(cap, window))

  const declared = positiveTokenCount(input.profile.modelMaxOutputTokens?.[input.model])
  if (declared !== undefined) return { cap: clampWindow(declared), source: 'override' }

  const profileCeiling = positiveTokenCount(input.profile.maxOutputTokens)
  const globalCeiling = positiveTokenCount(input.globalMaxOutputTokens)
  const ceiling = profileCeiling ?? globalCeiling

  const listingFact = positiveTokenCount(input.facts?.maxOutputTokens)
  if (listingFact !== undefined) {
    return { cap: clampWindow(ceiling !== undefined ? Math.min(listingFact, ceiling) : listingFact), source: 'listing' }
  }
  const catalogFact = positiveTokenCount(SHIPPED_MODEL_OUTPUT_TOKENS[input.model])
  if (catalogFact !== undefined) {
    return { cap: clampWindow(ceiling !== undefined ? Math.min(catalogFact, ceiling) : catalogFact), source: 'catalog' }
  }
  if (ceiling !== undefined) {
    return { cap: clampWindow(ceiling), source: profileCeiling !== undefined ? 'profile' : 'global' }
  }
  return { cap: clampWindow(positiveTokenCount(input.fallback) ?? DEFAULT_OUTPUT_CAP), source: 'fallback' }
}