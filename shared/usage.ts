/**
 * Wire shapes for one session's usage read (`GET /sessions/:id/usage`).
 *
 * The native provider reports the MAIN conversation's per-model token totals
 * (one assistant frame per API round); every other LLM round-trip the app
 * makes for the session — recap, prompt suggestions, titles, hooks, compact
 * summaries, … — is accounted separately as an "auxiliary call" so the two
 * never double-count the same cache reads. There is no pricing table: cost is
 * not part of this shape, only tokens and request counts.
 */

/** Every auxiliary (non-main-conversation) LLM caller the app can attribute
 *  usage to. The client renders in `USAGE_AUX_CALLER_KEYS` order. */
export type UsageAuxCaller =
  | 'recap'
  | 'promptSuggestion'
  | 'sessionTitle'
  | 'memoryRecall'
  | 'webFetch'
  | 'promptHook'
  | 'agentHook'
  | 'dream'
  | 'compactSummary'
  | 'commitMessage'
  | 'autoClassifier'
  | 'pluginAi'

/** Fixed display order for the auxiliary table. Only callers with a
 *  recorded call render, so this is an order, not a completeness claim. */
export const USAGE_AUX_CALLER_KEYS: readonly UsageAuxCaller[] = [
  'recap',
  'promptSuggestion',
  'sessionTitle',
  'memoryRecall',
  'webFetch',
  'promptHook',
  'agentHook',
  'dream',
  'compactSummary',
  'commitMessage',
  'autoClassifier',
  'pluginAi',
]

/** One observed usage reading from an auxiliary API call. Cache fields are
 *  absent when the route/response omitted them (absence is unknown, never a
 *  measured zero). */
export interface UsageAuxReading {
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
}

/** Aggregated auxiliary usage for one caller within one session. */
export interface UsageAuxEntry extends UsageAuxReading {
  /** Model requests attributed to this caller (agent hooks / dream count
   *  their rounds). */
  calls: number
  /** Distinct models this caller used, in first-seen order. */
  models?: string[]
}

/** Per-model token breakdown for the MAIN conversation. */
export interface UsageModelEntry {
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
}

export interface UsageSessionTotals {
  model_usage?: Record<string, UsageModelEntry>
}

export interface SessionUsageData {
  session?: UsageSessionTotals
  /** Auxiliary callers with at least one recorded request. Absent when the
   *  session has not made any auxiliary call yet. */
  auxiliary?: Partial<Record<UsageAuxCaller, UsageAuxEntry>>
}