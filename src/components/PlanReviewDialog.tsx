// Plan review dialog: the three-outcome review for a proposed plan.
//
// Deliberately separate from <PermissionDialog />. A plan review is not a
// permission: there is no "always allow", no mode picker, and no raw input.
// The three outcomes are:
//   - approve: accept the plan; the soft planning flag is cleared.
//   - revise:  send feedback; the model keeps planning in this same turn.
//   - dismiss: close the review and end the turn; planning stays on, so the
//              user's next message continues from the plan.

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PermissionRequest } from '../types'
import { Markdown } from './Markdown'
import { AnnotatablePlan, type PlanAnnotationSelection } from './PlanAnnotations'
import { PlanAnnotationPopover } from './PlanAnnotationPopover'
import type { AnchorAlign, AnchorRect } from './AnchoredPopover'
import {
  PLAN_REVIEW_ANNOTATIONS_MAX,
  PLAN_REVIEW_ANNOTATION_QUOTE_MAX,
  type PlanReviewAnnotation,
} from '../../shared/permission-request'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { useAutoHeightTransition } from '../hooks/useAutoHeightTransition'
import { measureCappedContentHeight } from '../utils/capped-height-measure'
import { useMergedRef } from '../utils/mergedRef'
import { Overlay } from './Overlay'
import { HoverHint } from './HoverHint'
import { IconClipboardList, IconMinus } from './icons/ToolIcons'
import { useT } from '../i18n/useT'
import {
  composePlanReviewFeedback,
  nextAnnotationSequence,
  normalizeAnnotationQuote,
  type PlanAnnotation,
  type PlanReviewDraft,
} from '../utils/plan-annotations'

export type PlanReviewRequest = Extract<PermissionRequest, { kind: 'plan-review' }>
export type PlanReviewAction = 'approve' | 'revise' | 'dismiss'

type AnnotationEditor =
  | { kind: 'new'; quote: string; blockIndex: number; anchor: AnchorRect; align: AnchorAlign }
  | { kind: 'edit'; id: string; anchor: AnchorRect; align: AnchorAlign }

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
  /** `annotations` (when any were written) are the persisted reviewer inline
   *  comments: the server records them on the session meta and, for approve,
   *  hands them to the model as notes. */
  onDecide: (action: PlanReviewAction, feedback?: string, annotations?: PlanReviewAnnotation[]) => void
  /** Hide the overlay so the user can read the transcript; the inline plan
   *  card provides a reopen affordance. */
  onMinimize?: () => void
  /** Draft annotations + overall feedback to seed from (Chat keeps them
   *  across minimize → reopen; the dialog unmounts when minimized). */
  initialDraft?: PlanReviewDraft
  /** Write-through for the draft live while the dialog is mounted. */
  onDraftChange?: (draft: PlanReviewDraft) => void
}

export const PlanReviewDialog = memo(function PlanReviewDialog({
  open = true,
  request,
  onDecide,
  onMinimize,
  initialDraft,
  onDraftChange,
}: Props) {
  const t = useT('transcript')
  const [busy, setBusy] = useState(false)
  const [view, setView] = useState<'review' | 'feedback'>('review')
  const [feedback, setFeedback] = useState(initialDraft?.feedback ?? '')
  const [annotations, setAnnotations] = useState<PlanAnnotation[]>(() => initialDraft?.annotations ?? [])
  // The open comment popover: a new draft anchored at a selection, or an edit
  // of a saved annotation anchored at its pin.
  const [editor, setEditor] = useState<AnnotationEditor | null>(null)
  // Restored drafts keep their ids across unmount, so resume past the highest.
  const nextAnnotationId = useRef(nextAnnotationSequence(initialDraft?.annotations ?? []))
  // Live anchor element for the popover (the pin button when editing; null
  // for a selection-anchored draft).
  const popoverTriggerRef = useRef<HTMLElement | null>(null)
  const onDraftChangeRef = useRef(onDraftChange)
  useLayoutEffect(() => {
    onDraftChangeRef.current = onDraftChange
  })
  useEffect(() => {
    onDraftChangeRef.current?.({ annotations, feedback })
  }, [annotations, feedback])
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

  const closeEditor = useCallback(() => {
    popoverTriggerRef.current = null
    setEditor(null)
  }, [])

  // The selection toolbar's Comment action: open a new draft popover at the
  // passage, or edit the existing annotation if the same passage was already
  // annotated.
  const beginAnnotation = useCallback((selection: PlanAnnotationSelection) => {
    if (selection.quote === '') return
    const quote = normalizeAnnotationQuote(selection.quote)
    const existing = annotations.find(
      (a) => a.blockIndex === selection.blockIndex && normalizeAnnotationQuote(a.quote) === quote,
    )
    popoverTriggerRef.current = null
    if (existing) {
      setEditor({ kind: 'edit', id: existing.id, anchor: selection.anchor, align: 'start' })
      return
    }
    // The server keeps at most PLAN_REVIEW_ANNOTATIONS_MAX per plan; stop
    // adding beyond the cap rather than silently dropping the extras later.
    if (annotations.length >= PLAN_REVIEW_ANNOTATIONS_MAX) return
    const stored = selection.quote.slice(0, PLAN_REVIEW_ANNOTATION_QUOTE_MAX)
    setEditor({ kind: 'new', quote: stored, blockIndex: selection.blockIndex, anchor: selection.anchor, align: 'start' })
  }, [annotations])

  // A pin click toggles its annotation's popover (the same trigger click is
  // exempt from the popover's outside-mousedown dismissal).
  const openPinAnnotation = useCallback((id: string, anchor: AnchorRect, trigger: HTMLElement) => {
    if (editor?.kind === 'edit' && editor.id === id) {
      popoverTriggerRef.current = null
      setEditor(null)
      return
    }
    popoverTriggerRef.current = trigger
    setEditor({ kind: 'edit', id, anchor, align: 'end' })
  }, [editor])

  const saveAnnotation = useCallback((comment: string) => {
    if (editor === null) return
    if (editor.kind === 'new') {
      nextAnnotationId.current += 1
      const created: PlanAnnotation = {
        id: `plan-annotation-${nextAnnotationId.current}`,
        blockIndex: editor.blockIndex,
        quote: editor.quote,
        comment,
      }
      setAnnotations((prev) => [...prev, created])
    } else {
      const editedId = editor.id
      setAnnotations((prev) => prev.map((a) => (a.id === editedId ? { ...a, comment } : a)))
    }
    popoverTriggerRef.current = null
    setEditor(null)
  }, [editor])

  const deleteAnnotation = useCallback(() => {
    if (editor?.kind !== 'edit') return
    const deletedId = editor.id
    setAnnotations((prev) => prev.filter((a) => a.id !== deletedId))
    popoverTriggerRef.current = null
    setEditor(null)
  }, [editor])

  const submit = (action: PlanReviewAction, text?: string) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    const persisted = annotations
      .map((a) => ({ blockIndex: a.blockIndex, quote: a.quote, comment: a.comment.trim() }))
      .filter((a) => a.comment !== '')
    const feedback = action === 'revise' ? composePlanReviewFeedback(annotations, text ?? '') : text
    if (persisted.length > 0) onDecide(action, feedback, persisted)
    else onDecide(action, feedback)
  }

  // Escape inside a text field (comment or overall feedback) must not
  // dismiss the review: the shared Escape stack swallows the key while
  // canCloseOnEscape is false, so the first Esc just stays in the field.
  const canCloseOnEscape = useCallback(() => {
    if (busyRef.current) return false
    const active = document.activeElement
    if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
      return active.closest('.perm-card') === null
    }
    return true
  }, [])

  // Esc closes the open comment popover first (its own floating surface
  // usually wins this; this is the guard when focus sits in the dialog body);
  // otherwise dismiss: end this turn and let the user reply directly.
  const handleEscape = () => {
    if (editor !== null) {
      closeEditor()
      return
    }
    submit('dismiss')
  }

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

  const editingAnnotation = editor?.kind === 'edit'
    ? (annotations.find((a) => a.id === editor.id) ?? null)
    : null

  return (
    <Overlay
      variant="perm"
      ariaLabel={t('plan.review')}
      open={open}
      onClose={handleEscape}
      backdropDismiss={false}
      escapeBehavior="custom"
      onEscape={handleEscape}
      canCloseOnEscape={canCloseOnEscape}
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
          <AnnotatablePlan
            plan={request.plan}
            annotations={annotations}
            onAnnotate={beginAnnotation}
            onOpenAnnotation={openPinAnnotation}
          />
        </div>
      </div>

      {editor !== null && (editor.kind === 'new' || editingAnnotation !== null) && (
        <PlanAnnotationPopover
          key={editor.kind === 'new' ? `new:${editor.blockIndex}:${editor.quote}` : `edit:${editor.id}`}
          quote={editor.kind === 'new' ? editor.quote : editingAnnotation!.quote}
          initialComment={editor.kind === 'new' ? '' : (editingAnnotation?.comment ?? '')}
          anchor={editor.anchor}
          triggerRef={popoverTriggerRef}
          align={editor.align}
          existing={editor.kind === 'edit'}
          disabled={busy}
          onSave={saveAnnotation}
          onCancel={closeEditor}
          onDelete={deleteAnnotation}
        />
      )}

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
                  onClick={() => submit('revise', feedback)}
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
