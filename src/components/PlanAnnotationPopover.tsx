// Floating comment popovers for plan-review annotations.
//
// PlanAnnotationPopover (editable) opens anchored to the selected passage (new
// annotation) or to a numbered pin in the review dialog (edit/delete):
// quote, auto-focused textarea, Cancel / Save, Delete when editing.
// PlanAnnotationViewPopover (read-only) opens from the transcript PlanCard's
// pins: quote + saved comment + Close.
//
// Both share the AnchoredPopover shell: `position: fixed` portal, viewport
// clamping, re-measure on scroll/resize, Escape + outside-mousedown dismissal
// through the floating-surface registry, and an in-dialog right-aligned
// placement for gutter pins (`align="end"`).

import { memo, useEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { AnchoredPopover, type AnchorAlign, type AnchorRect } from './AnchoredPopover'
import { PLAN_REVIEW_ANNOTATION_COMMENT_MAX } from '../../shared/permission-request'
import { useT } from '../i18n/useT'
import { truncate } from '../utils/text'
import { normalizeAnnotationQuote } from '../utils/plan-annotations'

interface FrameProps {
  quote: string
  anchor: AnchorRect
  triggerRef: RefObject<HTMLElement | null>
  align: AnchorAlign
  onClose: () => void
  children: ReactNode
  actions: ReactNode
}

/** Shared popover frame: anchored shell + quote block + action row. */
function AnnotationPopoverFrame({ quote, anchor, triggerRef, align, onClose, children, actions }: FrameProps) {
  const t = useT('transcript')
  const flatQuote = normalizeAnnotationQuote(quote)
  return (
    <AnchoredPopover
      className="plan-annotation-popover"
      ariaLabel={t('plan.annotate.popoverAria')}
      anchor={anchor}
      triggerRef={triggerRef}
      placement="below"
      align={align}
      onClose={onClose}
    >
      <blockquote className="plan-annotation-popover-quote" title={flatQuote}>
        {flatQuote}
      </blockquote>
      {children}
      <div className="plan-annotation-popover-actions">{actions}</div>
    </AnchoredPopover>
  )
}

interface EditProps {
  /** The passage this comment is pinned to. */
  quote: string
  /** Existing comment when editing; empty for a new annotation. */
  initialComment: string
  /** Fallback anchor rect captured at open time (the live trigger wins when
   *  `triggerRef` points at an element). */
  anchor: AnchorRect
  /** Live anchor element: the pin button when editing; null for a selection
   *  anchor. */
  triggerRef: RefObject<HTMLElement | null>
  /** Cross-axis alignment against the anchor: 'start' for a selection (grow
   *  right from the passage), 'end' for a gutter pin (grow left so the box
   *  stays inside the dialog). */
  align?: AnchorAlign
  /** Editing an existing annotation → show Delete. */
  existing: boolean
  disabled?: boolean
  onSave: (comment: string) => void
  onCancel: () => void
  onDelete?: () => void
}

export const PlanAnnotationPopover = memo(function PlanAnnotationPopover({
  quote,
  initialComment,
  anchor,
  triggerRef,
  align = 'start',
  existing,
  disabled,
  onSave,
  onCancel,
  onDelete,
}: EditProps) {
  const t = useT('transcript')
  const [comment, setComment] = useState(initialComment)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // Focus the comment field once the anchored popover is measured and
  // visible: AnchoredPopover renders `visibility: hidden` until its first
  // position pass (a layout effect), and an element that is hidden cannot
  // take focus — so a same-commit focus() would silently no-op and leave
  // focus on the dialog backdrop. Retry across a few frames until it sticks.
  useEffect(() => {
    let raf = 0
    let tries = 0
    const attempt = () => {
      const input = inputRef.current
      if (input === null) return
      input.focus()
      if (document.activeElement === input) {
        const end = input.value.length
        input.setSelectionRange(end, end)
        return
      }
      if (tries++ < 10 && typeof requestAnimationFrame === 'function') {
        raf = requestAnimationFrame(attempt)
      }
    }
    attempt()
    return () => cancelAnimationFrame(raf)
  }, [])

  const shortQuote = truncate(normalizeAnnotationQuote(quote), 60)
  const trimmed = comment.trim()
  const canSave = trimmed !== '' && !disabled
  const save = () => {
    if (canSave) onSave(trimmed)
  }

  return (
    <AnnotationPopoverFrame
      quote={quote}
      anchor={anchor}
      triggerRef={triggerRef}
      align={align}
      onClose={onCancel}
      actions={(
        <>
          {existing && (
            <button
              type="button"
              className="btn plan-annotation-popover-delete"
              onClick={onDelete}
              disabled={disabled}
            >
              {t('action.delete')}
            </button>
          )}
          <span className="plan-annotation-popover-spacer" />
          <button type="button" className="btn" onClick={onCancel} disabled={disabled}>
            {t('action.cancel')}
          </button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={!canSave}>
            {t('action.save')}
          </button>
        </>
      )}
    >
      <textarea
        ref={inputRef}
        className="perm-feedback-input plan-annotation-input"
        value={comment}
        placeholder={t('plan.annotate.commentPlaceholder')}
        aria-label={t('plan.annotate.commentAria', { quote: shortQuote })}
        rows={3}
        maxLength={PLAN_REVIEW_ANNOTATION_COMMENT_MAX}
        disabled={disabled}
        onChange={(e) => setComment(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            save()
          }
        }}
      />
    </AnnotationPopoverFrame>
  )
})

interface ViewProps {
  quote: string
  comment: string
  anchor: AnchorRect
  triggerRef: RefObject<HTMLElement | null>
  onClose: () => void
}

/** Read-only view of a persisted annotation, opened from the transcript plan
 *  card's numbered pins (clicking a pin toggles it). */
export const PlanAnnotationViewPopover = memo(function PlanAnnotationViewPopover({
  quote,
  comment,
  anchor,
  triggerRef,
  onClose,
}: ViewProps) {
  const t = useT('transcript')
  return (
    <AnnotationPopoverFrame
      quote={quote}
      anchor={anchor}
      triggerRef={triggerRef}
      align="end"
      onClose={onClose}
      actions={(
        <>
          <span className="plan-annotation-popover-spacer" />
          <button type="button" className="btn" onClick={onClose}>
            {t('action.close')}
          </button>
        </>
      )}
    >
      <p className="plan-annotation-popover-comment">{comment}</p>
    </AnnotationPopoverFrame>
  )
})
