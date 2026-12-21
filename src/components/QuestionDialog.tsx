// Interactive dialog for the SDK's AskUserQuestion tool.
//
// Rendered by <Chat /> when a session has a pending PermissionRequest of
// kind 'question'. Mirrors PermissionDialog's in-panel overlay style so
// one panel can prompt while the other two stay interactive.
//
// The tool's input has a `questions: QuestionSpec[]` array. Each question
// is either single- or multi-select. The user can also skip any question,
// which is reported back to the model as `answer: null`.
//
// We submit an answers array aligned positionally with the questions. The
// server's canUseTool interceptor resolves the SDK's deny branch with a
// JSON payload containing these answers — the model reads it as the tool
// result. See server/session-manager.ts `answerQuestion` for the wire
// format.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PermissionRequest } from '../types'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useMergedRef } from '../utils/mergedRef'
import { useQuestionDraft } from '../hooks/useQuestionDraft'
import type { QuestionDraft } from '../utils/question-draft'
import { Overlay } from './Overlay'
import { QuestionBlock } from './QuestionBlock'
import {
  IconAlertTriangle,
  IconMessageCircle,
  IconMinus,
  IconMonitor,
  IconShield,
} from './icons/ToolIcons'
import { useT } from '../i18n/useT'
import { useLocalizedText } from '../i18n/localizedText'
import { APPROVAL_ANSWER, type ApprovalAnswer } from '../../shared/permission-request'

/** Narrowed to the question variant of the union. */
type QuestionRequest = Extract<PermissionRequest, { kind: 'question' }>

/** In-progress answer state for one question dialog. Lifted out of the
 *  component so Chat can persist it across minimize/re-open (the dialog
 *  unmounts when minimized, so its local state would otherwise be lost). */
export type { QuestionDraft }

interface Props {
  open?: boolean
  request: QuestionRequest
  /** Array of per-question answers. Indices align with `request.questions`.
   *  Single-select answers are a label string; multi-select are string[];
   *  null means the user explicitly skipped. */
  onSubmit: (answers: Array<string | string[] | null>) => void
  onClarify: (feedback: string) => void
  /** Cancelling skips all questions (each becomes null). Lets the model
   *  continue with no guidance rather than blocking forever. */
  onSkipAll: () => void
  /** Hide the dialog without resolving the request. The question stays
   *  pending; the inline message card can re-open it later. */
  onMinimize: () => void
  /** Restore previously-entered answers (from a prior minimize). When
   *  undefined the dialog starts blank. */
  initialDraft?: QuestionDraft
  /** Fired on every answer change so Chat can persist the draft for
   *  restore-after-minimize. */
  onDraftChange?: (draft: QuestionDraft) => void
}

export function QuestionDialog({ open = true, request, onSubmit, onClarify, onSkipAll, onMinimize, initialDraft, onDraftChange }: Props) {
  const t = useT('transcript')
  const localize = useLocalizedText()
  // Plugin-originated approvals reuse this dialog's overlay shell but render a
  // dedicated decision layout (no question options, no free text, no minimize:
  // there is no inline tool card to reopen a minimized approval from).
  const approval = request.approval
  const isApproval = approval !== undefined
  const approvalTitle = approval ? localize(approval.title) ?? '' : ''
  const approvalDetail = approval ? localize(approval.detail) : undefined
  const approvalWarning = approval ? localize(approval.warning) : undefined
  const subjectIcon = approval?.subject?.icon
  // A data URL can pass shape validation yet fail to decode; fall back to the
  // generic glyph instead of showing a broken image.
  const [failedIcon, setFailedIcon] = useState<string | null>(null)
  // Map question index → chosen label (or array for multi-select).
  // `null` means the user hasn't chosen anything for this question yet —
  // treated as "skip" on submit.
  const { draft, setSingle, toggleMulti, toggleOther, setOtherText, hasAnyAnswer } =
    useQuestionDraft(request.questions, initialDraft)
  const { choices, otherActive, otherTexts } = draft
  // `busy` guards against a double-submit in the one-frame window between
  // the click and the parent unmounting this dialog (it optimistically
  // drops the request from the pending queue on submit).
  const [busy, setBusy] = useState(false)
  const [clarifying, setClarifying] = useState(false)
  const [feedback, setFeedback] = useState('')
  const feedbackRef = useRef<HTMLTextAreaElement>(null)
  // One persistent scroll body whose content swaps between the questions list
  // and the clarification textarea (a single box keeps the height tween's start
  // point across the swap). Same overlay scrollbar every other dialog uses;
  // without it the body shows the native 10px scrollbar instead of the floating
  // thumb.
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const bodyRef = useRef<HTMLDivElement>(null)
  const bodyContentRef = useRef<HTMLDivElement>(null)
  const bodyRefMerged = useMergedRef(bodyRef, setBodyOs)

  // Persist the in-progress draft upward (keyed by request id in Chat) so
  // minimizing then re-opening restores the user's selections. Keep the
  // callback in a ref so this effect depends only on the answer state.
  const onDraftChangeRef = useRef(onDraftChange)
  useLayoutEffect(() => {
    onDraftChangeRef.current = onDraftChange
  })
  useEffect(() => {
    onDraftChangeRef.current?.({ choices, otherActive, otherTexts })
  }, [choices, otherActive, otherTexts])

  const submit = useCallback(() => {
    if (!open || busy) return
    setBusy(true)
    onSubmit(choices)
  }, [busy, choices, onSubmit, open])

  const decideApproval = useCallback((answer: ApprovalAnswer) => {
    if (!open || busy) return
    setBusy(true)
    onSubmit([answer])
  }, [busy, onSubmit, open])

  const clarify = useCallback(() => {
    const text = feedback.trim()
    if (!open || busy || !text) return
    setBusy(true)
    onClarify(text)
  }, [busy, feedback, onClarify, open])

  const cancel = useCallback(() => {
    if (!open || busy) return
    if (clarifying) {
      setClarifying(false)
      setFeedback('')
      return
    }
    setBusy(true)
    onSkipAll()
  }, [busy, clarifying, onSkipAll, open])

  const enterClarification = useCallback(() => {
    if (busy) return
    setClarifying(true)
    requestAnimationFrame(() => feedbackRef.current?.focus())
  }, [busy])

  // Escape cancels/skips — routed through the Overlay (escapeBehavior=
  // "custom" → onEscape=cancel, gated by canCloseOnEscape while busy) so it
  // never falls through to the global handler that would interrupt the
  // session instead. In clarifying mode Esc just backs out to the questions.

  // The body swaps between the questions list and the clarification textarea,
  // and each "Other" free-text input mounts a row; tween the height instead of
  // jumping. The measure caps at the .perm-card ceiling (pin-independent); the
  // observer watches the content-sized wrapper (option-preview markdown settles
  // async). The key captures the clarifying swap and which Other inputs are open.
  const measureBodyHeight = useCallback(() => {
    const body = bodyRef.current
    const content = bodyContentRef.current
    const card = body?.closest('.perm-card') as HTMLElement | null
    if (!body || !content || !card) return null
    return measureCappedContentHeight(body, content, card)
  }, [])
  useAutoHeightTransition(
    bodyRef,
    isApproval
      ? `${request.id}|approval`
      : `${request.id}|${clarifying}|${otherActive.join(',')}|${(request.questions ?? []).length}`,
    { measureTargetHeight: measureBodyHeight, observe: bodyContentRef },
  )

  return (
    <Overlay
      variant="perm"
      ariaLabel={isApproval ? t('question.approval.dialogLabel') : t('question.answer')}
      open={open}
      onClose={cancel}
      backdropDismiss={false}
      escapeBehavior="custom"
      onEscape={cancel}
      canCloseOnEscape={() => !busy}
      focusEscapeSelector=".chat-panel"
      trapRefTarget="backdrop"
    >
      <div className="modal-header">
        <h3 className="u-flex u-items-center u-gap-2-5">
          <span aria-hidden className="u-inline-flex">
            {isApproval ? <IconShield size={16} /> : <IconMessageCircle size={16} />}
          </span>
          {isApproval ? t('question.approval.heading') : t('question.answer')}
        </h3>
        {!isApproval && request.origin !== 'plugin' && (
          <button
            type="button"
            className="btn-icon"
            onClick={onMinimize}
            disabled={busy}
            aria-label={t('dialog.minimize')}
            title={t('question.dialog.minimizeHint')}
          >
            <IconMinus size={14} />
          </button>
        )}
      </div>

      <div className="modal-section question-body" ref={bodyRefMerged}>
        <div className="question-body-content" ref={bodyContentRef} role="presentation">
          {isApproval ? (
            <div className="approval-block">
              <div className="question-text">{approvalTitle}</div>
              {approval.subject && (
                <div className="approval-subject">
                  {subjectIcon !== undefined && failedIcon !== subjectIcon ? (
                    <img
                      className="approval-subject-icon"
                      src={subjectIcon}
                      alt=""
                      width={32}
                      height={32}
                      draggable={false}
                      onError={() => setFailedIcon(subjectIcon)}
                    />
                  ) : (
                    <span className="approval-subject-fallback" aria-hidden>
                      <IconMonitor size={20} />
                    </span>
                  )}
                  <span className="approval-subject-text">
                    <span className="approval-subject-name">{approval.subject.name}</span>
                    {approval.subject.detail && (
                      <span className="approval-subject-detail">{approval.subject.detail}</span>
                    )}
                  </span>
                </div>
              )}
              {approvalDetail && <p className="approval-detail">{approvalDetail}</p>}
              {approvalWarning && (
                <div className="approval-warning" role="note">
                  <span className="approval-warning-icon" aria-hidden>
                    <IconAlertTriangle size={16} />
                  </span>
                  <span>{approvalWarning}</span>
                </div>
              )}
            </div>
          ) : clarifying ? (
            <>
              <label className="hint" htmlFor="question-clarification">{t('question.dialog.clarifyLabel')}</label>
              <textarea
                ref={feedbackRef}
                id="question-clarification"
                className="textarea question-clarify-input"
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                placeholder={t('question.dialog.clarifyPlaceholder')}
                maxLength={4000}
                rows={5}
                disabled={busy}
              />
            </>
          ) : (
            (request.questions ?? []).map((q, qIdx) => (
              <QuestionBlock
                key={qIdx}
                index={qIdx}
                question={q}
                value={choices[qIdx]}
                onSingle={(label) => setSingle(qIdx, label)}
                onMulti={(label) => toggleMulti(qIdx, label)}
                otherActive={otherActive[qIdx]}
                otherText={otherTexts[qIdx]}
                onOtherToggle={() => toggleOther(qIdx)}
                onOtherTextChange={(text) => setOtherText(qIdx, text)}
              />
            ))
          )}
        </div>
      </div>

      {isApproval ? (
        <div className="modal-footer u-col u-items-stretch u-gap-2">
          <span className="hint u-text-center">
            {approval.remember ? t('question.approval.rememberHint') : t('question.approval.sessionHint')}
          </span>
          <div className="question-actions decision-actions">
            <button
              className="btn btn-primary"
              onClick={() => decideApproval(APPROVAL_ANSWER.allowSession)}
              disabled={busy}
            >
              {t('question.approval.allowSession')}
            </button>
            <button className="btn" onClick={() => decideApproval(APPROVAL_ANSWER.deny)} disabled={busy}>
              {t('question.approval.deny')}
            </button>
          </div>
          {approval.remember && (
            <div className="question-actions decision-actions">
              <button
                className="btn"
                onClick={() => decideApproval(APPROVAL_ANSWER.allowAlways)}
                disabled={busy}
              >
                {t('question.approval.allowAlways')}
              </button>
              <button
                className="btn"
                onClick={() => decideApproval(APPROVAL_ANSWER.denyAlways)}
                disabled={busy}
              >
                {t('question.approval.denyAlways')}
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="modal-footer u-col u-items-stretch u-gap-2">
          <span className="hint u-text-center">
            {clarifying ? t('question.dialog.clarifyHint') : t('question.dialog.answersHint')}
          </span>
          <div className="question-actions decision-actions">
            <button
              className="btn btn-primary"
              onClick={clarifying ? clarify : submit}
              disabled={busy || (clarifying ? !feedback.trim() : !hasAnyAnswer)}
            >
              {clarifying ? t('question.dialog.sendClarification') : t('question.dialog.sendAnswers')}
            </button>
            {!clarifying && (
              <button className="btn" onClick={enterClarification} disabled={busy}>
                {t('question.dialog.chatAbout')}
              </button>
            )}
            <button
              className="btn"
              onClick={cancel}
              disabled={busy}
              title={clarifying ? t('question.dialog.backHint') : t('question.dialog.skipAllHint')}
            >
              {clarifying ? t('dialog.back') : t('question.dialog.skipAll')}
            </button>
          </div>
        </div>
      )}
    </Overlay>
  )
}
