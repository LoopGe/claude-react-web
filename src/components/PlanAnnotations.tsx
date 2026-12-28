// Plan-review annotation layer: an annotatable plan body. Selecting text
// raises the shared floating selection toolbar (Comment); clicking it asks
// the dialog to open PlanAnnotationPopover anchored at the passage. Saved
// annotations show as numbered pins in the plan's right gutter — clicking a
// pin reopens its popover for edit/delete — and their quoted text is painted
// via the CSS Custom Highlight API.
//
// Anchoring is DOM-local: each top-level markdown block is stamped with a
// `data-plan-block` ordinal after render, an annotation is recorded as
// (blockIndex, quote), and the highlight is re-derived from that pair so it
// survives the dialog unmounting on minimize → reopen. Nothing is persisted.

import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Markdown } from './Markdown'
import type { QuoteSelectionContext } from './QuoteSelectionToolbar'
import type { AnchorRect } from './AnchoredPopover'
import { IconMessageCircle } from './icons/ToolIcons'
import { useT } from '../i18n/useT'
import { truncate } from '../utils/text'
import { TEXT_INTERACTION_EXCLUDE, TEXT_INTERACTION_SOURCE } from '../utils/text-selection'
import {
  PLAN_BLOCK_ATTR,
  PLAN_HIGHLIGHT_NAME,
  findQuoteRange,
  normalizeAnnotationQuote,
  planBlockIndexOfRange,
  resolveHighlightSupport,
  type PlanAnnotation,
} from '../utils/plan-annotations'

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

/** Top-level rendered markdown blocks of the plan body, in render order. */
function planBlocks(body: HTMLElement | null): HTMLElement[] {
  const md = body?.querySelector('.md')
  if (!md) return []
  return Array.from(md.children).filter((child): child is HTMLElement => child instanceof HTMLElement)
}

interface PlanAnnotationPin {
  id: string
  index: number
  top: number
  quote: string
}

function samePins(a: readonly PlanAnnotationPin[], b: readonly PlanAnnotationPin[]): boolean {
  if (a.length !== b.length) return false
  return a.every((pin, i) => {
    const other = b[i]
    return pin.id === other.id && pin.index === other.index && pin.top === other.top && pin.quote === other.quote
  })
}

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
  const [pins, setPins] = useState<PlanAnnotationPin[]>([])

  // Stamp each top-level rendered markdown block with its ordinal so a
  // selection can be anchored to the block it starts in and the pins can be
  // positioned against the block they annotate.
  useLayoutEffect(() => {
    planBlocks(bodyRef.current).forEach((block, index) => {
      block.setAttribute(PLAN_BLOCK_ATTR, String(index))
    })
  }, [plan])

  // Measure each annotation pin's offset from the plan body (its positioned
  // ancestor). Re-measure when the plan body resizes (width change → reflow,
  // font load → height change).
  useLayoutEffect(() => {
    const body = bodyRef.current
    if (!body) return
    const measure = () => {
      const blocks = planBlocks(body)
      const next: PlanAnnotationPin[] = []
      const slots = new Map<number, number>()
      annotations.forEach((annotation, index) => {
        const block = blocks[annotation.blockIndex]
        if (!block) return
        const slot = slots.get(annotation.blockIndex) ?? 0
        slots.set(annotation.blockIndex, slot + 1)
        next.push({
          id: annotation.id,
          index: index + 1,
          top: block.offsetTop + slot * 22,
          quote: annotation.quote,
        })
      })
      setPins((prev) => (samePins(prev, next) ? prev : next))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    return () => observer.disconnect()
  }, [plan, annotations])

  // Paint the annotated passages with the CSS Custom Highlight API (no-op
  // where unsupported). Re-derived from (block, quote) on every change.
  useEffect(() => {
    const support = resolveHighlightSupport()
    if (support === null) return
    const blocks = planBlocks(bodyRef.current)
    const ranges: Range[] = []
    for (const annotation of annotations) {
      const block = blocks[annotation.blockIndex]
      if (!block) continue
      const range = findQuoteRange(block, annotation.quote)
      if (range !== null) ranges.push(range)
    }
    if (ranges.length === 0) {
      support.registry.delete(PLAN_HIGHLIGHT_NAME)
    } else {
      support.registry.set(PLAN_HIGHLIGHT_NAME, new support.HighlightCtor(...ranges))
    }
  }, [plan, annotations])

  // Drop our highlight when the dialog unmounts (minimize/reopen or resolve).
  useEffect(() => () => {
    resolveHighlightSupport()?.registry.delete(PLAN_HIGHLIGHT_NAME)
  }, [])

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
                  onOpenAnnotation(pin.id, toAnchorRect(trigger.getBoundingClientRect()), trigger)
                }}
              >
                {pin.index}
              </button>
            )
          })}
        </div>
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
