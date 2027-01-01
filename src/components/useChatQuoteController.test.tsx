import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { usePendingQuotes } from '../hooks/usePendingQuotes'
import { useT } from '../i18n/useT'
import type { QuoteSelectionContext } from './QuoteSelectionToolbar'
import { useChatQuoteController } from './useChatQuoteController'

function rect(top: number, left: number): DOMRect {
  return { top, left, bottom: top + 20, right: left + 40, width: 40, height: 20, x: left, y: top, toJSON() {} } as DOMRect
}

function selectionContext(top = 10, left = 20): QuoteSelectionContext {
  const bounds = rect(top, left)
  return {
    source: document.createElement('div'),
    range: {
      getClientRects: () => [bounds],
      getBoundingClientRect: () => bounds,
    } as unknown as Range,
  }
}

function setup(composerDisabled = false) {
  const toast = { info: vi.fn() }
  const view = renderHook(() => {
    const pending = usePendingQuotes()
    const tChat = useT('chat')
    const quote = useChatQuoteController({
      quotes: pending.quotes,
      addPendingQuote: pending.add,
      setPendingQuoteComment: pending.setComment,
      removePendingQuote: pending.remove,
      composerDisabled,
      toast,
      tChat,
    })
    return { pending, quote }
  })
  return { ...view, toast }
}

describe('useChatQuoteController', () => {
  it('ignores selections while the composer is disabled or the selection is blank', () => {
    const disabled = setup(true)
    act(() => disabled.result.current.quote.handleQuoteSelection('text', selectionContext()))
    expect(disabled.result.current.quote.quotePopover).toBeNull()

    const enabled = setup()
    act(() => enabled.result.current.quote.handleQuoteSelection('   ', selectionContext()))
    expect(enabled.result.current.quote.quotePopover).toBeNull()
  })

  it('opens an anchored popover and saves a pending quote card with its comment', () => {
    const { result } = setup()
    act(() => result.current.quote.handleQuoteSelection('  quoted line  ', selectionContext(12, 34)))

    expect(result.current.quote.quotePopover).toMatchObject({
      kind: 'new',
      text: 'quoted line',
      anchor: { top: 12, left: 34, width: 40, height: 20 },
    })

    act(() => result.current.quote.handleQuotePopoverSave('my comment'))
    expect(result.current.pending.quotes).toEqual([
      { key: 1, text: 'quoted line', comment: 'my comment' },
    ])
    expect(result.current.quote.quotePopover).toBeNull()
  })

  it('keeps the new popover open and reports the limit when the card cannot be added', () => {
    const toast = { info: vi.fn() }
    const limitView = renderHook(() => {
      const tChat = useT('chat')
      return useChatQuoteController({
        quotes: [],
        addPendingQuote: () => null,
        setPendingQuoteComment: vi.fn(),
        removePendingQuote: vi.fn(),
        composerDisabled: false,
        toast,
        tChat,
      })
    })
    act(() => limitView.result.current.handleQuoteSelection('quoted line', selectionContext()))
    act(() => limitView.result.current.handleQuotePopoverSave('comment'))
    expect(limitView.result.current.quotePopover?.kind).toBe('new')
    expect(toast.info).toHaveBeenCalledTimes(1)
  })

  it('edits and deletes an existing card through its anchored popover', () => {
    const { result } = setup()
    act(() => result.current.quote.addQuoteCard('first'))
    expect(result.current.pending.quotes[0]).toEqual({ key: 1, text: 'first' })

    const trigger = document.createElement('button')
    trigger.getBoundingClientRect = () => rect(50, 60)
    act(() => result.current.quote.handleQuoteCardClick(1, trigger))
    expect(result.current.quote.quotePopover).toMatchObject({
      kind: 'edit',
      key: 1,
      text: 'first',
      comment: '',
      anchor: { top: 50, left: 60 },
    })

    act(() => result.current.quote.handleQuotePopoverSave('edited'))
    expect(result.current.pending.quotes[0]?.comment).toBe('edited')

    act(() => result.current.quote.handleQuoteCardClick(1, trigger))
    act(() => result.current.quote.handleQuotePopoverDelete())
    expect(result.current.pending.quotes).toEqual([])
    expect(result.current.quote.quotePopover).toBeNull()
  })

  it('closes an edit popover when its card disappears', () => {
    const { result } = setup()
    act(() => result.current.quote.addQuoteCard('first'))
    const trigger = document.createElement('button')
    trigger.getBoundingClientRect = () => rect(0, 0)
    act(() => result.current.quote.handleQuoteCardClick(1, trigger))
    act(() => result.current.quote.handleQuoteCardRemove(1))
    expect(result.current.pending.quotes).toEqual([])
    expect(result.current.quote.quotePopover).toBeNull()
  })
})
