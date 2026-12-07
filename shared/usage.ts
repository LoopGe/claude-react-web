/**
 * Loose, browser-safe shapes for the SDK's structured /usage data
 * (`Query.usage_EXPERIMENTAL_...()` — the data behind the CLI `/usage`
 * command). The SDK response type is EXPERIMENTAL and will be renamed /
 * reshaped when stabilized, so every field here is optional and all client
 * rendering must be defensive (`typeof` checks, ignore unknown fields).
 */

/** One claude.ai plan rate-limit window. */
export interface UsageRateLimitWindow {
  /** 0–100, or null when the backend can't compute it yet. */
  utilization?: number | null
  /** ISO timestamp, or null when unknown. */
  resets_at?: string | null
}

/** `rate_limits.extra_usage` — purchased extra-usage credits. */
export interface UsageExtraUsage {
  is_enabled?: boolean
  monthly_limit?: number
  used_credits?: number
  utilization?: number | null
  currency?: string
}

export interface UsageRateLimits {
  five_hour?: UsageRateLimitWindow | null
  seven_day?: UsageRateLimitWindow | null
  seven_day_oauth_apps?: UsageRateLimitWindow | null
  seven_day_opus?: UsageRateLimitWindow | null
  seven_day_sonnet?: UsageRateLimitWindow | null
  extra_usage?: UsageExtraUsage | null
}

/** Per-model token/cost breakdown for the session. */
export interface UsageModelEntry {
  inputTokens?: number
  outputTokens?: number
  /** Thinking tokens (SDK 0.3.257), a subset of outputTokens. Absent for turns
   *  run on CLIs that predate the field. */
  thinkingTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  /** Cache writes with a 5-minute lifetime (SDK 0.3.311) — already counted
   *  inside cacheCreationInputTokens; the two sub-fields can sum to less
   *  than the total because a write with unreported lifetime adds to
   *  neither. Absent on CLIs that predate the field. */
  cacheCreationEphemeral5mInputTokens?: number
  /** Cache writes with a 1-hour lifetime — same counting rules as the
   *  5-minute field. */
  cacheCreationEphemeral1hInputTokens?: number
  webSearchRequests?: number
  costUSD?: number
  contextWindow?: number
  maxOutputTokens?: number
}

export interface UsageSessionTotals {
  total_cost_usd?: number
  total_api_duration_ms?: number
  total_duration_ms?: number
  total_lines_added?: number
  total_lines_removed?: number
  model_usage?: Record<string, UsageModelEntry>
}

export interface SessionUsageData {
  session?: UsageSessionTotals
  subscription_type?: 'pro' | 'max' | 'team' | 'enterprise' | null
  rate_limits_available?: boolean
  rate_limits?: UsageRateLimits | null
  /** False when the provider reports tokens but no cost (e.g. the native
   *  provider has no pricing table). The panel renders `—` instead of a
   *  misleading `$0.0000`. Undefined keeps the legacy CLI behavior. */
  cost_available?: boolean
  behaviors?: Record<string, unknown>
}

/** Ordered window keys actually rendered in the UsagePanel. */
export const USAGE_WINDOW_KEYS = [
  'five_hour',
  'seven_day',
  'seven_day_opus',
  'seven_day_sonnet',
  'seven_day_oauth_apps',
] as const

export type UsageWindowKey = (typeof USAGE_WINDOW_KEYS)[number]

/** Display keys for the plan rate-limit windows (keyed by SDK field name).
 *  `shared/` keeps no dependency on the dictionary tables; the UsagePanel
 *  resolves these through `useT('settingsPanel')`. */
export type UsageWindowLabelKey =
  | 'panel.usage.window.fiveHour'
  | 'panel.usage.window.sevenDay'
  | 'panel.usage.window.oauthApps'
  | 'panel.usage.window.opus'
  | 'panel.usage.window.sonnet'

export const USAGE_WINDOW_LABEL_KEYS: Record<UsageWindowKey, UsageWindowLabelKey> = {
  five_hour: 'panel.usage.window.fiveHour',
  seven_day: 'panel.usage.window.sevenDay',
  seven_day_oauth_apps: 'panel.usage.window.oauthApps',
  seven_day_opus: 'panel.usage.window.opus',
  seven_day_sonnet: 'panel.usage.window.sonnet',
}
