// Select-to-quote orchestration for Chat: converts a transcript selection into
// an anchored comment popover, adds/removes/edits pending quote cards, and
// closes an edit popover when its card disappears. The pending-card store and
// send-time composition stay in usePendingQuotes / prompt-comments.

import { useCallback, useRef, useState } from 'react'
import { PROMPT_COMMENTS_MAX } from '../../shared/prompt-comments'
import type { TFunction } from '../i18n/useT'
import type { PendingQuote } from '../utils/prompt-comments'
import type { AnchorRect } from './AnchoredPopover'
import type { QuoteSelectionContext } from './QuoteSelectionToolbar'

/** Viewport rect of a DOMRect for an anchored popover fallback anchor. */
function toAnchorRect(rect: DOMRect): AnchorRect {
  return { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width, height: rect.height }
}

export type ChatQuotePopover =
  | { kind: 'new'; text: string; anchor: AnchorRect }
  | { kind: 'edit'; key: number; text: string; comment: string; anchor: AnchorRect }

export interface UseChatQuoteControllerOptions {
  quotes: readonly PendingQuote[]
  addPendingQuote: (text: string, comment?: string) => number | null
  setPendingQuoteComment: (key: number, comment: string) => void
  removePendingQuote: (key: number) => void
  composerDisabled: boolean
  toast: { info: (message: string) => void }
  tChat: TFunction<'chat'>
}

export function useChatQuoteController({
  quotes,
  addPendingQuote,
  setPendingQuoteComment,
  removePendingQuote,
  composerDisabled,
  toast,
  tChat,
}: UseChatQuoteControllerOptions) {
  // The floating toolbar is mounted over the transcript area.
  const transcriptAreaRef = useRef<HTMLDivElement>(null)
  const [quotePopover, setQuotePopover] = useState<ChatQuotePopover | null>(null)
  const quotePopoverTriggerRef = useRef<HTMLElement | null>(null)
  const closeQuotePopover = useCallback(() => {
    quotePopoverTriggerRef.current = null
    setQuotePopover(null)
  }, [])
  const handleQuoteSelection = useCallback((text: string, context: QuoteSelectionContext) => {
    if (composerDisabled) return
    const quote = text.trim()
    if (quote === '') return
    const rects = [...context.range.getClientRects()]
    const first = rects[0] ?? context.range.getBoundingClientRect()
    quotePopoverTriggerRef.current = null
    setQuotePopover({ kind: 'new', text: quote, anchor: toAnchorRect(first) })
  }, [composerDisabled])
  // Add a pending quote card with user feedback: used by the `@` menu Quotes
  // group (which keeps the query word when this returns false) and by the
  // selection popover's Save.
  const addQuoteCard = useCallback((text: string, comment?: string): boolean => {
    if (composerDisabled || text.trim() === '') return false
    const key = addPendingQuote(text, comment)
    if (key === null) {
      toast.info(tChat('composer.quote.limit', { max: PROMPT_COMMENTS_MAX }))
      return false
    }
    return true
  }, [composerDisabled, addPendingQuote, toast, tChat])
  const handleQuoteCardRemove = useCallback((key: number) => {
    removePendingQuote(key)
    setQuotePopover((p) => (p?.kind === 'edit' && p.key === key ? null : p))
  }, [removePendingQuote])
  const handleQuoteCardClick = useCallback((key: number, trigger: HTMLElement) => {
    const quote = quotes.find((q) => q.key === key)
    if (quote === undefined) return
    quotePopoverTriggerRef.current = trigger
    setQuotePopover({
      kind: 'edit',
      key,
      text: quote.text,
      comment: quote.comment ?? '',
      anchor: toAnchorRect(trigger.getBoundingClientRect()),
    })
  }, [quotes])
  // An edit popover whose card disappeared (strip ×, or send/schedule
  // consuming the cards) closes itself — the card is its anchor.
  const visibleQuotePopover =
    quotePopover?.kind === 'edit' && !quotes.some((q) => q.key === quotePopover.key)
      ? null
      : quotePopover
  const handleQuotePopoverSave = useCallback((comment: string) => {
    if (visibleQuotePopover === null) {
      closeQuotePopover()
      return
    }
    if (visibleQuotePopover.kind === 'new') {
      // Cap hit: keep the popover open so the typed comment is not lost.
      if (!addQuoteCard(visibleQuotePopover.text, comment)) return
    } else {
      setPendingQuoteComment(visibleQuotePopover.key, comment)
    }
    closeQuotePopover()
  }, [visibleQuotePopover, addQuoteCard, setPendingQuoteComment, closeQuotePopover])
  const handleQuotePopoverDelete = useCallback(() => {
    if (visibleQuotePopover !== null && visibleQuotePopover.kind === 'edit') {
      // Delete removes the WHOLE card (quote + comment), matching the sent
      // card's Delete and the strip's × button. Clearing the comment but
      // keeping the quote is the Save-with-empty-text path.
      removePendingQuote(visibleQuotePopover.key)
    }
    closeQuotePopover()
  }, [visibleQuotePopover, removePendingQuote, closeQuotePopover])

  return {
    transcriptAreaRef,
    quotePopover: visibleQuotePopover,
    quotePopoverTriggerRef,
    closeQuotePopover,
    handleQuoteSelection,
    addQuoteCard,
    handleQuoteCardRemove,
    handleQuoteCardClick,
    handleQuotePopoverSave,
    handleQuotePopoverDelete,
  }
}
