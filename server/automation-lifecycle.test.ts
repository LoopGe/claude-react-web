import { describe, expect, it } from 'vitest'
import { AUTOMATION_HISTORY_MAX, type AutomationRecord } from '../shared/automation.js'
import {
  CLAIM_LEASE_MS,
  DISABLED_RETRY_MS,
  FAILED_RETRY_MS,
  LATE_AFTER_MS,
  claimManual,
  claimScheduled,
  deferDue,
  editRecord,
  expireRecord,
  isLateRun,
  pauseRecord,
  recordClaimedFailure,
  recordRunSession,
  recordUnclaimedOutcome,
  resumeRecord,
  settleRun,
} from './automation-lifecycle.js'

const T0 = Date.UTC(2026, 11, 21, 1, 0) // 2026-12-21T01:00:00Z

function rec(overrides: Partial<AutomationRecord> = {}): AutomationRecord {
  return {
    id: 'aut_test',
    name: 'Daily check',
    createdAt: T0 - 86_400_000,
    updatedAt: T0 - 86_400_000,
    cwd: '/repo',
    trigger: { type: 'every', every: '10 minutes' },
    tz: 'UTC',
    action: { type: 'prompt', prompt: 'check', target: { kind: 'session', sessionId: 'ses_1' } },
    status: 'active',
    nextDueAt: T0,
    runCount: 0,
    ...overrides,
  }
}

describe('claims', () => {
  it('claims only due active records', () => {
    expect(claimScheduled(rec({ nextDueAt: T0 + 1 }), 'h1', T0)).toBeUndefined()
    expect(claimScheduled(rec({ status: 'paused' }), 'h1', T0)).toBeUndefined()
    expect(claimScheduled(rec({ status: 'done' }), 'h1', T0)).toBeUndefined()
    expect(claimScheduled(rec({ retryAt: T0 + 1 }), 'h1', T0)).toBeUndefined()
    const claimed = claimScheduled(rec(), 'h1', T0)
    expect(claimed?.run).toMatchObject({ run: 1, scheduled: true, due: T0 })
    expect(claimed?.record.claim).toMatchObject({ owner: 'h1', run: 1, expiresAt: T0 + CLAIM_LEASE_MS })
  })
  it('does not double-claim a live claim and reuses the run number after lease expiry', () => {
    const first = claimScheduled(rec(), 'h1', T0)
    if (!first) throw new Error('expected claim')
    expect(claimScheduled(first.record, 'h2', T0 + 1000)).toBeUndefined()
    const retry = claimScheduled(first.record, 'h2', T0 + CLAIM_LEASE_MS + 1)
    expect(retry?.run.run).toBe(1)
    expect(retry?.record.claim?.owner).toBe('h2')
  })
  it('manual claims do not consume the scheduled slot', () => {
    const claimed = claimManual(rec({ nextDueAt: T0 + 60_000 }), 'h1', T0)
    expect(claimed?.run).toMatchObject({ run: 1, scheduled: false })
    expect(claimed?.record.nextDueAt).toBe(T0 + 60_000)
    expect(claimManual(rec({ status: 'paused' }), 'h1', T0)).toBeUndefined()
    expect(claimManual(rec({ status: 'done' }), 'h1', T0)).toBeUndefined()
    const live = claimManual(rec(), 'h1', T0)
    expect(live && claimManual(live.record, 'h2', T0)).toBeUndefined()
  })
})

describe('settleRun', () => {
  it('advances a repeating trigger keeping its phase and counts the run', () => {
    const c = claimScheduled(rec(), 'h1', T0)!
    const settled = settleRun(c.record, c.run, { now: T0 + 5_000, outcome: 'fired', ran: true, output: 'Prompted session ses_1' })
    expect(settled.status).toBe('active')
    expect(settled.nextDueAt).toBe(T0 + 10 * 60_000)
    expect(settled.runCount).toBe(1)
    expect(settled.lastRunAt).toBe(T0)
    expect(settled.lastOutcome).toBe('fired')
    expect(settled.claim).toBeUndefined()
  })
  it('skips missed slots when settling late instead of bursting', () => {
    const c = claimScheduled(rec(), 'h1', T0)!
    const settled = settleRun(c.record, c.run, { now: T0 + 35 * 60_000, outcome: 'late', ran: true })
    expect(settled.nextDueAt).toBe(T0 + 40 * 60_000)
    expect(settled.lastOutcome).toBe('late')
  })
  it('ends an at trigger and enforces maxRuns and expiry', () => {
    const at = rec({ trigger: { type: 'at', at: new Date(T0).toISOString() }, nextDueAt: T0, maxRuns: 2 })
    const c = claimScheduled(at, 'h1', T0)!
    const settled = settleRun(c.record, c.run, { now: T0 + 1000, outcome: 'fired', ran: true })
    expect(settled.status).toBe('done')
    expect(settled.nextDueAt).toBeUndefined()

    const capped = rec({ maxRuns: 1 })
    const c2 = claimScheduled(capped, 'h1', T0)!
    const s2 = settleRun(c2.record, c2.run, { now: T0 + 1000, outcome: 'fired', ran: true })
    expect(s2.status).toBe('done')

    const expiring = rec({ expiresAt: T0 + 5 * 60_000 })
    const c3 = claimScheduled(expiring, 'h1', T0)!
    // next slot would be T0+10m > expiry -> done after running this slot.
    const s3 = settleRun(c3.record, c3.run, { now: T0 + 1000, outcome: 'fired', ran: true })
    expect(s3.status).toBe('done')
  })
  it('a coalesced skip advances the slot without counting a run', () => {
    const c = claimScheduled(rec(), 'h1', T0)!
    const settled = settleRun(c.record, c.run, { now: T0 + 1000, outcome: 'skipped', ran: false, output: 'previous prompt pending' })
    expect(settled.status).toBe('active')
    expect(settled.nextDueAt).toBe(T0 + 10 * 60_000)
    expect(settled.runCount).toBe(0)
    expect(settled.lastRunAt).toBeUndefined()
    expect(settled.lastOutcome).toBe('skipped')
  })
  it('a deferred failure keeps the due slot and the run number', () => {
    const c = claimScheduled(rec(), 'h1', T0)!
    const settled = settleRun(c.record, c.run, {
      now: T0 + 1000,
      outcome: 'failed',
      ran: false,
      output: 'boom',
      deferUntil: T0 + FAILED_RETRY_MS,
    })
    expect(settled.status).toBe('active')
    expect(settled.nextDueAt).toBe(T0)
    expect(settled.retryAt).toBe(T0 + FAILED_RETRY_MS)
    expect(settled.runCount).toBe(0)
    const later = claimScheduled(settled, 'h1', T0 + FAILED_RETRY_MS)
    expect(later?.run.run).toBe(1)
  })
  it('records a run that was paused mid-flight without advancing the schedule', () => {
    const c = claimScheduled(rec(), 'h1', T0)!
    const paused = pauseRecord(c.record, T0 + 500)!
    const settled = settleRun(paused, c.run, { now: T0 + 1000, outcome: 'fired', ran: true })
    expect(settled.status).toBe('paused')
    expect(settled.runCount).toBe(1)
    expect(settled.nextDueAt).toBe(T0)
    expect(settled.claim).toBeUndefined()
  })
  it('preserves a newly edited trigger when an old run settles', () => {
    const c = claimScheduled(rec(), 'h1', T0)!
    const edited = editRecord(
      c.record,
      {
        ...c.record,
        name: c.record.name,
        trigger: { type: 'every', every: '1 hour' },
        tz: 'UTC',
        action: c.record.action,
        triggerChanged: true,
        firstDue: T0 + 3_600_000,
        expiresChanged: false,
      },
      T0 + 500,
    )
    const settled = settleRun(edited, c.run, { now: T0 + 1000, outcome: 'fired', ran: true })
    expect(settled.nextDueAt).toBe(T0 + 3_600_000)
    expect(edited.trigger).toEqual({ type: 'every', every: '1 hour' })
    expect(settled.runCount).toBe(1)
  })
  it('refuses to settle a stale run number', () => {
    const c = claimScheduled(rec({ runCount: 3 }), 'h1', T0)!
    const stale = { ...c.run, run: 3 }
    expect(settleRun(c.record, stale, { now: T0 + 1000, outcome: 'fired', ran: true })).toBe(c.record)
  })
  it('manual runs leave the scheduled slot alone unless maxRuns ends it', () => {
    const c = claimManual(rec({ nextDueAt: T0 + 60_000 }), 'h1', T0)!
    const settled = settleRun(c.record, c.run, { now: T0 + 1000, outcome: 'fired', ran: true })
    expect(settled.status).toBe('active')
    expect(settled.nextDueAt).toBe(T0 + 60_000)
    expect(settled.runCount).toBe(1)

    const capped = claimManual(rec({ nextDueAt: T0 + 60_000, maxRuns: 1 }), 'h1', T0)!
    const s2 = settleRun(capped.record, capped.run, { now: T0 + 1000, outcome: 'fired', ran: true })
    expect(s2.status).toBe('done')
    expect(s2.nextDueAt).toBeUndefined()
  })
})

describe('pause / resume / expire', () => {
  it('pausing is idempotent and resume keeps a future due slot', () => {
    const paused = pauseRecord(rec({ nextDueAt: T0 + 60_000 }), T0)!
    expect(pauseRecord(paused, T0)).toBeUndefined()
    const resumed = resumeRecord(paused, T0 + 1000)!
    expect(resumed.status).toBe('active')
    expect(resumed.nextDueAt).toBe(T0 + 60_000)
  })
  it('resuming after a missed at slot runs it once late', () => {
    const due = T0 - 120_000
    const paused = pauseRecord(rec({ trigger: { type: 'at', at: new Date(due).toISOString() }, nextDueAt: due }), due - 1000)!
    const resumed = resumeRecord(paused, T0)!
    expect(resumed.status).toBe('active')
    expect(resumed.nextDueAt).toBe(due)
    const claimed = claimScheduled(resumed, 'h1', T0)
    expect(claimed && isLateRun(claimed.run, T0)).toBe(true)
  })
  it('resuming a repeating trigger jumps to the next slot after now', () => {
    const due = T0 - 35 * 60_000
    const paused = pauseRecord(rec({ nextDueAt: due }), due)!
    const resumed = resumeRecord(paused, T0)!
    expect(resumed.nextDueAt).toBe(T0 + 5 * 60_000) // phase anchored at due (-35), next > now
  })
  it('resuming an expired record ends it as done/expired', () => {
    const paused = pauseRecord(rec({ expiresAt: T0 + 1000, nextDueAt: T0 + 5000 }), T0)!
    const resumed = resumeRecord(paused, T0 + 5000)!
    expect(resumed.status).toBe('done')
    expect(resumed.lastOutcome).toBe('expired')
    expect(resumed.nextDueAt).toBeUndefined()
  })
  it('expires only after the late grace for a slot that fell due before expiry', () => {
    const due = T0
    const expiresAt = T0 + 30_000
    const active = rec({ nextDueAt: due, expiresAt })
    expect(expireRecord(active, expiresAt + 1)).toBeUndefined() // slot still inside late grace
    const expired = expireRecord(active, due + LATE_AFTER_MS + 1)!
    expect(expired.status).toBe('done')
    expect(expired.lastOutcome).toBe('expired')
    expect(expired.nextDueAt).toBeUndefined()
    // A record whose next slot is already past expiry expires immediately.
    const far = rec({ nextDueAt: T0 + 120_000, expiresAt: T0 + 60_000 })
    expect(expireRecord(far, T0 + 60_001)?.status).toBe('done')
  })
})

describe('deferDue / editRecord', () => {
  it('defers a disabled due record without consuming its slot', () => {
    const deferred = deferDue(rec(), T0, T0 + DISABLED_RETRY_MS, 'disabled', 'automations disabled')
    expect(deferred.retryAt).toBe(T0 + DISABLED_RETRY_MS)
    expect(deferred.nextDueAt).toBe(T0)
    expect(deferred.runCount).toBe(0)
    expect(deferred.lastOutcome).toBe('disabled')
  })
  it('replacing the trigger reactivates a done record while paused stays paused', () => {
    const done = rec({ status: 'done', nextDueAt: undefined })
    const edited = editRecord(
      done,
      {
        name: done.name,
        trigger: done.trigger,
        tz: 'UTC',
        action: done.action,
        triggerChanged: true,
        firstDue: T0 + 60_000,
        expiresChanged: false,
      },
      T0,
    )
    expect(edited.status).toBe('active')
    expect(edited.nextDueAt).toBe(T0 + 60_000)

    const paused = rec({ status: 'paused' })
    const editedPaused = editRecord(
      paused,
      {
        name: paused.name,
        trigger: paused.trigger,
        tz: 'UTC',
        action: paused.action,
        triggerChanged: true,
        firstDue: T0 + 60_000,
        expiresChanged: false,
      },
      T0,
    )
    expect(editedPaused.status).toBe('paused')
    expect(editedPaused.nextDueAt).toBe(T0 + 60_000)
  })
  it('changing expiry reactivates a done repeating record but not an at record', () => {
    const done = rec({ status: 'done', nextDueAt: undefined })
    const reactivated = editRecord(
      done,
      {
        name: done.name,
        trigger: done.trigger,
        tz: 'UTC',
        action: done.action,
        expiresAt: T0 + 3_600_000,
        triggerChanged: false,
        firstDue: T0 + 60_000,
        expiresChanged: true,
      },
      T0,
    )
    expect(reactivated.status).toBe('active')
    expect(reactivated.nextDueAt).toBe(T0 + 60_000)

    const atDone = rec({
      status: 'done',
      nextDueAt: undefined,
      trigger: { type: 'at', at: new Date(T0).toISOString() },
    })
    const stillDone = editRecord(
      atDone,
      {
        name: atDone.name,
        trigger: atDone.trigger,
        tz: 'UTC',
        action: atDone.action,
        triggerChanged: false,
        firstDue: T0 + 60_000,
        expiresChanged: true,
      },
      T0,
    )
    expect(stillDone.status).toBe('done')
  })
  it('removing maxRuns / expires deletes those fields and keeps the schedule', () => {
    const existing = rec({ expiresAt: T0 + 1000, maxRuns: 5 })
    const edited = editRecord(
      existing,
      {
        name: 'renamed',
        trigger: existing.trigger,
        tz: 'UTC',
        action: existing.action,
        triggerChanged: false,
        expiresChanged: false,
      },
      T0,
    )
    expect(edited.name).toBe('renamed')
    expect(edited.expiresAt).toBeUndefined()
    expect(edited.maxRuns).toBeUndefined()
    expect(edited.nextDueAt).toBe(T0)
  })
})

describe('run history', () => {
  it('records a claim and settles the same entry as dispatched with target/session/message metadata', () => {
    const c = claimScheduled(rec(), 'h1', T0)!
    expect(c.record.history).toHaveLength(1)
    expect(c.record.history![0]).toMatchObject({
      run: 1,
      trigger: 'scheduled',
      startedAt: T0,
      attemptCount: 1,
      execution: 'not-started',
      sessionId: 'ses_1',
      messagePreview: 'check',
      denialCount: 0,
    })

    const settled = settleRun(c.record, c.run, {
      now: T0 + 1000,
      outcome: 'fired',
      ran: true,
      output: 'Prompted session ses_1',
      messageUuid: 'msg-1',
      sessionId: 'ses_1',
    })
    expect(settled.history).toHaveLength(1)
    expect(settled.history![0]).toMatchObject({
      run: 1,
      outcome: 'fired',
      execution: 'dispatched',
      finishedAt: T0 + 1000,
      messageUuid: 'msg-1',
      output: 'Prompted session ses_1',
    })
  })

  it('keeps a skipped slot entry separate from the next actual run with the same run number', () => {
    const c = claimScheduled(rec(), 'h1', T0)!
    const skipped = settleRun(c.record, c.run, {
      now: T0 + 1000,
      outcome: 'skipped',
      ran: false,
      output: 'previous prompt pending',
    })
    expect(skipped.history).toHaveLength(1)
    expect(skipped.history![0]).toMatchObject({
      outcome: 'skipped',
      execution: 'not-started',
      reasonCode: 'coalesced',
    })
    const next = claimScheduled(skipped, 'h1', T0 + 10 * 60_000)!
    expect(next.run.run).toBe(1)
    expect(next.record.history).toHaveLength(2)
    expect(next.record.history![1]).toMatchObject({ run: 1, attemptCount: 1, execution: 'not-started' })
  })

  it('updates the open failed entry on a retry instead of appending a new run', () => {
    const c = claimScheduled(rec(), 'h1', T0)!
    const failed = settleRun(c.record, c.run, {
      now: T0 + 1000,
      outcome: 'failed',
      ran: false,
      output: 'boom',
      reasonCode: 'transient-error',
      deferUntil: T0 + FAILED_RETRY_MS,
    })
    expect(failed.history).toHaveLength(1)
    expect(failed.history![0]).toMatchObject({
      attemptCount: 1,
      outcome: 'failed',
      reasonCode: 'transient-error',
      reason: 'boom',
    })

    const retry = claimScheduled(failed, 'h1', T0 + FAILED_RETRY_MS)!
    expect(retry.run.run).toBe(1)
    expect(retry.record.history).toHaveLength(1)
    expect(retry.record.history![0]).toMatchObject({
      run: 1,
      attemptCount: 2,
      startedAt: T0 + FAILED_RETRY_MS,
      execution: 'not-started',
    })
    expect(retry.record.history![0].outcome).toBeUndefined()
    expect(retry.record.history![0].reasonCode).toBeUndefined()
  })

  it('preserves a terminal turn report that arrives before the dispatch settle', () => {
    const c = claimScheduled(rec(), 'h1', T0)!
    const reported: AutomationRecord = {
      ...c.record,
      history: [
        {
          ...c.record.history![0],
          execution: 'completed',
          finishedAt: T0 + 500,
          turnSummary: 'done early',
          denialCount: 1,
          denials: [{ kind: 'permission', toolName: 'Bash', at: T0 + 400 }],
        },
      ],
    }
    const settled = settleRun(reported, c.run, {
      now: T0 + 1000,
      outcome: 'fired',
      ran: true,
      messageUuid: 'msg-1',
    })
    expect(settled.history![0]).toMatchObject({
      outcome: 'fired',
      execution: 'completed',
      finishedAt: T0 + 500,
      turnSummary: 'done early',
      denialCount: 1,
    })
  })

  it('checkpoints the created session into the open entry and caps history at the limit', () => {
    let record = rec()
    for (let i = 0; i < AUTOMATION_HISTORY_MAX + 5; i++) {
      const at = T0 + i * 1000
      const c = claimManual(record, 'h1', at)!
      record = settleRun(c.record, c.run, {
        now: at + 100,
        outcome: 'fired',
        ran: true,
      })
    }
    expect(record.history).toHaveLength(AUTOMATION_HISTORY_MAX)
    const c = claimScheduled(record, 'h1', T0 + 100_000)!
    const next = recordRunSession(c.record, c.run, 'ses_new', T0 + 100_001)
    expect(next.lastSessionId).toBe('ses_new')
    expect(next.lastSessionRun).toBe(c.run.run)
    expect(next.history!.at(-1)?.sessionId).toBe('ses_new')
  })

  it('records precondition failures, expiry and disabled defers with structured reason codes', () => {
    const c = claimScheduled(rec(), 'h1', T0)!
    const failed = recordClaimedFailure(c.record, c.run, {
      now: T0 + 1000,
      reasonCode: 'agent-unavailable',
      output: 'agent disabled',
    })
    expect(failed.history![0]).toMatchObject({
      outcome: 'failed',
      execution: 'not-started',
      reasonCode: 'agent-unavailable',
      reason: 'agent disabled',
    })

    const unclaimed = recordUnclaimedOutcome(rec(), T0, 'failed', 'target-missing', 'gone')
    expect(unclaimed.history![0]).toMatchObject({
      outcome: 'failed',
      reasonCode: 'target-missing',
      reason: 'gone',
    })

    const expired = expireRecord(rec({ expiresAt: T0 - 1000, nextDueAt: T0 }), T0)!
    expect(expired.history!.at(-1)).toMatchObject({ outcome: 'expired', reasonCode: 'expired' })

    const disabled = deferDue(rec(), T0, T0 + DISABLED_RETRY_MS, 'disabled', 'off')
    const disabledAgain = deferDue(disabled, T0 + DISABLED_RETRY_MS, T0 + 2 * DISABLED_RETRY_MS, 'disabled', 'off')
    expect(disabledAgain.history).toHaveLength(1)
    expect(disabledAgain.history![0]).toMatchObject({
      outcome: 'disabled',
      reasonCode: 'disabled',
      finishedAt: T0 + DISABLED_RETRY_MS,
    })
  })
})
