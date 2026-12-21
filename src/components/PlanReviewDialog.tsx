// Plan review dialog: the three-outcome review for a proposed plan.
//
// Deliberately separate from <PermissionDialog />. A plan review is not a
// permission: there is no "always allow", no mode picker, and no raw input.
// The three outcomes are:
//   - approve: accept the plan; the soft planning flag is cleared.
//   - revise:  send feedback; the model keeps planning in this same turn.
//   - dismiss: close the review and end the turn; planning stays on, so the
//              user's next message continues from the plan.

import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { PermissionRequest } from '../types'
import { Markdown } from './Markdown'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useMergedRef } from '../utils/mergedRef'
import { Overlay } from './Overlay'
import { HoverHint } from './HoverHint'
import { IconClipboardList, IconMinus } from './icons/ToolIcons'
import { useT } from '../i18n/useT'

export type PlanReviewRequest = Extract<PermissionRequest, { kind: 'plan-review' }>
export type PlanReviewAction = 'approve' | 'revise' | 'dismiss'

/** Plan markdown body, shared by the review dialog and the Team approvals
 *  card's inline plan-review row. */
export function PlanPreview({ plan }: { plan: string }) {
  return (
    <div className="perm-plan-content">
      <div className="plan-card-body">
        <Markdown text={plan} />
      </div>
    </div>
  )
}

interface Props {
  open?: boolean
  request: PlanReviewRequest
  onDecide: (action: PlanReviewAction, feedback?: string) => void
  /** Hide the overlay so the user can read the transcript; the inline plan
   *  card provides a reopen affordance. */
  onMinimize?: () => void
}

export const PlanReviewDialog = memo(function PlanReviewDialog({ open = true, request, onDecide, onMinimize }: Props) {
  const t = useT('transcript')
  const [busy, setBusy] = useState(false)
  const [view, setView] = useState<'review' | 'feedback'>('review')
  const [feedback, setFeedback] = useState('')
  const busyRef = useRef(false)
  const feedbackRef = useRef<HTMLTextAreaElement>(null)
  const requestChangesRef = useRef<HTMLButtonElement>(null)
  const previousView = useRef<'review' | 'feedback'>('review')
  const setModalSectionOs = useOverlayScrollbar({ autoHide: 'leave' })
  const sectionRef = useRef<HTMLDivElement>(null)
  const sectionContentRef = useRef<HTMLDivElement>(null)
  const sectionRefMerged = useMergedRef(sectionRef, setModalSectionOs)

  useEffect(() => {
    if (view === 'feedback') feedbackRef.current?.focus()
    else if (previousView.current === 'feedback') requestChangesRef.current?.focus()
    previousView.current = view
  }, [view])

  const submit = (action: PlanReviewAction, text?: string) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    onDecide(action, text)
  }

  // Esc = dismiss: end this turn and let the user reply directly. Planning
  // stays on, so this is NOT a denial of the plan itself.
  const handleEscape = () => submit('dismiss')

  const measureSectionHeight = useCallback(() => {
    const section = sectionRef.current
    const content = sectionContentRef.current
    const card = section?.closest('.perm-card') as HTMLElement | null
    if (!section || !content || !card) return null
    return measureCappedContentHeight(section, content, card)
  }, [])
  useAutoHeightTransition(
    sectionRef,
    `${request.id}|${view}|${request.plan.length}`,
    { measureTargetHeight: measureSectionHeight, observe: sectionContentRef },
  )

  return (
    <Overlay
      variant="perm"
      ariaLabel={t('plan.review')}
      open={open}
      onClose={handleEscape}
      backdropDismiss={false}
      escapeBehavior="custom"
      onEscape={handleEscape}
      canCloseOnEscape={() => !busyRef.current}
      focusEscapeSelector=".chat-panel"
      trapRefTarget="backdrop"
      cardClassName="perm-card-plan"
    >
      <div className="modal-header">
        <h3 className="u-flex u-items-center u-gap-2-5">
          <span aria-hidden className="u-inline-flex"><IconClipboardList size={16} /></span>
          {t('plan.review')}
        </h3>
        {onMinimize && (
          <button
            className="btn-icon"
            aria-label={t('dialog.minimize')}
            disabled={busy}
            onClick={onMinimize}
          >
            <IconMinus size={14} />
          </button>
        )}
      </div>

      <div className="modal-section" ref={sectionRefMerged}>
        <div className="modal-section-content" ref={sectionContentRef} role="presentation">
          <PlanPreview plan={request.plan} />
        </div>
      </div>

      <div className="modal-footer u-col u-items-stretch u-gap-2">
        {view === 'review' ? (
          <>
            <span className="hint u-text-center">
              {t('plan.dialog.approveHint')}
            </span>
            <div className="perm-plan-actions decision-actions">
              <button
                className="btn btn-primary u-grow"
                onClick={() => submit('approve')}
                disabled={busy}
              >
                {t('plan.dialog.approve')}
              </button>
              <button
                ref={requestChangesRef}
                className="btn u-grow"
                onClick={() => setView('feedback')}
                disabled={busy}
              >
                {t('plan.dialog.requestChanges')}
              </button>
              <HoverHint label={t('plan.dialog.dismissHint')} side="top">
                <button
                  className="btn"
                  onClick={() => submit('dismiss')}
                  disabled={busy}
                >
                  {t('plan.dialog.dismiss')}
                </button>
              </HoverHint>
            </div>
          </>
        ) : (
          <>
            <div className="perm-feedback-title">{t('plan.dialog.feedbackTitle')}</div>
            <textarea
              ref={feedbackRef}
              className="perm-feedback-input"
              placeholder={t('plan.dialog.feedbackPlaceholder')}
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              disabled={busy}
              rows={2}
              aria-label={t('plan.dialog.feedbackAria')}
            />
            <div className="u-flex u-gap-2">
              <HoverHint
                label={t('plan.dialog.sendHint')}
                side="top"
              >
                <button
                  className="btn btn-primary u-grow"
                  onClick={() => submit('revise', feedback.trim())}
                  disabled={busy}
                >
                  {t('plan.dialog.send')}
                </button>
              </HoverHint>
              <button className="btn" onClick={() => setView('review')} disabled={busy}>
                {t('dialog.back')}
              </button>
            </div>
          </>
        )}
      </div>
    </Overlay>
  )
})
