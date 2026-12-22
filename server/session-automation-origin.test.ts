import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from './session-manager.js'
import { SessionStore } from './persistence.js'
import { ProviderRegistry } from './providers/registry.js'
import { FakeTestProvider, mockHandles } from './__test-utils__/fake-test-provider.js'
import { liveSessionOf } from './__test-utils__/session.js'
import {
  __resetAutomationTurnReportsForTests,
  recordAutomationDenial,
  subscribeAutomationTurnReports,
} from './automation-turn-events.js'
import type { AutomationTurnReport } from '../shared/automation.js'

const tick = () => new Promise((r) => setImmediate(r))
const origin = { kind: 'automation' as const, automationId: 'aut_1', name: 'Daily', run: 1 }

async function waitUntil(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('automation turn origin on SessionManager', () => {
  let dir: string
  let sm: SessionManager

  beforeEach(async () => {
    mockHandles.length = 0
    dir = await mkdtemp(join(tmpdir(), 'crw-auto-origin-'))
    const store = new SessionStore({ stateDir: dir })
    await store.load()
    const registry = new ProviderRegistry()
    registry.register(new FakeTestProvider())
    sm = new SessionManager({ defaultProvider: 'test', store, providers: registry })
  })

  afterEach(async () => {
    await sm.shutdown()
    __resetAutomationTurnReportsForTests()
    // Windows can briefly hold transcript/sidecar handles after shutdown.
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  it('marks the turn when an automation prompt is consumed and clears it on result', async () => {
    const info = await sm.create({ cwd: dir, permissionMode: 'default' })
    await tick()
    await sm.send(info.id, 'Run the checks', undefined, undefined, origin)
    await tick()
    const live = liveSessionOf(sm, info.id)
    expect(live.runtime.turn.automationOrigin).toEqual(origin)

    mockHandles[0].emit({ type: 'result', subtype: 'success', result: 'done' })
    await tick()
    expect(live.runtime.turn.automationOrigin).toBeUndefined()

    // The next human turn does not inherit the automation marker.
    await sm.send(info.id, 'human follow-up')
    await tick()
    expect(live.runtime.turn.automationOrigin).toBeUndefined()
  })

  it('publishes a completed turn report with summary and auto-denials', async () => {
    const reports: AutomationTurnReport[] = []
    const off = subscribeAutomationTurnReports((report) => reports.push(report))
    try {
      const info = await sm.create({ cwd: dir, permissionMode: 'default' })
      await tick()
      await sm.send(info.id, 'Run the checks', undefined, undefined, origin)
      await tick()
      const live = liveSessionOf(sm, info.id)
      recordAutomationDenial(live, { kind: 'permission', toolName: 'Bash', detail: 'auto-denied' })
      mockHandles[0].emit({ type: 'result', subtype: 'success', result: 'all done' })
      await waitUntil(() => reports.length === 1)
      expect(reports[0]).toMatchObject({
        automationId: 'aut_1',
        run: 1,
        sessionId: info.id,
        status: 'completed',
        summary: 'all done',
        denialCount: 1,
      })
      expect(reports[0].denials).toEqual([
        expect.objectContaining({ kind: 'permission', toolName: 'Bash', detail: 'auto-denied' }),
      ])
      expect(live.runtime.turn.automationOrigin).toBeUndefined()
      expect(live.runtime.turn.automationDenials).toBeUndefined()
    } finally {
      off()
    }
  })

  it('does not treat empty bookend results as the automation turn completion', async () => {
    const reports: AutomationTurnReport[] = []
    const off = subscribeAutomationTurnReports((report) => reports.push(report))
    try {
      const info = await sm.create({ cwd: dir, permissionMode: 'default' })
      await tick()
      await sm.send(info.id, 'Run the checks', undefined, undefined, origin)
      await tick()
      const live = liveSessionOf(sm, info.id)
      recordAutomationDenial(live, { kind: 'permission', toolName: 'Bash' })
      mockHandles[0].emit({ type: 'result', subtype: 'success', uuid: 'r-empty', num_turns: 0, result: '' })
      await tick()
      expect(reports).toHaveLength(0)
      expect(live.runtime.turn.automationOrigin).toEqual(origin)
      expect(live.runtime.turn.automationDenials).toHaveLength(1)

      mockHandles[0].emit({ type: 'result', subtype: 'success', result: 'real done' })
      await waitUntil(() => reports.length === 1)
      expect(reports[0]).toMatchObject({
        status: 'completed',
        summary: 'real done',
        denialCount: 1,
      })
      expect(live.runtime.turn.automationOrigin).toBeUndefined()
    } finally {
      off()
    }
  })

  it('classifies aborted terminal reason as interrupted, not failed', async () => {
    const reports: AutomationTurnReport[] = []
    const off = subscribeAutomationTurnReports((report) => reports.push(report))
    try {
      const info = await sm.create({ cwd: dir })
      await tick()
      await sm.send(info.id, 'Run the checks', undefined, undefined, origin)
      await tick()
      mockHandles[0].emit({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'interrupted by user',
        terminal_reason: 'aborted_streaming',
      })
      await waitUntil(() => reports.length === 1)
      expect(reports[0]).toMatchObject({
        status: 'interrupted',
        error: 'interrupted by user',
      })
    } finally {
      off()
    }
  })

  it('publishes a failed turn report for an error result', async () => {
    const reports: AutomationTurnReport[] = []
    const off = subscribeAutomationTurnReports((report) => reports.push(report))
    try {
      const info = await sm.create({ cwd: dir })
      await tick()
      await sm.send(info.id, 'Run the checks', undefined, undefined, origin)
      await tick()
      mockHandles[0].emit({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'max turns hit' })
      await waitUntil(() => reports.length === 1)
      expect(reports[0]).toMatchObject({
        automationId: 'aut_1',
        run: 1,
        sessionId: info.id,
        status: 'failed',
        error: 'max turns hit',
      })
    } finally {
      off()
    }
  })

  it('reports a queued prompt as pending until it is consumed', async () => {
    const info = await sm.create({ cwd: dir })
    await tick()
    const first = await sm.send(info.id, 'first')
    await tick()
    expect(sm.isPromptPending(info.id, first.uuid!)).toBe(false)

    // The first turn is still active (no result yet), so the second prompt
    // takes the queued-not-published route and stays pending.
    const queued = await sm.send(info.id, 'queued', undefined, undefined, origin)
    expect(sm.isPromptPending(info.id, queued.uuid!)).toBe(true)
    mockHandles[0].emit({ type: 'result', subtype: 'success', result: 'ok' })
    await waitUntil(() => !sm.isPromptPending(info.id, queued.uuid!))
    expect(sm.isPromptPending(info.id, queued.uuid!)).toBe(false)
  })
})
