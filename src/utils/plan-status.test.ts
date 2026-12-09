import { describe, it, expect } from 'vitest'
import { computePlanStatus } from './plan-status'
import type { SdkMessage } from '../types'

function asstWithToolUse(name: string, id: string, plan = '# do stuff'): SdkMessage {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'tool_use', name, tool_use_id: id, input: { plan } },
      ],
    },
  }
}

function userToolResult(id: string, text: string, isError = false): SdkMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: id, content: text, is_error: isError },
      ],
    },
  }
}

describe('computePlanStatus', () => {
  it('returns empty map when no plan tool_use exists', () => {
    const out = computePlanStatus([
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
    ])
    expect(out.size).toBe(0)
  })

  it('marks ExitPlanMode without a tool_result as pending', () => {
    const out = computePlanStatus([asstWithToolUse('ExitPlanMode', 'tu_1')])
    expect(out.get('tu_1')).toBe('pending')
  })

  it('maps the current SubmitPlan tool through the same lifecycle', () => {
    const out = computePlanStatus([
      asstWithToolUse('SubmitPlan', 'tu_1'),
      userToolResult('tu_1', '{"approved":true}'),
    ])
    expect(out.get('tu_1')).toBe('approved')
  })

  it('marks approved from the tool approved marker', () => {
    const out = computePlanStatus([
      asstWithToolUse('ExitPlanMode', 'tu_1'),
      userToolResult('tu_1', '{"approved":true}'),
    ])
    expect(out.get('tu_1')).toBe('approved')
  })

  it('marks revising from a request-changes denial', () => {
    const out = computePlanStatus([
      asstWithToolUse('ExitPlanMode', 'tu_1'),
      userToolResult('tu_1', 'Plan revision requested: add more tests'),
    ])
    expect(out.get('tu_1')).toBe('revising')
  })

  it('marks revising from a request-changes denial with empty feedback', () => {
    const out = computePlanStatus([
      asstWithToolUse('ExitPlanMode', 'tu_1'),
      userToolResult('tu_1', 'Plan revision requested: revise the plan and present it again.'),
    ])
    expect(out.get('tu_1')).toBe('revising')
  })

  it('keeps legacy "Feedback:" denials as revising', () => {
    const out = computePlanStatus([
      asstWithToolUse('ExitPlanMode', 'tu_1'),
      userToolResult('tu_1', 'Plan denied by user. Feedback: add more tests'),
    ])
    expect(out.get('tu_1')).toBe('revising')
  })

  it('marks dismissed from the dismiss denial', () => {
    const out = computePlanStatus([
      asstWithToolUse('ExitPlanMode', 'tu_1'),
      userToolResult(
        'tu_1',
        'Plan review dismissed by user — they will reply directly. Plan mode remains active.',
        true,
      ),
    ])
    expect(out.get('tu_1')).toBe('dismissed')
  })

  it('marks legacy stop / keep-planning denials as dismissed', () => {
    for (const text of [
      'User chose to keep planning. They said: needs more detail.',
      'Plan denied by user — stopping the turn.',
      'Denied by user',
      'PERMISSION DENIED — try again',
      "The user doesn't want to proceed with this tool use.",
    ]) {
      const out = computePlanStatus([
        asstWithToolUse('ExitPlanMode', 'tu_1'),
        userToolResult('tu_1', text),
      ])
      expect(out.get('tu_1')).toBe('dismissed')
    }
  })

  it('marks a generic non-error echo as approved', () => {
    const out = computePlanStatus([
      asstWithToolUse('ExitPlanMode', 'tu_1', '## Plan\n- step 1'),
      userToolResult('tu_1', '## Plan\n- step 1'),
    ])
    expect(out.get('tu_1')).toBe('approved')
  })

  it('does not scan approval prose for rejection words', () => {
    const raw =
      'User has approved your plan. You can now start coding.\n\n' +
      '## Approved Plan:\n# Plan Card refactor\n' +
      '- Keep dismissed as a terminal status.\n' +
      '- Preserve "denied by user" in denial messages.'
    const out = computePlanStatus([
      asstWithToolUse('ExitPlanMode', 'tu_1'),
      userToolResult('tu_1', raw),
    ])
    expect(out.get('tu_1')).toBe('approved')
  })

  it('handles content as an array of blocks', () => {
    const out = computePlanStatus([
      asstWithToolUse('ExitPlanMode', 'tu_1'),
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_1', content: [
              { type: 'text', text: 'Plan revision requested: split it' },
            ] },
          ],
        },
      },
    ])
    expect(out.get('tu_1')).toBe('revising')
  })

  it('does NOT treat EnterPlanMode as a plan proposal', () => {
    const out = computePlanStatus([asstWithToolUse('EnterPlanMode', 'tu_1')])
    expect(out.has('tu_1')).toBe(false)
  })

  it('tracks multiple plans in one transcript independently', () => {
    const out = computePlanStatus([
      asstWithToolUse('ExitPlanMode', 'tu_1'),
      userToolResult('tu_1', 'Plan revision requested: split it'),
      asstWithToolUse('ExitPlanMode', 'tu_2'),
      userToolResult('tu_2', '{"approved":true}'),
      asstWithToolUse('ExitPlanMode', 'tu_3'),
      // tu_3 still pending — no result yet.
    ])
    expect(out.get('tu_1')).toBe('revising')
    expect(out.get('tu_2')).toBe('approved')
    expect(out.get('tu_3')).toBe('pending')
  })

  it('ignores non-plan tool_use blocks', () => {
    const out = computePlanStatus([
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', name: 'Bash', tool_use_id: 'tu_1', input: { command: 'ls' } },
          ],
        },
      },
    ])
    expect(out.size).toBe(0)
  })
})
