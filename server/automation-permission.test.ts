import { describe, expect, it, vi } from 'vitest'
import { PermissionBroker, isQuestionResult } from './permission-broker.js'
import { ElicitationBroker } from './elicitation-broker.js'
import { DialogBroker } from './user-dialog-broker.js'
import { makeTestSession } from './__test-utils__/session.js'
import type { AutomationTurnOrigin } from '../shared/automation.js'
import type { Session } from './session-types.js'

const automationOrigin: AutomationTurnOrigin = {
  kind: 'automation',
  automationId: 'aut_1',
  name: 'Daily check',
  run: 1,
}

function fakeSession(permissionMode: 'default' | 'bypassPermissions' | 'auto' | 'dontAsk' = 'default'): Session {
  const s = makeTestSession({ meta: { permissionMode, cwd: '/repo' } })
  s.runtime.turn.automationOrigin = automationOrigin
  return s
}

function options() {
  return {
    toolUseID: 'tu-1',
    requestId: 'req-1',
    signal: new AbortController().signal,
    title: 'Run',
    displayName: 'Run',
    description: '',
    suggestions: [],
  }
}

describe('automation-origin turns run unattended', () => {
  it('auto-denies an interactive permission request without parking a pending entry', async () => {
    const broker = new PermissionBroker(() => undefined)
    const session = fakeSession('default')
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('Bash', { command: 'rm -rf tmp' }, options())
    expect(result.behavior).toBe('deny')
    expect((result as { message?: string }).message).toMatch(/running unattended/)
    expect(broker.pendingCount(session)).toBe(0)
    expect(broker.listPending(session)).toEqual([])
    expect(session.runtime.turn.automationDenials).toEqual([
      expect.objectContaining({ kind: 'permission', toolName: 'Bash' }),
    ])
    expect(session.runtime.turn.automationDenialCount).toBe(1)
  })

  it('leaves human turns unchanged (the same call still parks a pending)', async () => {
    const broker = new PermissionBroker(() => undefined)
    const session = makeTestSession({ meta: { permissionMode: 'default', cwd: '/repo' } })
    session.runtime.turn.automationOrigin = undefined
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const pending = canUseTool('Bash', { command: 'echo hi' }, options())
    expect(broker.pendingCount(session)).toBe(1)
    const list = broker.listPending(session)
    expect(list).toHaveLength(1)
    // Resolve so the promise settles and the abort listener detaches.
    broker.decide(session, list[0].id, { behavior: 'deny', message: 'no' })
    const result = await pending
    expect(result.behavior).toBe('deny')
    expect(session.runtime.turn.automationDenials).toBeUndefined()
  })

  it('auto-denies AskUserQuestion in bypassPermissions mode with a question-result payload', async () => {
    const broker = new PermissionBroker(() => undefined)
    const session = fakeSession('bypassPermissions')
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool(
      'AskUserQuestion',
      { questions: [{ question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] },
      options(),
    )
    expect(result.behavior).toBe('deny')
    expect(isQuestionResult(result)).toBe(true)
    expect((result as { message?: string }).message).toMatch(/interactive questions are unavailable/)
    expect(broker.pendingCount(session)).toBe(0)
    expect(session.runtime.turn.automationDenials).toEqual([
      expect.objectContaining({ kind: 'question', toolName: 'AskUserQuestion' }),
    ])
  })

  it('auto-denies SubmitPlan in bypassPermissions mode', async () => {
    const broker = new PermissionBroker(() => undefined)
    const session = fakeSession('bypassPermissions')
    const canUseTool = broker.buildCanUseTool(session, vi.fn())
    const result = await canUseTool('SubmitPlan', { plan: '# Plan\n\n- do it' }, options())
    expect(result.behavior).toBe('deny')
    expect((result as { message?: string }).message).toMatch(/plan review is unavailable/)
    expect(broker.pendingCount(session)).toBe(0)
    expect(session.runtime.turn.automationDenials).toEqual([
      expect.objectContaining({ kind: 'plan-review', toolName: 'SubmitPlan' }),
    ])
  })

  it('still allows bypass-permission tools and read-only default tools', async () => {
    const broker = new PermissionBroker(() => undefined)
    const bypass = broker.buildCanUseTool(fakeSession('bypassPermissions'), vi.fn())
    const allowed = await bypass('Bash', { command: 'echo hi' }, options())
    expect(allowed.behavior).toBe('allow')

    const readOnly = broker.buildCanUseTool(fakeSession('default'), vi.fn())
    const read = await readOnly('Read', { file_path: '/repo/a.ts' }, options())
    expect(read.behavior).toBe('allow')
  })

  it('cancels a plugin approval request during an automation turn', async () => {
    const broker = new PermissionBroker(() => undefined)
    const session = fakeSession('default')
    const result = await broker.requestApproval(
      session,
      { message: 'allow plugin?', options: [] } as never,
      { signal: new AbortController().signal, toolName: 'plugin' },
      vi.fn(),
      vi.fn(),
    )
    expect(result).toEqual({ outcome: 'cancelled' })
    expect(broker.pendingCount(session)).toBe(0)
    expect(session.runtime.turn.automationDenials).toEqual([
      expect.objectContaining({ kind: 'plugin-approval', toolName: 'plugin' }),
    ])
  })

  it('cancels MCP elicitations immediately instead of parking them', async () => {
    const broker = new ElicitationBroker()
    const session = fakeSession('default')
    const onElicitation = broker.buildOnElicitation(session)
    const result = await onElicitation(
      { serverName: 'srv', message: 'login', mode: 'url', url: 'https://example.test' } as never,
      { signal: new AbortController().signal, requestId: 'req-extra' },
    )
    expect(result).toEqual({ action: 'cancel' })
    expect(broker.listPendingElicitation(session)).toEqual([])
    expect(session.runtime.turn.automationDenials).toEqual([
      expect.objectContaining({ kind: 'elicitation', serverName: 'srv' }),
    ])
  })

  it('cancels blocking user dialogs immediately instead of parking them', async () => {
    const broker = new DialogBroker()
    const session = fakeSession('default')
    const onUserDialog = broker.buildOnUserDialog(session)
    const result = await onUserDialog(
      { dialogKind: 'refusal_fallback_prompt', payload: {} } as never,
      { signal: new AbortController().signal, requestId: 'req-extra' },
    )
    expect(result).toEqual({ behavior: 'cancelled' })
    expect(broker.listPendingDialogs(session)).toEqual([])
    expect(session.runtime.turn.automationDenials).toEqual([
      expect.objectContaining({ kind: 'dialog', detail: expect.stringContaining('refusal_fallback_prompt') }),
    ])
  })
})
