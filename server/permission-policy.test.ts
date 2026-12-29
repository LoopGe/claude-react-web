import { describe, expect, it } from 'vitest'
import {
  SAFE_AUTO_TOOLS,
  approvalDecisionSummary,
  approvalResult,
  isPluginApprovalPending,
  isReadOnlyAutoApprovedTool,
  validateSubmitPlanInput,
} from './permission-policy.js'
import { APPROVAL_ANSWER, type PermissionApproval } from '../shared/permission-request.js'
import type { PendingPermission } from './session-types.js'

describe('permission policy helpers', () => {
  it('classifies read-only and safe-auto tools by name', () => {
    expect(isReadOnlyAutoApprovedTool('Read')).toBe(true)
    expect(isReadOnlyAutoApprovedTool('StructuredOutput')).toBe(true)
    expect(isReadOnlyAutoApprovedTool('WebFetch')).toBe(false)
    expect(isReadOnlyAutoApprovedTool('Bash')).toBe(false)
    expect(SAFE_AUTO_TOOLS.has('TaskList')).toBe(true)
    expect(SAFE_AUTO_TOOLS.has('team_remove_member')).toBe(false)
    expect(SAFE_AUTO_TOOLS.has('team_wait')).toBe(true)
  })

  it('decodes plugin approval answers with fail-closed cancellation', () => {
    const approval = { remember: true } as PermissionApproval
    const noRemember = { remember: false } as PermissionApproval
    expect(approvalResult(approval, [APPROVAL_ANSWER.allowSession])).toEqual({ outcome: 'approved', remember: false })
    expect(approvalResult(approval, [APPROVAL_ANSWER.deny])).toEqual({ outcome: 'denied', remember: false })
    expect(approvalResult(approval, [APPROVAL_ANSWER.allowAlways])).toEqual({ outcome: 'approved', remember: true })
    expect(approvalResult(approval, [APPROVAL_ANSWER.denyAlways])).toEqual({ outcome: 'denied', remember: true })
    expect(approvalResult(noRemember, [APPROVAL_ANSWER.allowAlways])).toEqual({ outcome: 'cancelled' })
    expect(approvalResult(approval, [APPROVAL_ANSWER.allowSession, APPROVAL_ANSWER.deny])).toEqual({ outcome: 'cancelled' })
    expect(approvalResult(approval, ['free text'])).toEqual({ outcome: 'cancelled' })
  })

  it('summarizes plugin approval decisions with persisted-bit parity', () => {
    expect(approvalDecisionSummary({ outcome: 'approved', remember: false }))
      .toEqual({ behavior: 'allow', persisted: false, message: 'approval granted' })
    expect(approvalDecisionSummary({ outcome: 'denied', remember: true }))
      .toEqual({ behavior: 'deny', persisted: true, message: 'approval denied' })
    expect(approvalDecisionSummary({ outcome: 'cancelled' }))
      .toEqual({ behavior: 'deny', persisted: false, message: 'approval cancelled' })
  })

  it('identifies only plugin-origin question pendings as plugin approvals', () => {
    expect(isPluginApprovalPending({ kind: 'question', origin: 'plugin' } as PendingPermission)).toBe(true)
    expect(isPluginApprovalPending({ kind: 'question' } as PendingPermission)).toBe(false)
    expect(isPluginApprovalPending({ kind: 'permission' } as PendingPermission)).toBe(false)
  })

  it('validates SubmitPlan input without altering accepted text', () => {
    expect(validateSubmitPlanInput(undefined)).toEqual({ ok: false, message: 'SubmitPlan requires a non-empty markdown plan.' })
    expect(validateSubmitPlanInput('   ')).toEqual({ ok: false, message: 'SubmitPlan requires a non-empty markdown plan.' })
    expect(validateSubmitPlanInput('## no h1'))
      .toEqual({ ok: false, message: 'SubmitPlan requires a markdown plan starting with a "#" heading.' })
    expect(validateSubmitPlanInput('# Plan\n\n  keep spacing  ')).toEqual({ ok: true, plan: '# Plan\n\n  keep spacing  ' })
  })
})
