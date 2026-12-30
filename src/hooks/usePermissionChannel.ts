// Tool-permission state for one Chat session.
//
// This hook does NOT open its own connection — permission events are
// multiplexed onto the WebSocket hub (see src/hooks/useWsHub.ts). The
// caller routes `permission_request` / `permission_resolved` frames into
// `onRequest()` / `onResolved()`. A one-shot REST call seeds the initial
// pending list, covering the race where a request was broadcast before
// the WebSocket subscription opened.
//
// Session isolation and recovery-race protection are handled by the
// shared core (usePendingRequestChannel). This file is a thin wrapper
// that maps domain-specific decide / answerQuestion / clarifyQuestion
// methods onto the core's generic `submit`.

import { useCallback, useMemo } from 'react'

import { useT } from '../i18n/useT'
import { usePendingRequestChannel } from './usePendingRequestChannel'
import type { PermissionRequest, PermissionResolved } from '../types'
import type { PlanReviewAnnotation } from '../../shared/permission-request'

export type PermissionDecision =
  | { behavior: 'allow'; persistForSession: boolean }
  // `interrupt` defaults to false (model re-plans). `interrupt: true` aborts
  // the whole turn — used by the plan review's dismiss action.
  | { behavior: 'deny'; message?: string; interrupt?: boolean }

/** The three plan-review outcomes. Deliberately carries no permission mode:
 *  approving a plan leaves the execution permissions untouched. `annotations`
 *  are the reviewer's inline comments (persisted on the session meta and, on
 *  approve, delivered to the model as notes). */
export interface PlanReviewDecision {
  action: 'approve' | 'revise' | 'dismiss'
  feedback?: string
  annotations?: PlanReviewAnnotation[]
}

export type QuestionAnswer = string | string[] | null

export interface UsePermissionChannel {
  pending: PermissionRequest[]
  error: string | null
  decide: (pid: string, decision: PermissionDecision) => Promise<void>
  /** Settle a plan review (approve / revise with optional feedback / dismiss). */
  reviewPlan: (pid: string, decision: PlanReviewDecision) => Promise<void>
  /** Submit answers for a pending AskUserQuestion. Answers align
   *  positionally with the pending request's `questions`. */
  answerQuestion: (pid: string, answers: QuestionAnswer[]) => Promise<void>
  clarifyQuestion: (pid: string, feedback: string) => Promise<void>
  /** Push a permission_request event into the local state. */
  onRequest: (req: PermissionRequest) => void
  /** Push a permission_resolved event into the local state. */
  onResolved: (res: PermissionResolved) => void
  reset: () => void
  clearError: () => void
}

export function usePermissionChannel(sessionId: string): UsePermissionChannel {
  const tRuntime = useT('runtime')
  const channel = usePendingRequestChannel<PermissionRequest, PermissionResolved>(
    sessionId,
    'permissions',
  )
  // `submit` is stable across pending/error changes (it only depends on
  // sessionId/resource inside the core), so the three action callbacks below
  // preserve the same identity semantics as the old optimisticPost-based
  // implementation: they change only when sessionId changes.
  const { submit } = channel

  const decide = useCallback(
    (pid: string, decision: PermissionDecision) =>
      submit(pid, 'decide', decision, tRuntime('permission.decisionFailed')),
    [submit, tRuntime],
  )

  const answerQuestion = useCallback(
    (pid: string, answers: QuestionAnswer[]) =>
      submit(pid, 'answer-question', { answers }, tRuntime('permission.answerFailed')),
    [submit, tRuntime],
  )

  const clarifyQuestion = useCallback(
    (pid: string, feedback: string) =>
      submit(pid, 'clarify-question', { feedback }, tRuntime('permission.clarifyFailed')),
    [submit, tRuntime],
  )

  const reviewPlan = useCallback(
    (pid: string, decision: PlanReviewDecision) =>
      submit(pid, 'plan-review', decision, tRuntime('permission.planReviewFailed')),
    [submit, tRuntime],
  )

  return useMemo(
    () => ({
      pending: channel.pending,
      error: channel.error,
      decide,
      reviewPlan,
      answerQuestion,
      clarifyQuestion,
      onRequest: channel.onRequest,
      onResolved: channel.onResolved,
      reset: channel.reset,
      clearError: channel.clearError,
    }),
    [
      channel.pending,
      channel.error,
      decide,
      reviewPlan,
      answerQuestion,
      clarifyQuestion,
      channel.onRequest,
      channel.onResolved,
      channel.reset,
      channel.clearError,
    ],
  )
}
