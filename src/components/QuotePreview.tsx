/**
 * Compact quote-excerpt presentation for a sent message's legacy blockquote
 * run (DSH QuotePreview parity). Pending quotes in the composer are cards
 * (`ComposerQuoteCards`), not chips; this component renders a `> …` segment
 * that reached the sent text (a hand-typed blockquote, or the blockquote part
 * of a pre-metadata message). It draws the shared quote mark and `.quote-chip*`
 * classes and opens a portalled `HoverPopover` with the full decoded text when
 * the excerpt is clipped.
 */

import { useLayoutEffect, useRef, useState, type JSX } from 'react'
import { HoverPopover } from './HoverPopover'
import { quoteTextOf } from '../utils/quote-text'
import {
  QUOTE_CHIP_CLASS,
  QUOTE_MARK_PATHS,
  QUOTE_MARK_TRANSFORM,
  QUOTE_MARK_VIEWBOX,
} from '../utils/richPromptDom'

/** The shared quote-mark SVG (same geometry the composer chip draws). */
function QuoteMark({ className }: { className?: string }): JSX.Element {
  return (
    <svg viewBox={QUOTE_MARK_VIEWBOX} fill="none" aria-hidden className={className}>
      <g transform={QUOTE_MARK_TRANSFORM}>
        {QUOTE_MARK_PATHS.map((d) => (
          <path key={d} d={d} fill="currentColor" />
        ))}
      </g>
    </svg>
  )
}

/** Whole-quote removal action supplied by an editable owner; omit for inert sent quotes. */
export interface QuotePreviewRemoval {
  /** Accessible name for the removal button. */
  label: string
  /** Remove the complete owning quote. */
  onRemove: () => void
}

export interface QuotePreviewProps {
  /** The EXACT blockquote run (`> …`); the displayed excerpt is decoded from it. */
  text: string
  /** Composer-only removal; omit for an inert sent quote. */
  removal?: QuotePreviewRemoval
}

/**
 * Render one width-capped quote excerpt. A clipped excerpt opens a full-text
 * hover popover; an unclipped one does not. The removable variant swaps the
 * quote mark for a × on hover/focus and calls `removal.onRemove` on click.
 */
export function QuotePreview({ text, removal }: QuotePreviewProps): JSX.Element {
  const excerpt = quoteTextOf(text)
  const triggerRef = useRef<HTMLSpanElement>(null)
  const sourceRef = useRef<HTMLSpanElement>(null)
  const [clipped, setClipped] = useState(false)

  useLayoutEffect(() => {
    const source = sourceRef.current
    if (source === null) return
    const measure = () => setClipped(source.scrollWidth > source.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(source)
    return () => observer.disconnect()
  }, [excerpt])

  const preview = (
    <span
      ref={triggerRef}
      className={QUOTE_CHIP_CLASS}
      data-quote-preview=""
      data-removable={removal === undefined ? undefined : ''}
    >
      {removal === undefined ? (
        <span className="quote-chip-marker" aria-hidden>
          <QuoteMark className="quote-chip-mark" />
        </span>
      ) : (
        <button
          type="button"
          className="quote-chip-remove"
          aria-label={removal.label}
          onPointerDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            removal.onRemove()
          }}
        >
          <QuoteMark className="quote-chip-mark" />
          <span className="quote-chip-close" aria-hidden>
            ×
          </span>
        </button>
      )}
      <span ref={sourceRef} className="quote-chip-text">
        {excerpt}
      </span>
    </span>
  )

  return (
    <>
      {preview}
      <HoverPopover triggerRef={triggerRef} side="top" delayMs={0} disabled={!clipped}>
        <span className="quote-chip-popover">{excerpt}</span>
      </HoverPopover>
    </>
  )
}
