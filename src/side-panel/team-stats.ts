// Pure helpers for Team page observability: per-member usage readouts and the
// team-wide totals derived from the existing per-session stats route.
//
// Metric definitions (shared with the composer SessionStatsPills):
//   - tokens: billed prompt buckets (uncached input + cache read + cache write)
//     plus output, via `totalBilledTokens`;
//   - active time: summed model wall time (`llmMs`) + tool execution wall time
//     (`toolMs`);
//   - turns: main-thread turns carrying at least one settled step (`turns`).

import type { SessionInfo } from '../types'
import type { SessionStats } from '../../shared/session-stats'
import type { LocaleId } from '../../shared/i18n/locales'
import type { TFunction } from '../i18n/useT'
import { formatRelativeFromMsLocalized } from '../utils/format'
import {
  formatCompactTokens,
  formatExactCount,
  formatStatDuration,
  totalBilledTokens,
} from '../utils/session-stats-format'

/** Per-session stats keyed by session id. A missing key means the fetch has
 *  not settled yet; `null` is a settled "unavailable" (no readable log). */
export type TeamStatsMap = Record<string, SessionStats | null | undefined>

/** Billed token total for one session (prompt buckets + output). */
export function sessionTokens(stats: SessionStats): number {
  return totalBilledTokens(stats.usage)
}

export interface TeamTotals {
  /** Every roster row (lead + members). */
  members: number
  /** Rows whose stats request has settled (a snapshot or a settled null). */
  settled: number
  /** Rows that reported a stats snapshot; the rest have no readable log yet. */
  measured: number
  turns: number
  tokens: number
  activeMs: number
  llmMs: number
  toolMs: number
}

/** Sum the stats of the members that have one; unavailable rows are skipped. */
export function aggregateTeamStats(roster: readonly SessionInfo[], statsById: TeamStatsMap): TeamTotals {
  let settled = 0
  let measured = 0
  let turns = 0
  let tokens = 0
  let llmMs = 0
  let toolMs = 0
  for (const member of roster) {
    const stats = statsById[member.id]
    if (stats === undefined) continue
    settled += 1
    if (stats === null) continue
    measured += 1
    turns += stats.turns
    tokens += sessionTokens(stats)
    llmMs += stats.llmMs
    toolMs += stats.toolMs
  }
  return { members: roster.length, settled, measured, turns, tokens, activeMs: llmMs + toolMs, llmMs, toolMs }
}

/** Relative last activity, or elapsed working time while a turn is in flight. */
export function formatMemberActivity(
  session: SessionInfo,
  t: TFunction<'chat'>,
  locale: LocaleId,
  now: number = Date.now(),
): string | null {
  if (typeof session.workingSince === 'number' && Number.isFinite(session.workingSince) && session.workingSince > 0) {
    return t('team.workingFor', { duration: formatStatDuration(Math.max(0, now - session.workingSince), t) })
  }
  if (Number.isFinite(session.lastActivityAt) && session.lastActivityAt > 0) {
    const time = formatRelativeFromMsLocalized(session.lastActivityAt, locale, now)
    if (time !== '') return t('team.lastActive', { time })
  }
  return null
}

/** Member-row activity line on the Team page: elapsed time while a turn is
 *  in flight ("working for 2m"), otherwise the relative last activity. The
 *  row's status chip already names the state, so this line never repeats it. */
export function formatMemberActivityLine(
  session: SessionInfo,
  t: TFunction<'chat'>,
  locale: LocaleId,
  now: number = Date.now(),
): string | null {
  if (typeof session.workingSince === 'number' && Number.isFinite(session.workingSince) && session.workingSince > 0) {
    return t('team.memberActiveFor', { duration: formatStatDuration(Math.max(0, now - session.workingSince), t) })
  }
  if (Number.isFinite(session.lastActivityAt) && session.lastActivityAt > 0) {
    const time = formatRelativeFromMsLocalized(session.lastActivityAt, locale, now)
    if (time !== '') return t('team.lastActive', { time })
  }
  return null
}

export interface StatsReadout {
  /** Compact single-line readout joined by middot separators. */
  text: string
  /** Exact token/time breakdown for the hover title; absent without stats. */
  title?: string
}

export function formatMemberStats(
  session: SessionInfo,
  stats: SessionStats | null | undefined,
  t: TFunction<'chat'>,
  locale: LocaleId,
  now: number = Date.now(),
  includeActivity: boolean = true,
): StatsReadout {
  const parts: string[] = []
  let title: string | undefined
  if (stats) {
    const tokens = sessionTokens(stats)
    const llmMs = stats.llmMs
    const toolMs = stats.toolMs
    parts.push(t.plural('team.turnCount', stats.turns, { count: stats.turns }))
    parts.push(t('team.tokenCount', { count: formatCompactTokens(tokens) }))
    parts.push(t('team.activeTime', { duration: formatStatDuration(llmMs + toolMs, t) }))
    title = t('team.statsTitle', {
      tokens: formatExactCount(tokens),
      llm: formatStatDuration(llmMs, t),
      tool: formatStatDuration(toolMs, t),
    })
  } else if (stats === null) {
    parts.push(t('team.statsUnavailable'))
  }
  // `undefined` = the stats request has not settled yet: show only the
  // activity readout instead of flashing the unavailable placeholder. The
  // Team page prints activity on its own row line, so it opts out here.
  if (includeActivity) {
    const activity = formatMemberActivity(session, t, locale, now)
    if (activity !== null) parts.push(activity)
  }
  return { text: parts.join(' · '), title }
}

export function formatTeamTotals(totals: TeamTotals, t: TFunction<'chat'>): StatsReadout {
  const parts: string[] = [t.plural('team.memberCount', totals.members, { count: totals.members })]
  let title: string | undefined
  if (totals.measured > 0) {
    parts.push(t.plural('team.turnCount', totals.turns, { count: totals.turns }))
    parts.push(t('team.tokenCount', { count: formatCompactTokens(totals.tokens) }))
    parts.push(t('team.activeTime', { duration: formatStatDuration(totals.activeMs, t) }))
    title = t('team.statsTitle', {
      tokens: formatExactCount(totals.tokens),
      llm: formatStatDuration(totals.llmMs, t),
      tool: formatStatDuration(totals.toolMs, t),
    })
  } else if (totals.settled === totals.members) {
    parts.push(t('team.statsUnavailable'))
  }
  return { text: parts.join(' · '), title }
}
