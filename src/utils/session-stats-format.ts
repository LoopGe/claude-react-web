// Pure formatting helpers for the composer session-statistics strip
// (DSH-style display contract). Kept out of the component so the rounding and
// "never round a partial cache hit to 100%" rules are unit-testable.

import type { SessionStats, SessionTokenUsage } from '../../shared/session-stats'
import type { TFunction } from '../i18n/useT'

/** Compact token count: 517 / 12.2K / 517K / 1.2M (integer under 1K, up to one
 *  decimal below 100 of a unit, whole above). */
export function formatCompactTokens(value: number): string {
  const n = Math.max(0, value)
  const scaled = (candidate: number): string =>
    candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10)
  if (n < 1_000) return String(Math.round(n))
  if (n < 1_000_000) {
    const thousands = scaled(n / 1_000)
    if (Number(thousands) < 1_000) return `${thousands}K`
  }
  return `${scaled(n / 1_000_000)}M`
}

/** Exact token count with comma grouping (unrounded). */
export function formatExactCount(value: number): string {
  return Math.max(0, Math.round(value)).toLocaleString('en-US')
}

/** Decode throughput figure: whole tokens from ten up, one decimal below. */
export function formatTps(tps: number): string {
  const clamped = Math.max(0, tps)
  return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10)
}

/**
 * Display-ready cache-hit share of prompt-side input. Never rounds a partial
 * hit up to 100%: precision grows until the rounded value stays below 100.
 * Returns null when there is no prompt input to divide against.
 */
export function cacheHitPercent(cacheReadTokens: number, promptTokens: number): string | null {
  if (!(promptTokens > 0)) return null
  const read = Math.max(0, Math.min(cacheReadTokens, promptTokens))
  if (read === promptTokens) return '100'
  if (read === 0) return '0'
  const ratio = (read / promptTokens) * 100
  for (let decimals = 0; decimals <= 4; decimals++) {
    const rounded = Number(ratio.toFixed(decimals))
    if (rounded < 100) {
      return decimals === 0 ? String(rounded) : ratio.toFixed(decimals).replace(/0+$/, '').replace(/\.$/, '')
    }
  }
  return '99.9999'
}

/** Sum of the three disjoint prompt-side billing buckets. */
export function billedInputTokens(usage: SessionTokenUsage): number {
  return usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
}

/** Whole-session billed token total (prompt buckets + output). */
export function totalBilledTokens(usage: SessionTokenUsage): number {
  return billedInputTokens(usage) + usage.outputTokens
}

/** Decode speed over the decode-timed steps, or null when none timed or no
 *  output tokens were produced (a zero-token step reports no throughput). */
export function sessionTps(stats: SessionStats): number | null {
  return stats.decodeMs > 0 && stats.decodeTokens > 0
    ? stats.decodeTokens / (stats.decodeMs / 1_000)
    : null
}

/** Cache-hit percentage over the whole session, or null without prompt input. */
export function sessionCacheHit(stats: SessionStats): string | null {
  return cacheHitPercent(stats.usage.cacheReadTokens, billedInputTokens(stats.usage))
}

/** Compact, localized duration: "45s" / "2m20s" (via the shared stats keys). */
export function formatStatDuration(ms: number, t: TFunction<'chat'>): string {
  const parts = durationParts(ms)
  if (parts.underMinute) return t('stats.durationSeconds', { seconds: parts.seconds })
  return t('stats.durationMinutes', { minutes: parts.minutes, seconds: parts.seconds })
}

/** Split a millisecond span into the compact duration display parts. */
export function durationParts(ms: number): { minutes: number; seconds: number; underMinute: boolean } {
  const totalSeconds = Math.max(0, ms) / 1_000
  const tenths = Math.round(totalSeconds * 10) / 10
  if (tenths < 60) {
    return { minutes: 0, seconds: tenths, underMinute: true }
  }
  const whole = Math.round(totalSeconds)
  return { minutes: Math.floor(whole / 60), seconds: whole % 60, underMinute: false }
}