import { describe, expect, it } from 'vitest'
import {
  billedInputTokens,
  cacheHitPercent,
  durationParts,
  formatCompactTokens,
  formatExactCount,
  formatTps,
  sessionCacheHit,
  sessionTps,
  totalBilledTokens,
} from './session-stats-format'
import type { SessionStats } from '../../shared/session-stats'

function stats(overrides: Partial<SessionStats> = {}): SessionStats {
  return {
    turns: 0,
    steps: 0,
    llmMs: 0,
    toolMs: 0,
    ttftMs: 0,
    ttftSteps: 0,
    decodeMs: 0,
    decodeTokens: 0,
    usage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ...overrides,
  }
}

describe('formatCompactTokens', () => {
  it('formats under 1K as integers and scales K/M with one decimal below 100', () => {
    expect(formatCompactTokens(517)).toBe('517')
    expect(formatCompactTokens(12_240)).toBe('12.2K')
    expect(formatCompactTokens(517_000)).toBe('517K')
    expect(formatCompactTokens(1_230_000)).toBe('1.2M')
    expect(formatCompactTokens(999_400)).toBe('999K')
    expect(formatCompactTokens(999_600)).toBe('1M')
  })
})

describe('formatExactCount', () => {
  it('groups digits without rounding', () => {
    expect(formatExactCount(12345)).toBe('12,345')
    expect(formatExactCount(0)).toBe('0')
  })
})

describe('formatTps', () => {
  it('rounds whole from ten up and keeps one decimal below ten', () => {
    expect(formatTps(190.4)).toBe('190')
    expect(formatTps(9.84)).toBe('9.8')
    expect(formatTps(0)).toBe('0')
  })
})

describe('cacheHitPercent', () => {
  it('returns null without prompt input', () => {
    expect(cacheHitPercent(0, 0)).toBeNull()
  })
  it('reports 100 only for a full hit', () => {
    expect(cacheHitPercent(90, 90)).toBe('100')
    expect(cacheHitPercent(0, 90)).toBe('0')
    expect(cacheHitPercent(19, 100)).toBe('19')
  })
  it('never rounds a partial hit up to 100', () => {
    expect(cacheHitPercent(999, 1000)).toBe('99.9')
    expect(cacheHitPercent(9999, 10_000)).toBe('99.99')
  })
})

describe('usage derivations', () => {
  it('sums the three prompt buckets and the whole total', () => {
    const usage = { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 90, cacheWriteTokens: 3 }
    expect(billedInputTokens(usage)).toBe(103)
    expect(totalBilledTokens(usage)).toBe(108)
  })
  it('derives decode speed and cache hit from stats', () => {
    const s = stats({
      decodeMs: 3_000,
      decodeTokens: 60,
      usage: { uncachedInputTokens: 10, outputTokens: 5, cacheReadTokens: 90, cacheWriteTokens: 0 },
    })
    expect(sessionTps(s)).toBe(20)
    expect(sessionCacheHit(s)).toBe('90')
    expect(sessionTps(stats())).toBeNull()
    expect(sessionTps(stats({ decodeMs: 3_000, decodeTokens: 0 }))).toBeNull()
    expect(sessionCacheHit(stats())).toBeNull()
  })
})

describe('durationParts', () => {
  it('uses tenths under a minute and whole m/s from there on', () => {
    expect(durationParts(2_730)).toEqual({ minutes: 0, seconds: 2.7, underMinute: true })
    expect(durationParts(162_000)).toEqual({ minutes: 2, seconds: 42, underMinute: false })
  })
  it('rolls a value that rounds to 60.0s into the minutes form', () => {
    expect(durationParts(59_940)).toEqual({ minutes: 0, seconds: 59.9, underMinute: true })
    expect(durationParts(59_960)).toEqual({ minutes: 1, seconds: 0, underMinute: false })
  })
})