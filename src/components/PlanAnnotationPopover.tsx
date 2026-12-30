// Plan-review annotation popovers. Both are thin wrappers over the shared
// AnnotationCommentPopover (AnnotationCommentPopover.tsx), which the prompt
// comment cards / selection flow share too:
//   - PlanAnnotationPopover (editable): quote + auto-focused textarea +
//     Cancel / Save (+ Delete when editing), capped at the plan comment limit.
//   - PlanAnnotationViewPopover (read-only): quote + saved comment + Close,
//     opened from the transcript PlanCard's numbered pins.

import { memo } from 'react'
import type { RefObject } from 'react'
import type { AnchorAlign, AnchorRect } from './AnchoredPopover'
import { PLAN_REVIEW_ANNOTATION_COMMENT_MAX } from '../../shared/permission-request'
import {
  AnnotationCommentPopover,
  AnnotationCommentViewPopover,
} from './AnnotationCommentPopover'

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
  return (
    <AnnotationCommentPopover
      quote={quote}
      initialComment={initialComment}
      anchor={anchor}
      triggerRef={triggerRef}
      align={align}
      existing={existing}
      disabled={disabled}
      maxLength={PLAN_REVIEW_ANNOTATION_COMMENT_MAX}
      copy="plan"
      onSave={onSave}
      onCancel={onCancel}
      onDelete={onDelete}
    />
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
  return (
    <AnnotationCommentViewPopover
      quote={quote}
      comment={comment}
      anchor={anchor}
      triggerRef={triggerRef}
      align="end"
      copy="plan"
      onClose={onClose}
    />
  )
})
