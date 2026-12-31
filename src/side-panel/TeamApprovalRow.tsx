// One pending approval row on the Team page: renders the member/label header
// plus the inline controls for the request's kind (permission decision with
// session-scoped allow + deny feedback, question answers, or plan-review decision).
// The card owns the network calls; this component owns only per-row UI state
// (expanded form, feedback draft, plan-review feedback view).

import { useState } from 'react'
import type { PermissionRequest } from '../types'
import type { TFunction } from '../i18n/useT'
import { useT } from '../i18n/useT'
import { useLocalizedText } from '../i18n/localizedText'
import { PlanPreview, type PlanReviewAction } from '../components/PlanReviewDialog'
import {
  hasAlwaysAllowSuggestion,
  permissionRequestLabel,
} from '../../shared/permission-request'
import { skipAllAnswers, type QuestionAnswer } from '../utils/question-draft'
import {
  TeamApprovalQuestionForm,
  type InlineQuestionRequest,
} from './TeamApprovalQuestionForm'
import { TeamAvatar } from './team-page-parts'

type PlanReviewRequest = Extract<PermissionRequest, { kind: 'plan-review' }>

/** Request bodies accepted by POST /sessions/:id/permissions/:pid/decide.
 *  Normal allow omits persistForSession (server defaults it to false);
 *  "Allow for session" sends persistForSession: true; deny carries `message` only
 *  when the user typed feedback. */
export type PermissionDecisionBody =
  | { behavior: 'allow' }
  | { behavior: 'allow'; persistForSession: true }
  | { behavior: 'deny' }
  | { behavior: 'deny'; message: string }

export interface TeamApprovalRowProps {
  memberId: string
  memberName: string
  request: PermissionRequest
  disabled: boolean
  onDecide: (memberId: string, request: PermissionRequest, decision: PermissionDecisionBody) => void
  onAnswerQuestion: (memberId: string, request: PermissionRequest, answers: QuestionAnswer[]) => void
  onClarifyQuestion: (memberId: string, request: PermissionRequest, feedback: string) => void
  onReviewPlan: (
    memberId: string,
    request: PermissionRequest,
    action: PlanReviewAction,
    feedback?: string,
  ) => void
  onSelectSession?: (id: string) => void
}

function approvalKindLabel(t: TFunction<'chat'>, kind: PermissionRequest['kind']): string {
  switch (kind) {
    case 'permission':
      return t('team.approvalKind.permission')
    case 'question':
      return t('team.approvalKind.question')
    case 'plan-review':
      return t('team.approvalKind.planReview')
  }
}

export function TeamApprovalRow({
  memberId,
  memberName,
  request,
  disabled,
  onDecide,
  onAnswerQuestion,
  onClarifyQuestion,
  onReviewPlan,
  onSelectSession,
}: TeamApprovalRowProps) {
  const t = useT('chat')
  const tc = useT('transcript')
  const localize = useLocalizedText()
  const [denyFeedbackOpen, setDenyFeedbackOpen] = useState(false)
  const [denyFeedback, setDenyFeedback] = useState('')
  const [questionOpen, setQuestionOpen] = useState(false)
  const [planView, setPlanView] = useState<'review' | 'feedback'>('review')
  const [planFeedback, setPlanFeedback] = useState('')

  const label = permissionRequestLabel(request, localize)
  const permissionRequest = request.kind === 'permission' ? request : null
  const questionRequest: InlineQuestionRequest | null = request.kind === 'question' ? request : null
  const planRequest: PlanReviewRequest | null = request.kind === 'plan-review' ? request : null
  // Plugin-originated approvals reuse the question kind but carry an
  // `approval` block (and usually no questions). They have no option form to
  // render inline, so the row keeps the Open-member fallback.
  const inlineQuestion =
    questionRequest !== null &&
    questionRequest.approval === undefined &&
    (questionRequest.questions?.length ?? 0) > 0

  const decideDeny = () => {
    if (!permissionRequest) return
    const message = denyFeedback.trim()
    onDecide(memberId, permissionRequest, message ? { behavior: 'deny', message } : { behavior: 'deny' })
  }

  return (
    <li className="side-list-row team-approval-row">
      <div className="team-approval-main">
        <TeamAvatar name={memberName} size="sm" />
        <span className="team-approval-member">{memberName}</span>
        <span className="team-approval-label" title={label}>{label}</span>
        <span className="team-approval-kind">{approvalKindLabel(t, request.kind)}</span>
      </div>

      {planRequest && (
        <details className="team-approval-plan">
          <summary className="team-approval-plan-summary">{tc('plan.review')}</summary>
          <div className="team-approval-plan-body">
            <PlanPreview plan={planRequest.plan} />
          </div>
        </details>
      )}

      {permissionRequest && denyFeedbackOpen && (
        <input
          type="text"
          className="input team-approval-feedback-input"
          value={denyFeedback}
          onChange={(e) => setDenyFeedback(e.target.value)}
          placeholder={t('team.approvalDenyFeedbackPlaceholder')}
          aria-label={t('team.approvalDenyFeedbackPlaceholder')}
          disabled={disabled}
          // Enter must not accidentally deny — the explicit Deny button does.
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault()
          }}
        />
      )}

      <div className="team-approval-actions">
        {permissionRequest && (
          <>
            <button
              type="button"
              className="btn btn-sm"
              disabled={disabled}
              onClick={() => onDecide(memberId, permissionRequest, { behavior: 'allow' })}
            >
              {t('team.approvalAllow')}
            </button>
            {hasAlwaysAllowSuggestion(permissionRequest) && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={disabled}
                onClick={() => onDecide(memberId, permissionRequest, { behavior: 'allow', persistForSession: true })}
              >
                {t('team.approvalAllowSession')}
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              disabled={disabled}
              onClick={decideDeny}
            >
              {t('team.approvalDeny')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={disabled}
              aria-expanded={denyFeedbackOpen}
              onClick={() => setDenyFeedbackOpen((open) => !open)}
            >
              {t('team.approvalDenyFeedback')}
            </button>
          </>
        )}
        {inlineQuestion && questionRequest && (
          <button
            type="button"
            className="btn btn-sm"
            disabled={disabled}
            aria-expanded={questionOpen}
            onClick={() => setQuestionOpen((open) => !open)}
          >
            {t('team.approvalAnswer')}
          </button>
        )}
        {planRequest && planView === 'review' && (
          <>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={disabled}
              onClick={() => onReviewPlan(memberId, planRequest, 'approve')}
            >
              {tc('plan.dialog.approve')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={disabled}
              onClick={() => setPlanView('feedback')}
            >
              {tc('plan.dialog.requestChanges')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={disabled}
              onClick={() => onReviewPlan(memberId, planRequest, 'dismiss')}
              title={tc('plan.dialog.dismissHint')}
            >
              {tc('plan.dialog.dismiss')}
            </button>
          </>
        )}
        {onSelectSession && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => onSelectSession(memberId)}
          >
            {t('team.openMember', { name: memberName })}
          </button>
        )}
      </div>

      {planRequest && planView === 'feedback' && (
        <div className="team-approval-details">
          <div className="perm-feedback-title">{tc('plan.dialog.feedbackTitle')}</div>
          <textarea
            className="perm-feedback-input"
            placeholder={tc('plan.dialog.feedbackPlaceholder')}
            value={planFeedback}
            onChange={(e) => setPlanFeedback(e.target.value)}
            disabled={disabled}
            rows={2}
            aria-label={tc('plan.dialog.feedbackAria')}
            autoFocus
          />
          <div className="team-approval-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={disabled}
              onClick={() => onReviewPlan(memberId, planRequest, 'revise', planFeedback.trim())}
              title={tc('plan.dialog.sendHint')}
            >
              {tc('plan.dialog.send')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={disabled}
              onClick={() => setPlanView('review')}
            >
              {tc('dialog.back')}
            </button>
          </div>
        </div>
      )}

      {inlineQuestion && questionRequest && questionOpen && (
        <TeamApprovalQuestionForm
          request={questionRequest}
          disabled={disabled}
          onSubmit={(answers) => onAnswerQuestion(memberId, questionRequest, answers)}
          onClarify={(feedback) => onClarifyQuestion(memberId, questionRequest, feedback)}
          onSkipAll={() => onAnswerQuestion(memberId, questionRequest, skipAllAnswers(questionRequest.questions))}
        />
      )}
    </li>
  )
}
