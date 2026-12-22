import { describe, expect, it } from 'vitest'
import {
  cronNext,
  cronNextRuns,
  localTimeZone,
  nextSlotAfter,
  parseCron,
  parseDurationMs,
  parseTimeInput,
  planTrigger,
  previewTriggerRuns,
  zonedWallToUtc,
} from './automation-schedule.js'

const utc = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi)

describe('parseDurationMs', () => {
  it('accepts units and decimals', () => {
    expect(parseDurationMs('90 seconds')).toBe(90_000)
    expect(parseDurationMs('5 minutes')).toBe(300_000)
    expect(parseDurationMs('2 hours')).toBe(7_200_000)
    expect(parseDurationMs('1.5 hours')).toBe(5_400_000)
    expect(parseDurationMs(' 30m ')).toBe(1_800_000)
    expect(parseDurationMs('1 day')).toBe(86_400_000)
  })
  it('rejects malformed and non-positive input', () => {
    expect(parseDurationMs('0 minutes')).toBeUndefined()
    expect(parseDurationMs('-5 minutes')).toBeUndefined()
    expect(parseDurationMs('5')).toBeUndefined()
    expect(parseDurationMs('soon')).toBeUndefined()
    expect(parseDurationMs('5 fortnights')).toBeUndefined()
  })
})

describe('parseTimeInput', () => {
  const tz = 'Asia/Shanghai'
  const now = utc(2026, 12, 21, 1)
  it('parses relative times', () => {
    expect(parseTimeInput('in 10 minutes', tz, now)).toBe(now + 600_000)
  })
  it('parses offset instants verbatim', () => {
    expect(parseTimeInput('2026-12-22T09:00:00+08:00', tz, now)).toBe(utc(2026, 12, 22, 1))
    expect(parseTimeInput('2026-12-22T01:00Z', tz, now)).toBe(utc(2026, 12, 22, 1))
  })
  it('parses wall-clock times in the given zone', () => {
    expect(parseTimeInput('2026-12-22T09:00', tz, now)).toBe(utc(2026, 12, 22, 1))
    expect(parseTimeInput('2026-12-22 09:00:00', tz, now)).toBe(utc(2026, 12, 22, 1))
  })
  it('rejects invalid dates and nonexistent DST wall times', () => {
    expect(parseTimeInput('2026-02-30T09:00', tz, now)).toBeUndefined()
    expect(parseTimeInput('not a time', tz, now)).toBeUndefined()
    // America/New_York springs forward 2026-03-08 at 02:00 (02:30 does not exist).
    expect(parseTimeInput('2026-03-08T02:30', 'America/New_York', utc(2026, 3, 1))).toBeUndefined()
  })
})

describe('cron parsing', () => {
  it('parses standard fields, names, lists, ranges and steps', () => {
    const parsed = parseCron('*/15 9-17 * JAN-mar mon-fri')
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.cron.minutes).toEqual([0, 15, 30, 45])
    expect(parsed.cron.hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17])
    expect([...parsed.cron.months].sort((a, b) => a - b)).toEqual([1, 2, 3])
    expect([...parsed.cron.dows].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5])
  })
  it('maps Sunday 7 to 0', () => {
    const parsed = parseCron('0 0 * * 7')
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect([...parsed.cron.dows]).toEqual([0])
  })
  it('rejects wrong field counts, out-of-range values and zero steps', () => {
    expect(parseCron('* * * *').ok).toBe(false)
    expect(parseCron('60 * * * *').ok).toBe(false)
    expect(parseCron('* 24 * * *').ok).toBe(false)
    expect(parseCron('*/0 * * * *').ok).toBe(false)
    expect(parseCron('5-2 * * * *').ok).toBe(false)
    expect(parseCron('* * * FOO *').ok).toBe(false)
  })
  it('rejects expressions that never run', () => {
    expect(parseCron('0 0 31 2 *').ok).toBe(true)
    const parsed = parseCron('0 0 31 2 *')
    if (parsed.ok) expect(cronNext(parsed.cron, 'UTC', utc(2026, 1, 1))).toBeUndefined()
  })
})

describe('cronNext', () => {
  it('finds the next slot strictly after the cursor', () => {
    const parsed = parseCron('0 9 * * *')
    if (!parsed.ok) throw new Error(parsed.error)
    expect(cronNext(parsed.cron, 'UTC', utc(2026, 12, 21, 9, 0))).toBe(utc(2026, 12, 22, 9, 0))
    expect(cronNext(parsed.cron, 'UTC', utc(2026, 12, 21, 8, 59))).toBe(utc(2026, 12, 21, 9, 0))
  })
  it('evaluates in the given timezone', () => {
    const parsed = parseCron('0 9 * * *')
    if (!parsed.ok) throw new Error(parsed.error)
    // 09:00 Asia/Shanghai == 01:00 UTC.
    expect(cronNext(parsed.cron, 'Asia/Shanghai', utc(2026, 12, 21, 0, 30))).toBe(utc(2026, 12, 21, 1, 0))
  })
  it('ORs restricted day-of-month and day-of-week', () => {
    const parsed = parseCron('0 0 13 * 5')
    if (!parsed.ok) throw new Error(parsed.error)
    // Nov 6 2026 is a Friday, before the 13th.
    expect(cronNext(parsed.cron, 'UTC', utc(2026, 11, 1))).toBe(utc(2026, 11, 6))
    // After Friday the 13th, the next Friday is the 20th.
    expect(cronNext(parsed.cron, 'UTC', utc(2026, 11, 14))).toBe(utc(2026, 11, 20))
  })
  it('handles DST spring-forward by skipping the nonexistent wall time', () => {
    const parsed = parseCron('30 2 * * *')
    if (!parsed.ok) throw new Error(parsed.error)
    const next = cronNext(parsed.cron, 'America/New_York', utc(2026, 3, 8, 5)) // 00:00 EST
    expect(next).toBe(utc(2026, 3, 9, 6, 30)) // 02:30 EDT on the 9th (06:30 UTC)
  })
  it('runs a repeated fall-back wall time only once', () => {
    const parsed = parseCron('30 1 * * *')
    if (!parsed.ok) throw new Error(parsed.error)
    const first = cronNext(parsed.cron, 'America/New_York', utc(2026, 10, 31, 12)) // Oct 31 08:00 EDT
    expect(first).toBe(utc(2026, 11, 1, 5, 30)) // 01:30 EDT (first occurrence)
    if (first === undefined) throw new Error('expected a first occurrence')
    expect(cronNext(parsed.cron, 'America/New_York', first)).toBe(utc(2026, 11, 2, 6, 30)) // next day 01:30 EST
  })
  it('returns a sorted preview list', () => {
    const parsed = parseCron('*/10 * * * *')
    if (!parsed.ok) throw new Error(parsed.error)
    expect(cronNextRuns(parsed.cron, 'UTC', utc(2026, 12, 21, 0, 0), 3)).toEqual([
      utc(2026, 12, 21, 0, 10),
      utc(2026, 12, 21, 0, 20),
      utc(2026, 12, 21, 0, 30),
    ])
  })
})

describe('planTrigger / nextSlotAfter', () => {
  const now = utc(2026, 12, 21, 1)
  it('fixes relative at inputs to ISO instants and rejects the past', () => {
    const ok = planTrigger({ type: 'at', at: 'in 10 minutes' }, 'UTC', now)
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.plan.firstDue).toBe(now + 600_000)
      expect(ok.plan.trigger).toEqual({ type: 'at', at: new Date(now + 600_000).toISOString() })
    }
    const past = planTrigger({ type: 'at', at: '2020-01-01T00:00' }, 'UTC', now)
    expect(past.ok).toBe(false)
    const bad = planTrigger({ type: 'at', at: 'tomorrow' }, 'UTC', now)
    expect(bad.ok).toBe(false)
  })
  it('enforces the minimum every interval of one minute', () => {
    expect(planTrigger({ type: 'every', every: '30 seconds' }, 'UTC', now).ok).toBe(false)
    const ok = planTrigger({ type: 'every', every: '5 minutes' }, 'UTC', now)
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.plan.firstDue).toBe(now + 300_000)
  })
  it('skips missed every slots while preserving the phase', () => {
    const trigger = { type: 'every', every: '10 minutes' } as const
    const due = utc(2026, 12, 21, 0, 0)
    // Woke 35 minutes late: skip 10/20/30, next slot is 40.
    expect(nextSlotAfter(trigger, 'UTC', due, due + 35 * 60_000)).toBe(due + 40 * 60_000)
    expect(nextSlotAfter(trigger, 'UTC', due, due)).toBe(due + 10 * 60_000)
    expect(nextSlotAfter(trigger, 'UTC', due, due + 10 * 60_000)).toBe(due + 20 * 60_000)
  })
  it('previews three runs', () => {
    const runs = previewTriggerRuns({ type: 'every', every: '5 minutes' }, 'UTC', now, 3)
    expect(runs).toEqual([now + 300_000, now + 600_000, now + 900_000])
    expect(previewTriggerRuns({ type: 'at', at: 'in 10 minutes' }, 'UTC', now, 3)).toEqual([now + 600_000])
  })
  it('zonedWallToUtc round-trips a normal wall time', () => {
    expect(zonedWallToUtc({ y: 2026, mo: 12, d: 22, h: 9, mi: 0, s: 0 }, 'Asia/Shanghai')).toBe(utc(2026, 12, 22, 1))
    expect(localTimeZone().length).toBeGreaterThan(0)
  })
})
