// Neutral per-route facts one Anthropic-compatible model object can disclose.
// Shared so the server's discovery/cache/resolver and the client's settings
// hints describe the same shape.

export interface NativeModelFacts {
  contextWindow?: number
  maxOutputTokens?: number
}

/** True for a positive whole token count — the only shape a limit may take. */
export function isPositiveTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** The value when it is a positive whole token count, otherwise undefined. */
export function positiveTokenCount(value: unknown): number | undefined {
  return isPositiveTokenCount(value) ? value : undefined
}