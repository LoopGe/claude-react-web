import { afterEach, describe, expect, it } from 'vitest'
import {
  AUTOMATION_DENIAL_MAX,
  type AutomationDenialRecord,
  type AutomationTurnOrigin,
  type AutomationTurnReport,
} from '../shared/automation.js'
import { makeTestSession } from './__test-utils__/session.js'
import {
  __resetAutomationTurnReportsForTests,
  beginAutomationTurn,
  completeAutomationTurn,
  recordAutomationDenial,
  subscribeAutomationTurnReports,
} from './automation-turn-events.js'

const origin: AutomationTurnOrigin = {
  kind: 'automation',
  automationId: 'aut_1',
  name: 'Daily check',
  run: 2,
}

afterEach(() => {
  __resetAutomationTurnReportsForTests()
})

describe('automation turn events', () => {
  it('ignores denials without an automation origin and caps detail rows while keeping the exact count', () => {
    const session = makeTestSession({ meta: { cwd: '/repo' } })
    recordAutomationDenial(session, { kind: 'permission', toolName: 'Bash' })
    expect(session.runtime.turn.automationDenials).toBeUndefined()

    beginAutomationTurn(session, origin)
    for (let i = 0; i < AUTOMATION_DENIAL_MAX + 4; i++) {
      recordAutomationDenial(session, { kind: 'permission', toolName: `Tool${i}`, detail: 'denied' })
    }
    expect(session.runtime.turn.automationDenials).toHaveLength(AUTOMATION_DENIAL_MAX)
    expect(session.runtime.turn.automationDenialCount).toBe(AUTOMATION_DENIAL_MAX + 4)
    expect(session.runtime.turn.automationDenials![0]).toMatchObject({ kind: 'permission', toolName: 'Tool0' })
    expect(typeof session.runtime.turn.automationDenials![0].at).toBe('number')
  })

  it('publishes one turn report, clears origin/denials, and ignores a second completion', () => {
    const session = makeTestSession({ meta: { id: 'ses_auto', cwd: '/repo' } })
    const reports: AutomationTurnReport[] = []
    const off = subscribeAutomationTurnReports((report) => reports.push(report))
    beginAutomationTurn(session, origin)
    recordAutomationDenial(session, { kind: 'question', toolName: 'AskUserQuestion' })
    recordAutomationDenial(session, { kind: 'dialog', detail: 'refusal_fallback_prompt' })

    completeAutomationTurn(session, 'failed', {
      error: 'turn exploded',
      summary: 'partial reply',
      finishedAt: 1234,
    })
    completeAutomationTurn(session, 'interrupted', { error: 'late teardown' })
    off()

    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      automationId: 'aut_1',
      run: 2,
      sessionId: 'ses_auto',
      status: 'failed',
      finishedAt: 1234,
      error: 'turn exploded',
      summary: 'partial reply',
      denialCount: 2,
    })
    expect(reports[0].denials.map((d) => d.kind)).toEqual(['question', 'dialog'])
    expect(session.runtime.turn.automationOrigin).toBeUndefined()
    expect(session.runtime.turn.automationDenials).toBeUndefined()
    expect(session.runtime.turn.automationDenialCount).toBeUndefined()
  })

  it('resets denial tracking only when a new automation turn begins', () => {
    const session = makeTestSession({ meta: { cwd: '/repo' } })
    beginAutomationTurn(session, origin)
    recordAutomationDenial(session, { kind: 'permission', toolName: 'Bash' } satisfies Omit<AutomationDenialRecord, 'at'>)
    // Echo + consumption for the same prompt re-arm the same origin without wiping denials.
    beginAutomationTurn(session, origin)
    expect(session.runtime.turn.automationDenials).toHaveLength(1)
    expect(session.runtime.turn.automationDenialCount).toBe(1)
    beginAutomationTurn(session, { ...origin, run: 3 })
    expect(session.runtime.turn.automationDenials).toBeUndefined()
    expect(session.runtime.turn.automationDenialCount).toBeUndefined()
    expect(session.runtime.turn.automationOrigin?.run).toBe(3)
  })

  it('a listener throwing never breaks completion and other listeners still receive the report', () => {
    const session = makeTestSession({ meta: { cwd: '/repo' } })
    const reports: AutomationTurnReport[] = []
    const off1 = subscribeAutomationTurnReports(() => {
      throw new Error('listener boom')
    })
    const off2 = subscribeAutomationTurnReports((report) => reports.push(report))
    beginAutomationTurn(session, origin)
    expect(() => completeAutomationTurn(session, 'completed', { summary: 'ok' })).not.toThrow()
    off1()
    off2()
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ status: 'completed', summary: 'ok' })
  })
})
