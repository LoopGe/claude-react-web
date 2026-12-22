// Timer-trigger math shared by the server scheduler and the client's
// "next runs" preview: duration parsing, wall-clock/relative time parsing and
// a dependency-free 5-field cron evaluator over IANA timezones.
//
// Browser-safe: uses only Intl + TextEncoder-free JS (no Node APIs). Day
// iteration is calendar-date based so rare cron expressions (e.g. Feb 29) do
// not scan minute by minute; DST gaps resolve to undefined (slot skipped) and
// repeated wall-clock times map to their first occurrence (slot runs once).

import type { AutomationTrigger } from './automation.js'

export const MIN_EVERY_MS = 60_000

const DURATION_RE = /^(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)$/i

const UNIT_MS: Record<string, number> = {
  ms: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
}

/** Parse a positive duration such as "90 seconds", "5 minutes" or "2 hours".
 *  Returns milliseconds, or undefined when malformed/non-positive. */
export function parseDurationMs(value: string): number | undefined {
  const m = DURATION_RE.exec(value.trim())
  if (!m) return undefined
  const amount = Number(m[1])
  const unit = UNIT_MS[m[2].toLowerCase()]
  if (!Number.isFinite(amount) || amount <= 0 || unit === undefined) return undefined
  const ms = Math.round(amount * unit)
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

// ── Timezones ────────────────────────────────────────────────────────────

interface WallTime {
  y: number
  mo: number
  d: number
  h: number
  mi: number
  s: number
}

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(tz: string): Intl.DateTimeFormat | undefined {
  const cached = formatters.get(tz)
  if (cached) return cached
  try {
    const f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    formatters.set(tz, f)
    return f
  } catch {
    return undefined
  }
}

export function isValidTimeZone(tz: string): boolean {
  return typeof tz === 'string' && tz.length > 0 && formatterFor(tz) !== undefined
}

/** The runtime's local IANA timezone, falling back to UTC. */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function zonedParts(ms: number, tz: string): WallTime {
  const f = formatterFor(tz)
  if (!f) throw new RangeError(`Unknown time zone: ${tz}`)
  const parts = f.formatToParts(new Date(ms))
  const get = (type: Intl.DateTimeFormatPartTypes): number => {
    const p = parts.find((part) => part.type === type)
    return p ? Number(p.value) : 0
  }
  const hour = get('hour')
  return {
    y: get('year'),
    mo: get('month'),
    d: get('day'),
    h: hour === 24 ? 0 : hour,
    mi: get('minute'),
    s: get('second'),
  }
}

function wallAsUtcMs(w: WallTime): number {
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s)
}

/** Convert a wall-clock time in `tz` to an epoch ms instant. Returns undefined
 *  for a nonexistent local time (spring-forward gap). Repeated local times
 *  map to their first occurrence. */
export function zonedWallToUtc(w: WallTime, tz: string): number | undefined {
  const guess = wallAsUtcMs(w)
  const p1 = zonedParts(guess, tz)
  const offset1 = wallAsUtcMs(p1) - guess
  let utc = guess - offset1
  const p2 = zonedParts(utc, tz)
  const offset2 = wallAsUtcMs(p2) - utc
  if (offset2 !== offset1) utc = guess - offset2
  const check = zonedParts(utc, tz)
  if (
    check.y !== w.y ||
    check.mo !== w.mo ||
    check.d !== w.d ||
    check.h !== w.h ||
    check.mi !== w.mi ||
    check.s !== 0
  ) {
    return undefined
  }
  return utc
}

const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/

function validDateParts(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false
  const dt = new Date(Date.UTC(y, mo - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
}

function parseWallText(text: string): WallTime | undefined {
  const m = WALL_RE.exec(text)
  if (!m) return undefined
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const h = Number(m[4])
  const mi = Number(m[5])
  const s = m[6] === undefined ? 0 : Number(m[6])
  if (!validDateParts(y, mo, d) || h > 23 || mi > 59 || s > 59) return undefined
  return { y, mo, d, h, mi, s }
}

const RELATIVE_RE = /^in\s+(.+)$/i
const OFFSET_RE = /(?:z|[+-]\d{2}:?\d{2})$/i

/** Parse an `at` input: "in 10 minutes", an instant with an explicit offset
 *  ("2026-10-27T09:00:00+08:00" / "...Z"), or a wall-clock time in `tz`
 *  ("2026-10-27T09:00" or "2026-10-27 09:00"). Returns epoch ms or undefined. */
export function parseTimeInput(raw: string, tz: string, now: number): number | undefined {
  const input = raw.trim()
  if (!input) return undefined
  const relative = RELATIVE_RE.exec(input)
  if (relative) {
    const ms = parseDurationMs(relative[1])
    return ms === undefined ? undefined : now + ms
  }
  if (OFFSET_RE.test(input)) {
    const ts = Date.parse(input)
    return Number.isFinite(ts) ? ts : undefined
  }
  const w = parseWallText(input)
  if (!w) return undefined
  return zonedWallToUtc(w, tz)
}

/** True when the raw `at` input is relative ("in 10 minutes") and must be
 *  stored as a fixed instant at creation/update time. */
export function isRelativeTimeInput(raw: string): boolean {
  return RELATIVE_RE.test(raw.trim())
}

// ── Cron ─────────────────────────────────────────────────────────────────

export interface ParsedCron {
  readonly expr: string
  readonly minutes: readonly number[]
  readonly hours: readonly number[]
  readonly doms: ReadonlySet<number>
  readonly months: ReadonlySet<number>
  readonly dows: ReadonlySet<number>
  readonly domRestricted: boolean
  readonly dowRestricted: boolean
}

export type CronParseResult = { ok: true; cron: ParsedCron } | { ok: false; error: string }

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
}
const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
}

function parseValue(token: string, min: number, max: number, names?: Record<string, number>): number | undefined {
  if (/^\d+$/.test(token)) {
    const n = Number(token)
    return Number.isInteger(n) && n >= min && n <= max ? n : undefined
  }
  if (names) {
    const n = names[token.toLowerCase()]
    return n !== undefined && n >= min && n <= max ? n : undefined
  }
  return undefined
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  label: string,
  opts: { names?: Record<string, number>; wrapSeven?: boolean } = {},
): { ok: true; values: Set<number> } | { ok: false; error: string } {
  const values = new Set<number>()
  const normalize = (n: number): number => (opts.wrapSeven && n === 7 ? 0 : n)
  const upper = opts.wrapSeven ? 7 : max
  for (const part of field.split(',')) {
    if (part === '') return { ok: false, error: `Invalid cron ${label} field: ${field}` }
    const [base, stepText, extra] = part.split('/')
    if (extra !== undefined) return { ok: false, error: `Invalid cron ${label} field: ${field}` }
    let step = 1
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) <= 0) {
        return { ok: false, error: `Invalid cron step in ${label} field: ${field}` }
      }
      step = Number(stepText)
    }
    let start: number
    let end: number
    if (base === '*') {
      start = min
      end = upper
    } else if (base.includes('-')) {
      const [a, b, more] = base.split('-')
      if (more !== undefined) return { ok: false, error: `Invalid cron range in ${label} field: ${field}` }
      const va = parseValue(a, min, upper, opts.names)
      const vb = parseValue(b, min, upper, opts.names)
      if (va === undefined || vb === undefined || va > vb) {
        return { ok: false, error: `Invalid cron range in ${label} field: ${field}` }
      }
      start = va
      end = vb
    } else {
      const v = parseValue(base, min, upper, opts.names)
      if (v === undefined) return { ok: false, error: `Invalid cron ${label} field: ${field}` }
      start = v
      // A bare value with a step ("5/10") means from 5 through the field max.
      end = stepText === undefined ? v : upper
    }
    for (let v = start; v <= end; v += step) values.add(normalize(v))
  }
  return { ok: true, values }
}

/** Parse a standard 5-field cron expression: minute hour day-of-month month
 *  day-of-week. Supports `*`, lists, ranges, steps and month/weekday names;
 *  Sunday accepts both 0 and 7. */
export function parseCron(expr: string): CronParseResult {
  const trimmed = expr.trim()
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) {
    return { ok: false, error: `cron must have 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}` }
  }
  const minute = parseCronField(fields[0], 0, 59, 'minute')
  if (!minute.ok) return minute
  const hour = parseCronField(fields[1], 0, 23, 'hour')
  if (!hour.ok) return hour
  const dom = parseCronField(fields[2], 1, 31, 'day-of-month')
  if (!dom.ok) return dom
  const month = parseCronField(fields[3], 1, 12, 'month', { names: MONTH_NAMES })
  if (!month.ok) return month
  const dow = parseCronField(fields[4], 0, 6, 'day-of-week', { names: DOW_NAMES, wrapSeven: true })
  if (!dow.ok) return dow
  return {
    ok: true,
    cron: {
      expr: trimmed,
      minutes: [...minute.values].sort((a, b) => a - b),
      hours: [...hour.values].sort((a, b) => a - b),
      doms: dom.values,
      months: month.values,
      dows: dow.values,
      domRestricted: fields[2].trim() !== '*',
      dowRestricted: fields[4].trim() !== '*',
    },
  }
}

function cronDayMatches(cron: ParsedCron, y: number, mo: number, d: number): boolean {
  if (!cron.months.has(mo)) return false
  const domOk = cron.doms.has(d)
  const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay()
  const dowOk = cron.dows.has(dow)
  // Standard cron: when both day fields are restricted, either match counts;
  // otherwise both must match (the unrestricted field matches every value).
  if (cron.domRestricted && cron.dowRestricted) return domOk || dowOk
  return domOk && dowOk
}

/** First cron slot strictly after `afterMs`, evaluated in `tz`, or undefined
 *  when the expression has no future occurrence within five years. */
export function cronNext(cron: ParsedCron, tz: string, afterMs: number): number | undefined {
  if (!isValidTimeZone(tz)) return undefined
  const start = zonedParts(afterMs, tz)
  const startKey = start.h * 60 + start.mi
  let cursor = new Date(Date.UTC(start.y, start.mo - 1, start.d))
  const limitDays = 366 * 5
  for (let i = 0; i < limitDays; i++) {
    const y = cursor.getUTCFullYear()
    const mo = cursor.getUTCMonth() + 1
    const d = cursor.getUTCDate()
    if (cronDayMatches(cron, y, mo, d)) {
      const sameDay = i === 0
      for (const h of cron.hours) {
        for (const mi of cron.minutes) {
          if (sameDay && h * 60 + mi < startKey) continue
          const utc = zonedWallToUtc({ y, mo, d, h, mi, s: 0 }, tz)
          if (utc !== undefined && utc > afterMs) return utc
        }
      }
    }
    cursor = new Date(Date.UTC(y, mo - 1, d + 1))
  }
  return undefined
}

/** The next `count` cron slots strictly after `afterMs` (client preview). */
export function cronNextRuns(cron: ParsedCron, tz: string, afterMs: number, count: number): number[] {
  const out: number[] = []
  let cursor = afterMs
  for (let i = 0; i < count; i++) {
    const next = cronNext(cron, tz, cursor)
    if (next === undefined) break
    out.push(next)
    cursor = next
  }
  return out
}

// ── Trigger planning ─────────────────────────────────────────────────────

export interface TriggerPlan {
  /** The trigger as stored: an `at` relative input is fixed to an ISO instant. */
  trigger: AutomationTrigger
  firstDue: number
}

export type TriggerPlanResult = { ok: true; plan: TriggerPlan } | { ok: false; error: string }

/** Validate a trigger and compute its first due time at `now`. */
export function planTrigger(
  trigger: AutomationTrigger,
  tz: string,
  now: number,
  opts: { minEveryMs?: number } = {},
): TriggerPlanResult {
  switch (trigger.type) {
    case 'at': {
      const due = parseTimeInput(trigger.at, tz, now)
      if (due === undefined) return { ok: false, error: `Invalid time: ${trigger.at}` }
      if (due <= now) return { ok: false, error: `Time is in the past: ${trigger.at}` }
      const stored: AutomationTrigger = isRelativeTimeInput(trigger.at)
        ? { type: 'at', at: new Date(due).toISOString(), ...(trigger.tz !== undefined ? { tz: trigger.tz } : {}) }
        : { type: 'at', at: trigger.at.trim(), ...(trigger.tz !== undefined ? { tz: trigger.tz } : {}) }
      return { ok: true, plan: { trigger: stored, firstDue: due } }
    }
    case 'every': {
      const ms = parseDurationMs(trigger.every)
      if (ms === undefined) return { ok: false, error: `Invalid duration: ${trigger.every}` }
      if (ms < (opts.minEveryMs ?? MIN_EVERY_MS)) {
        return { ok: false, error: 'every must be at least 1 minute' }
      }
      return {
        ok: true,
        plan: {
          trigger: { type: 'every', every: trigger.every.trim(), ...(trigger.tz !== undefined ? { tz: trigger.tz } : {}) },
          firstDue: now + ms,
        },
      }
    }
    case 'cron': {
      const parsed = parseCron(trigger.cron)
      if (!parsed.ok) return { ok: false, error: parsed.error }
      const next = cronNext(parsed.cron, tz, now)
      if (next === undefined) return { ok: false, error: `cron never runs: ${trigger.cron}` }
      return {
        ok: true,
        plan: {
          trigger: { type: 'cron', cron: trigger.cron.trim(), ...(trigger.tz !== undefined ? { tz: trigger.tz } : {}) },
          firstDue: next,
        },
      }
    }
    default:
      return { ok: false, error: 'Unsupported trigger type' }
  }
}

/** The next slot for a repeating trigger after a run settled at `ended`.
 *  `previousDue` anchors an `every` trigger's phase (missed slots are
 *  skipped, never burst); cron is evaluated strictly after `ended`. */
export function nextSlotAfter(
  trigger: AutomationTrigger,
  tz: string,
  previousDue: number,
  ended: number,
): number | undefined {
  switch (trigger.type) {
    case 'at':
      return undefined
    case 'every': {
      const ms = parseDurationMs(trigger.every)
      if (ms === undefined) return undefined
      const elapsed = Math.max(0, ended - previousDue)
      return previousDue + (Math.floor(elapsed / ms) + 1) * ms
    }
    case 'cron': {
      const parsed = parseCron(trigger.cron)
      if (!parsed.ok) return undefined
      return cronNext(parsed.cron, tz, ended)
    }
  }
}

/** Next N preview slots for the client editor (after `now`). */
export function previewTriggerRuns(trigger: AutomationTrigger, tz: string, now: number, count = 3): number[] {
  const plan = planTrigger(trigger, tz, now)
  if (!plan.ok) return []
  const out = [plan.plan.firstDue]
  let prev = plan.plan.firstDue
  const triggerNow = plan.plan.trigger
  for (let i = 1; i < count; i++) {
    if (triggerNow.type === 'at') break
    const next = nextSlotAfter(triggerNow, tz, prev, prev)
    if (next === undefined) break
    out.push(next)
    prev = next
  }
  return out
}
