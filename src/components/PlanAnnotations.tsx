// Plan-review annotation layer: an annotatable plan body. Selecting text
// raises the shared floating selection toolbar (Comment); clicking it asks
// the dialog to open PlanAnnotationPopover anchored at the passage. Saved
// annotations show as numbered pins in the plan's right gutter — clicking a
// pin reopens its popover for edit/delete — and their quoted text is painted
// via the CSS Custom Highlight API.
//
// The read-only half is shared: `usePlanAnnotationPins` + `PlanAnnotationPins`
// render the same pins/highlights on the transcript PlanCard, where the saved
// annotations come from the session meta (see PlanCard).
//
// Anchoring is DOM-local: each top-level markdown block is stamped with a
// `data-plan-block` ordinal after render, an annotation is recorded as
// (blockIndex, quote), and the highlight is re-derived from that pair so it
// survives unmounting (dialog minimize → reopen, transcript scroll-out).

import { lazy, memo, Suspense, useCallback, useRef } from 'react'
import { Markdown } from './Markdown'
import type { QuoteSelectionContext } from './QuoteSelectionToolbar'
import type { AnchorRect } from './AnchoredPopover'
import { IconMessageCircle } from './icons/ToolIcons'
import { useT } from '../i18n/useT'
import { truncate } from '../utils/text'
import { TEXT_INTERACTION_EXCLUDE, TEXT_INTERACTION_SOURCE } from '../utils/text-selection'
import {
  normalizeAnnotationQuote,
  planBlockIndexOfRange,
  type PlanAnnotation,
} from '../utils/plan-annotations'
import {
  usePlanAnnotationPins,
  type PlanAnnotationPin,
} from '../hooks/usePlanAnnotationPins'

// Lazy like the transcript's toolbar (Chat.tsx): this module is reachable
// from the eagerly-loaded PlanReviewDialog, and the select-to-quote contract
// keeps QuoteSelectionToolbar out of the startup bundle.
const QuoteSelectionToolbar = lazy(() =>
  import('./QuoteSelectionToolbar').then((m) => ({ default: m.QuoteSelectionToolbar })),
)

export interface PlanAnnotationSelection {
  quote: string
  /** Block ordinal the selection starts in (0 when it could not be resolved). */
  blockIndex: number
  /** Viewport rect of the first selected line — the popover's anchor. */
  anchor: AnchorRect
}

function toAnchorRect(rect: DOMRect): AnchorRect {
  return { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width, height: rect.height }
}

/** Numbered gutter pins for an annotated plan body, rendered inside the
 *  `.plan-card-body` element passed to `usePlanAnnotationPins`. */
export const PlanAnnotationPins = memo(function PlanAnnotationPins({
  pins,
  onActivate,
}: {
  pins: readonly PlanAnnotationPin[]
  onActivate: (id: string, anchor: AnchorRect, trigger: HTMLElement) => void
}) {
  const t = useT('transcript')
  return (
    <div className="plan-annotation-markers" {...{ [TEXT_INTERACTION_EXCLUDE]: '' }}>
      {pins.map((pin) => {
        const flatQuote = normalizeAnnotationQuote(pin.quote)
        return (
          <button
            key={pin.id}
            type="button"
            className="plan-annotation-pin"
            data-annotation-id={pin.id}
            style={{ top: pin.top }}
            title={flatQuote}
            aria-label={t('plan.annotate.pinAria', { index: pin.index, quote: truncate(flatQuote, 60) })}
            onClick={(e) => {
              const trigger = e.currentTarget
              onActivate(pin.id, toAnchorRect(trigger.getBoundingClientRect()), trigger)
            }}
          >
            {pin.index}
          </button>
        )
      })}
    </div>
  )
})

interface AnnotatablePlanProps {
  plan: string
  annotations: readonly PlanAnnotation[]
  onAnnotate: (selection: PlanAnnotationSelection) => void
  /** Open the annotation's popover anchored to its pin (trigger = the pin
   *  button itself, so the popover follows it and its own click toggles). */
  onOpenAnnotation: (id: string, anchor: AnchorRect, trigger: HTMLElement) => void
}

/** The proposed plan rendered as an annotatable surface. */
export const AnnotatablePlan = memo(function AnnotatablePlan({
  plan,
  annotations,
  onAnnotate,
  onOpenAnnotation,
}: AnnotatablePlanProps) {
  const t = useT('transcript')
  const bodyRef = useRef<HTMLDivElement>(null)
  const pins = usePlanAnnotationPins(bodyRef, plan, annotations)

  const handleQuote = useCallback(
    (text: string, context: QuoteSelectionContext) => {
      const quote = text.trim()
      if (quote === '') return
      const rects = [...context.range.getClientRects()]
      const first = rects[0] ?? context.range.getBoundingClientRect()
      onAnnotate({
        quote,
        blockIndex: planBlockIndexOfRange(context.range, bodyRef.current) ?? 0,
        anchor: toAnchorRect(first),
      })
    },
    [onAnnotate],
  )

  return (
    <div className="perm-plan-content plan-annotatable">
      <div className="plan-card-body" ref={bodyRef} {...{ [TEXT_INTERACTION_SOURCE]: '' }}>
        <Markdown text={plan} />
        <PlanAnnotationPins pins={pins} onActivate={onOpenAnnotation} />
      </div>
      <div className="plan-annotate-hint">{t('plan.annotate.hint')}</div>
      <Suspense fallback={null}>
        <QuoteSelectionToolbar
          rootRef={bodyRef}
          onQuote={handleQuote}
          label={t('plan.annotate.action')}
          ariaLabel={t('plan.annotate.actionAria')}
          icon={<IconMessageCircle size={12} className="quote-selection-mark" />}
        />
      </Suspense>
    </div>
  )
})
