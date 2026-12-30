// Shared floating comment popover used by BOTH annotation surfaces:
//   - plan-review annotations (PlanAnnotationPopover / PlanAnnotationViewPopover
//     wrap this with the plan limits + quote header);
//   - prompt comments — new quote comments (selection → Quote → popover) and
//     sent-message comment cards (click → edit/delete; file/note records pass
//     a custom `header`).
//
// AnchoredPopover shell: `position: fixed` portal, viewport clamping,
// re-measure on scroll/resize, Escape + outside-mousedown dismissal through
// the floating-surface registry, and a right-aligned placement for gutter pins
// (`align="end"`). The glass surface class is `.annotation-popover` (registered
// in design-language.registry.ts / glass-v2.css / design-language.md).

import { memo, useEffect, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { AnchoredPopover, type AnchorAlign, type AnchorRect } from './AnchoredPopover'
import { useT } from '../i18n/useT'
import { truncate } from '../utils/text'
import { normalizeAnnotationQuote } from '../utils/plan-annotations'

interface FrameProps {
  quote?: string
  header?: ReactNode
  ariaLabel: string
  anchor: AnchorRect
  triggerRef: RefObject<HTMLElement | null>
  align: AnchorAlign
  onClose: () => void
  children: ReactNode
  actions: ReactNode
}

/** Shared popover frame: anchored shell + quote/header block + action row. */
function AnnotationPopoverFrame({
  quote,
  header,
  ariaLabel,
  anchor,
  triggerRef,
  align,
  onClose,
  children,
  actions,
}: FrameProps) {
  const flatQuote = quote === undefined ? '' : normalizeAnnotationQuote(quote)
  return (
    <AnchoredPopover
      className="annotation-popover"
      ariaLabel={ariaLabel}
      anchor={anchor}
      triggerRef={triggerRef}
      placement="below"
      align={align}
      onClose={onClose}
    >
      {header !== undefined ? (
        header
      ) : (
        <blockquote className="annotation-popover-quote" title={flatQuote}>
          {flatQuote}
        </blockquote>
      )}
      {children}
      <div className="annotation-popover-actions">{actions}</div>
    </AnchoredPopover>
  )
}

export interface AnnotationCommentPopoverProps {
  /** The quoted passage this comment is pinned to (shared quote header). */
  quote?: string
  /** Custom header for non-quote records (file / note); overrides `quote`. */
  header?: ReactNode
  /** Accessible name of the popover shell. */
  ariaLabel?: string
  /** Existing comment when editing; empty for a new annotation. */
  initialComment: string
  /** Fallback anchor rect captured at open time (the live trigger wins when
   *  `triggerRef` points at an element). */
  anchor: AnchorRect
  /** Live anchor element: the pin/chip/card when editing; null for a selection
   *  anchor. */
  triggerRef: RefObject<HTMLElement | null>
  /** Cross-axis alignment against the anchor: 'start' for a selection (grow
   *  right from the passage), 'end' for a gutter pin (grow left so the box
   *  stays inside the dialog). */
  align?: AnchorAlign
  /** Editing an existing comment → show Delete. */
  existing: boolean
  disabled?: boolean
  /** Textarea character cap. */
  maxLength?: number
  /** Allow saving with an empty comment (a pure quote card). Default false. */
  allowEmpty?: boolean
  placeholder?: string
  /** Accessible name of the textarea (defaults to the quote-based one). */
  commentAriaLabel?: string
  /** Copy variant: plan-review annotations keep their wording; the default
   *  'quote' wording is used by prompt comments (selection + sent cards). */
  copy?: 'plan' | 'quote'
  onSave: (comment: string) => void
  onCancel: () => void
  onDelete?: () => void
}

export const AnnotationCommentPopover = memo(function AnnotationCommentPopover({
  quote,
  header,
  ariaLabel,
  initialComment,
  anchor,
  triggerRef,
  align = 'start',
  existing,
  disabled,
  maxLength,
  allowEmpty = false,
  placeholder,
  commentAriaLabel,
  copy = 'quote',
  onSave,
  onCancel,
  onDelete,
}: AnnotationCommentPopoverProps) {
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

  const shortQuote = truncate(quote === undefined ? '' : normalizeAnnotationQuote(quote), 60)
  const trimmed = comment.trim()
  const canSave = (allowEmpty || trimmed !== '') && !disabled
  const save = () => {
    if (canSave) onSave(trimmed)
  }

  const resolvedAria = ariaLabel
    ?? (copy === 'plan' ? t('plan.annotate.popoverAria') : t('quote.comment.popoverAria'))
  const resolvedPlaceholder = placeholder
    ?? (copy === 'plan' ? t('plan.annotate.commentPlaceholder') : t('quote.comment.placeholder'))
  const resolvedCommentAria = commentAriaLabel
    ?? (copy === 'plan'
      ? t('plan.annotate.commentAria', { quote: shortQuote })
      : t('quote.comment.commentAria', { quote: shortQuote }))

  return (
    <AnnotationPopoverFrame
      quote={quote}
      header={header}
      ariaLabel={resolvedAria}
      anchor={anchor}
      triggerRef={triggerRef}
      align={align}
      onClose={onCancel}
      actions={(
        <>
          {existing && (
            <button
              type="button"
              className="btn annotation-popover-delete"
              onClick={onDelete}
              disabled={disabled}
            >
              {t('action.delete')}
            </button>
          )}
          <span className="annotation-popover-spacer" />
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
        className="perm-feedback-input annotation-comment-input"
        value={comment}
        placeholder={resolvedPlaceholder}
        aria-label={resolvedCommentAria}
        rows={3}
        maxLength={maxLength}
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

export interface AnnotationCommentViewPopoverProps {
  quote?: string
  header?: ReactNode
  ariaLabel?: string
  comment: string
  anchor: AnchorRect
  triggerRef: RefObject<HTMLElement | null>
  align?: AnchorAlign
  copy?: 'plan' | 'quote'
  onClose: () => void
}

/** Read-only view of a saved comment (plan card pins today). */
export const AnnotationCommentViewPopover = memo(function AnnotationCommentViewPopover({
  quote,
  header,
  ariaLabel,
  comment,
  anchor,
  triggerRef,
  align = 'end',
  copy = 'quote',
  onClose,
}: AnnotationCommentViewPopoverProps) {
  const t = useT('transcript')
  return (
    <AnnotationPopoverFrame
      quote={quote}
      header={header}
      ariaLabel={ariaLabel ?? (copy === 'plan' ? t('plan.annotate.popoverAria') : t('quote.comment.popoverAria'))}
      anchor={anchor}
      triggerRef={triggerRef}
      align={align}
      onClose={onClose}
      actions={(
        <>
          <span className="annotation-popover-spacer" />
          <button type="button" className="btn" onClick={onClose}>
            {t('action.close')}
          </button>
        </>
      )}
    >
      <p className="annotation-popover-comment">{comment}</p>
    </AnnotationPopoverFrame>
  )
})
