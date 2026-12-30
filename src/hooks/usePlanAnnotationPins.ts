// Hook + types for the shared plan annotation view: stamp markdown blocks,
// measure gutter pins, paint quote highlights. Used by both the review dialog
// (AnnotatablePlan) and the transcript PlanCard.

import { useEffect, useId, useLayoutEffect, useState } from 'react'
import type { RefObject } from 'react'
import {
  PLAN_BLOCK_ATTR,
  findQuoteRange,
  setPlanHighlightRanges,
} from '../utils/plan-annotations'

/** Renderable annotation anchor (dialog drafts and persisted card records
 *  share this shape). */
export interface PlanAnnotationMark {
  id: string
  blockIndex: number
  quote: string
}

export interface PlanAnnotationPin {
  id: string
  index: number
  top: number
  quote: string
}

/** Top-level rendered markdown blocks of the plan body, in render order. */
function planBlocks(body: HTMLElement | null): HTMLElement[] {
  const md = body?.querySelector('.md')
  if (!md) return []
  return Array.from(md.children).filter((child): child is HTMLElement => child instanceof HTMLElement)
}

function samePins(a: readonly PlanAnnotationPin[], b: readonly PlanAnnotationPin[]): boolean {
  if (a.length !== b.length) return false
  return a.every((pin, i) => {
    const other = b[i]
    return pin.id === other.id && pin.index === other.index && pin.top === other.top && pin.quote === other.quote
  })
}

/** Watch a rendered plan body: stamp its top-level blocks with ordinals,
 *  measure each annotation's gutter-pin offset, and paint the quoted passages
 *  with the CSS Custom Highlight API (no-op where unsupported). The caller
 *  renders `PlanAnnotationPins` inside the same body element. */
export function usePlanAnnotationPins(
  bodyRef: RefObject<HTMLElement | null>,
  plan: string,
  annotations: readonly PlanAnnotationMark[],
): PlanAnnotationPin[] {
  const highlightOwner = useId()
  const [pins, setPins] = useState<PlanAnnotationPin[]>([])

  // Stamp each top-level rendered markdown block with its ordinal so a
  // selection can be anchored to the block it starts in and the pins can be
  // positioned against the block they annotate.
  useLayoutEffect(() => {
    planBlocks(bodyRef.current).forEach((block, index) => {
      block.setAttribute(PLAN_BLOCK_ATTR, String(index))
    })
  }, [bodyRef, plan])

  // Measure each annotation pin's offset from the plan body (its positioned
  // ancestor). Re-measure when the plan body resizes (width change -> reflow,
  // font load -> height change).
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
  }, [bodyRef, plan, annotations])

  // Paint the annotated passages, keyed by surface so the dialog and any
  // transcript cards union instead of clobbering each other.
  useEffect(() => {
    const blocks = planBlocks(bodyRef.current)
    const ranges: Range[] = []
    for (const annotation of annotations) {
      const block = blocks[annotation.blockIndex]
      if (!block) continue
      const range = findQuoteRange(block, annotation.quote)
      if (range !== null) ranges.push(range)
    }
    setPlanHighlightRanges(highlightOwner, ranges)
  }, [bodyRef, plan, annotations, highlightOwner])

  // Drop this surface's highlights when it unmounts.
  useEffect(() => () => {
    setPlanHighlightRanges(highlightOwner, [])
  }, [highlightOwner])

  return pins
}
