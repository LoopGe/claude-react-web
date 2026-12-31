import { describe, expect, it } from 'vitest'
import type { SessionInfo } from '../types'
import type { SessionStats } from '../../shared/session-stats'
import { DEFAULT_LOCALE } from '../../shared/i18n/locales'
import { bindT, bindTPlural } from '../../shared/i18n/runtime'
import type { TFunction } from '../i18n/useT'
import {
  aggregateTeamStats,
  formatMemberActivityLine,
  formatMemberStats,
  formatTeamTotals,
} from './team-stats'

const t = Object.assign(bindT(DEFAULT_LOCALE, 'chat'), {
  plural: bindTPlural(DEFAULT_LOCALE, 'chat'),
}) as TFunction<'chat'>

const NOW = 1_000_000_000

function session(overrides: Partial<SessionInfo> & { id: string }): SessionInfo {
  return {
    createdAt: 1,
    lastActivityAt: NOW - 2 * 60_000,
    subscribers: 0,
    messageCount: 0,
    running: true,
    terminated: false,
    working: false,
    phase: 'idle',
    ...overrides,
  } as SessionInfo
}

function stats(overrides: Partial<Omit<SessionStats, 'usage'>> = {}): SessionStats {
  return {
    turns: 0,
    steps: 0,
    llmMs: 0,
    toolMs: 0,
    ttftMs: 0,
    ttftSteps: 0,
    decodeMs: 0,
    decodeTokens: 0,
    ...overrides,
    usage: {
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
  }
}

describe('team-stats', () => {
  it('shows only the activity readout while a member stats fetch is still pending', () => {
    const row = session({ id: 'm1' })
    // undefined = request not settled yet: no flash of the unavailable placeholder.
    const loading = formatMemberStats(row, undefined, t, DEFAULT_LOCALE, NOW)
    expect(loading.text).toBe('last active 2m ago')
    expect(loading.title).toBeUndefined()
    // null = settled unavailable (no readable log).
    const unavailable = formatMemberStats(row, null, t, DEFAULT_LOCALE, NOW)
    expect(unavailable.text).toBe('No stats · last active 2m ago')
    expect(unavailable.title).toBeUndefined()
  })

  it('can omit the activity suffix from the usage readout and print it on its own line', () => {
    const working = session({ id: 'm1', working: true, workingSince: NOW - 125_000 })
    const usage = formatMemberStats(working, stats({ turns: 3, llmMs: 120_000, toolMs: 20_000 }), t, DEFAULT_LOCALE, NOW, false)
    expect(usage.text).toBe('3 turns · 0 tok · active 2m20s')
    // The Team page's activity line never repeats the state word: working shows
    // elapsed wall time, everything else shows relative last activity.
    expect(formatMemberActivityLine(working, t, DEFAULT_LOCALE, NOW)).toBe('working for 2m5s')
    expect(formatMemberActivityLine(session({ id: 'm2' }), t, DEFAULT_LOCALE, NOW)).toBe('last active 2m ago')
  })

  it('separates loading totals from settled-unavailable totals', () => {
    const roster = [session({ id: 'lead' }), session({ id: 'm1' })]
    // Nothing settled yet: member count only.
    const pending = formatTeamTotals(aggregateTeamStats(roster, {}), t)
    expect(pending.text).toBe('2 members')
    // One settled with stats: totals render from the measured rows only.
    const partial = aggregateTeamStats(roster, {
      lead: stats({ turns: 2, llmMs: 90_000, toolMs: 30_000 }),
    })
    expect(formatTeamTotals(partial, t).text).toBe('2 members · 2 turns · 0 tok · active 2m0s')
    // Both settled without a readable log: unavailable.
    const unavailable = formatTeamTotals(aggregateTeamStats(roster, { lead: null, m1: null }), t)
    expect(unavailable.text).toBe('2 members · No stats')
  })
})
