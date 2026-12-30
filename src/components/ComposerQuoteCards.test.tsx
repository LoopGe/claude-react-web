import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render } from '@testing-library/react'
import { ComposerQuoteCards } from './ComposerQuoteCards'
import type { PendingQuote } from '../utils/prompt-comments'

function renderCards(quotes: PendingQuote[], activeKey: number | null = null) {
  const onQuoteClick = vi.fn()
  const onQuoteRemove = vi.fn()
  const utils = render(
    <ComposerQuoteCards
      quotes={quotes}
      activeKey={activeKey}
      onQuoteClick={onQuoteClick}
      onQuoteRemove={onQuoteRemove}
    />,
  )
  return { ...utils, onQuoteClick, onQuoteRemove }
}

describe('ComposerQuoteCards', () => {
  it('shows the quote excerpt as the title when there is no comment', () => {
    const { container } = renderCards([{ key: 1, text: 'quoted line one\nquoted line two' }])
    const card = container.querySelector('.composer-quote-card')!
    expect(card.querySelector('.composer-quote-title')!.textContent).toBe('quoted line one quoted line two')
    expect(card.querySelector('.composer-quote-line-quote')!.textContent).toContain('Quote')
    expect(card.querySelector('.composer-quote-body')!.getAttribute('title')).toBe('quoted line one\nquoted line two')
  })

  it('puts the comment on the title line and the quote excerpt on the subtitle', () => {
    const { container } = renderCards([{ key: 2, text: 'quoted text', comment: 'my comment' }])
    const card = container.querySelector('.composer-quote-card')!
    expect(card.querySelector('.composer-quote-title')!.textContent).toBe('my comment')
    expect(card.querySelector('.composer-quote-line-quote')!.textContent).toContain('quoted text')
    expect(card.querySelector('.composer-quote-body')!.getAttribute('title')).toBe('my comment\n\nquoted text')
    expect(card.querySelector('.composer-quote-line-hint')!.textContent).toContain('Edit comment')
  })

  it('renders a card per quote in order and marks the active card', () => {
    const { container } = renderCards(
      [{ key: 1, text: 'first' }, { key: 2, text: 'second' }],
      2,
    )
    const cards = [...container.querySelectorAll('.composer-quote-card')]
    expect(cards).toHaveLength(2)
    expect(cards[0]!.classList.contains('composer-quote-card-active')).toBe(false)
    expect(cards[1]!.classList.contains('composer-quote-card-active')).toBe(true)
  })

  it('clicking the card body calls onQuoteClick with the key and card element', () => {
    const { container, onQuoteClick } = renderCards([{ key: 7, text: 'quoted' }])
    const card = container.querySelector('.composer-quote-card') as HTMLElement
    fireEvent.click(card.querySelector('.composer-quote-body')!)
    expect(onQuoteClick).toHaveBeenCalledTimes(1)
    expect(onQuoteClick.mock.calls[0]![0]).toBe(7)
    expect(onQuoteClick.mock.calls[0]![1]).toBe(card)
  })

  it('clicking the remove button calls onQuoteRemove without opening the editor', () => {
    const { container, onQuoteClick, onQuoteRemove } = renderCards([{ key: 3, text: 'quoted' }])
    fireEvent.click(container.querySelector('.composer-quote-remove')!)
    expect(onQuoteRemove).toHaveBeenCalledWith(3)
    expect(onQuoteClick).not.toHaveBeenCalled()
  })

  it('renders nothing for an empty list', () => {
    const { container } = renderCards([])
    expect(container.querySelector('.composer-quote-cards')).toBeNull()
  })
})
