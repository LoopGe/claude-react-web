// Floating comment popover for plan-review annotations.
//
// Opens anchored to the selected passage (new annotation) or to the numbered
// pin in the plan's right gutter (existing annotation), via the shared
// AnchoredPopover shell: `position: fixed` portal, viewport clamping,
// re-measure on scroll/resize, Escape + outside-mousedown dismissal through
// the floating-surface registry.
//
// Save requires a non-empty comment; editing also offers Delete. The parent
// (PlanReviewDialog) owns the annotation list and the draft persistence.

import { memo, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { AnchoredPopover, type AnchorAlign, type AnchorRect } from './AnchoredPopover'
import { useT } from '../i18n/useT'
import { truncate } from '../utils/text'
import { normalizeAnnotationQuote } from '../utils/plan-annotations'

interface Props {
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
}: Props) {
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

  const flatQuote = normalizeAnnotationQuote(quote)
  const shortQuote = truncate(flatQuote, 60)
  const trimmed = comment.trim()
  const canSave = trimmed !== '' && !disabled
  const save = () => {
    if (canSave) onSave(trimmed)
  }

  return (
    <AnchoredPopover
      className="plan-annotation-popover"
      ariaLabel={t('plan.annotate.popoverAria')}
      anchor={anchor}
      triggerRef={triggerRef}
      placement="below"
      align={align}
      onClose={onCancel}
    >
      <blockquote className="plan-annotation-popover-quote" title={flatQuote}>
        {flatQuote}
      </blockquote>
      <textarea
        ref={inputRef}
        className="perm-feedback-input plan-annotation-input"
        value={comment}
        placeholder={t('plan.annotate.commentPlaceholder')}
        aria-label={t('plan.annotate.commentAria', { quote: shortQuote })}
        rows={3}
        disabled={disabled}
        onChange={(e) => setComment(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            save()
          }
        }}
      />
      <div className="plan-annotation-popover-actions">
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
      </div>
    </AnchoredPopover>
  )
})
