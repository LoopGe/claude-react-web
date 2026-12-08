import type { LocaleId } from '../../shared/i18n/locales'

/** Format a token count for display: 1234 → "1.2k", 15000 → "15k". */
export function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`
  return String(n)
}

/** Format elapsed milliseconds as a compact duration string: "45s", "02:30", "1:02:30". */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const pad = (n: number) => n.toString().padStart(2, '0')
  if (h === 0) return `${pad(m)}:${pad(sec)}`
  return `${h}:${pad(m)}:${pad(sec)}`
}

/** Clock time to the second, e.g. "14:23:05". Locale-aware (24h vs 12h
 *  follows the user's locale) but always includes seconds. Used for the
 *  rate-limit divider's reset times. */
export function formatClockTime(ms: number | undefined | null): string {
  if (ms == null) return ''
  try {
    return new Date(ms).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    return ''
  }
}

/** Full date + time to the second for the hover tooltip, e.g.
 *  "Jun 1, 2026, 14:23:05". Locale-aware. */
export function formatFullTimestamp(ms: number | undefined | null): string {
  if (ms == null) return ''
  try {
    return new Date(ms).toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    return ''
  }
}

// formatJson moved to shared/format.ts so the server search index and the
// client renderer share one JSON fallback. Re-exported here so every existing
// import site keeps compiling.
export { formatJson } from '../../shared/format'

/** Format a byte count as a human-readable string: "512 B", "1.5 MB", "2.0 GB". */
export function formatBytes(n: number): string {
  if (n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v.toFixed(i > 0 ? 1 : 0)} ${units[i]}`
}

/** Format an epoch-ms timestamp as a compact relative-time string — same
 *  ladder (and contract) as {@link formatRelativeTime}, for callers that
 *  hold a numeric timestamp instead of an ISO string. Single home for the
 *  formatters that were previously hand-rolled in GitPanel,
 *  GlobalSettingsModal and ResumeSessionDialog. */
export function formatRelativeFromMs(ms: number | undefined | null, now: number = Date.now()): string {
  if (ms == null || !Number.isFinite(ms)) return ''
  const deltaMs = now - ms
  if (deltaMs < 0) return 'just now'
  const sec = Math.floor(deltaMs / 1000)
  // Threshold has to land on a minute boundary, otherwise the
  // [threshold, 60s) range produces "0m ago" — `Math.floor(sec / 60)`
  // is 0 in that interval. "just now" therefore covers the full first
  // minute; minutes-ago kicks in at exactly 60s.
  if (sec < 60) return 'just now'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ago`
  const day = Math.floor(hr / 24)
  if (day === 1) return 'yesterday'
  if (day < 7) return `${day}d ago`
  const week = Math.floor(day / 7)
  if (week < 5) return `${week}w ago`
  // Older than ~5 weeks — fall back to an absolute date. Local date
  // string is OK here; relative-time becomes vague past a month.
  try {
    return new Date(ms).toLocaleDateString()
  } catch {
    return ''
  }
}

/** Locale-aware relative time for user-facing surfaces (the turn minimap's
 *  card). Same ladder as {@link formatRelativeFromMs}, but Intl supplies the
 *  wording, so zh reads "30分钟前" instead of "30m ago". The absolute-date
 *  fallback past ~5 weeks stays locale-aware too. Falls back to the English
 *  helper if the runtime lacks RelativeTimeFormat. */
export function formatRelativeFromMsLocalized(
  ms: number | undefined | null,
  locale: LocaleId,
  now: number = Date.now(),
): string {
  if (ms == null || !Number.isFinite(ms)) return ''
  const deltaMs = Math.max(0, now - ms)
  const sec = Math.floor(deltaMs / 1000)
  try {
    const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' })
    if (sec < 60) return rtf.format(0, 'second')
    const min = Math.floor(sec / 60)
    if (min < 60) return rtf.format(-min, 'minute')
    const hr = Math.floor(min / 60)
    if (hr < 24) return rtf.format(-hr, 'hour')
    const day = Math.floor(hr / 24)
    if (day < 7) return rtf.format(-day, 'day')
    const week = Math.floor(day / 7)
    if (week < 5) return rtf.format(-week, 'week')
    return new Date(ms).toLocaleDateString(locale)
  } catch {
    return formatRelativeFromMs(ms, now)
  }
}

/** Compact absolute timestamp for recent-item lists (command palette
 *  conversations): time-only for today, month/day + time earlier this year,
 *  full date + time beyond. Locale-aware, so a zh-CN UI reads "12月1日 23:46"
 *  and an en-US one "Dec 1, 11:46 PM". Relative wording ("5m ago") is
 *  deliberately not used — a scan-list of long-lived conversations reads
 *  better with stable clock times. */
export function formatCompactTimestamp(ms: number | undefined | null, now: number = Date.now()): string {
  if (ms == null || !Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const today = new Date(now)
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate()
  try {
    if (sameDay) {
      return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    }
    if (d.getFullYear() === today.getFullYear()) {
      return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    }
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

/** Format an ISO timestamp as a compact relative-time string:
 *  "just now", "5m ago", "3h ago", "yesterday", "5d ago", "3w ago",
 *  or a localized date for anything older than a month. Falsy /
 *  un-parseable inputs return an empty string so callers can render
 *  conditionally without an extra null check. Future timestamps are
 *  treated as "just now" rather than emitting a misleading negative
 *  duration. */
export function formatRelativeTime(iso: string | undefined | null, now: number = Date.now()): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  return formatRelativeFromMs(t, now)
}
