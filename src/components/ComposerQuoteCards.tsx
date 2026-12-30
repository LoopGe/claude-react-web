// Composer quote cards (the opencode composer model): pending quotes live as
// cards ABOVE the editor, not as inline placeholder tokens in the draft text.
//
// Each card is two lines: the comment (or the quote excerpt when there is no
// comment) over the quote excerpt / source label. Hovering swaps the subtitle
// to an add/edit-comment hint; a round × appears in the top-right corner; a
// click on the card opens the shared comment popover (active = its editor is
// open).

import { memo } from 'react'
import { useT } from '../i18n/useT'
import { IconMessageCircle, IconX } from './icons/ToolIcons'
import {
  QUOTE_MARK_PATHS,
  QUOTE_MARK_TRANSFORM,
  QUOTE_MARK_VIEWBOX,
} from '../utils/richPromptDom'
import type { PendingQuote } from '../utils/prompt-comments'

const PREVIEW_MAX = 200

/** One-line preview: whitespace collapsed, capped at PREVIEW_MAX chars. */
function quotePreview(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > PREVIEW_MAX ? `${line.slice(0, PREVIEW_MAX)}…` : line
}

/** Full tooltip: the comment (when present) over the quoted text. */
function tooltipOf(quote: PendingQuote): string {
  const comment = quote.comment?.trim() ?? ''
  return comment === '' ? quote.text : `${comment}\n\n${quote.text}`
}

export interface ComposerQuoteCardsProps {
  quotes: readonly PendingQuote[]
  /** Key of the card whose comment popover is open (active styling). */
  activeKey?: number | null
  /** Card click (not the ×): open the comment popover anchored to the card. */
  onQuoteClick: (key: number, trigger: HTMLElement) => void
  onQuoteRemove: (key: number) => void
}

export const ComposerQuoteCards = memo(function ComposerQuoteCards({
  quotes,
  activeKey,
  onQuoteClick,
  onQuoteRemove,
}: ComposerQuoteCardsProps) {
  const t = useT('chat')
  if (quotes.length === 0) return null
  return (
    <div className="composer-quote-cards">
      {quotes.map((quote) => {
        const comment = quote.comment?.trim() ?? ''
        const hasComment = comment !== ''
        const preview = quotePreview(quote.text)
        const title = hasComment ? quotePreview(comment) : preview
        const subtitle = hasComment ? preview : t('composer.quote.source')
        const active = activeKey === quote.key
        return (
          <div
            key={quote.key}
            className={`composer-quote-card${active ? ' composer-quote-card-active' : ''}`}
            data-quote-card={quote.key}
          >
            <button
              type="button"
              className="composer-quote-body"
              title={tooltipOf(quote)}
              aria-label={hasComment
                ? t('composer.quote.editAria', { quote: preview })
                : t('composer.quote.addCommentAria', { quote: preview })}
              onClick={(e) => {
                const card = e.currentTarget.closest('.composer-quote-card') as HTMLElement | null
                onQuoteClick(quote.key, card ?? e.currentTarget)
              }}
            >
              <span className="composer-quote-title">{title}</span>
              <span className="composer-quote-subtitle">
                <span className="composer-quote-line composer-quote-line-quote">
                  <svg
                    className="composer-quote-glyph"
                    viewBox={QUOTE_MARK_VIEWBOX}
                    fill="none"
                    aria-hidden="true"
                  >
                    <g transform={QUOTE_MARK_TRANSFORM}>
                      {QUOTE_MARK_PATHS.map((d) => (
                        <path key={d} d={d} fill="currentColor" />
                      ))}
                    </g>
                  </svg>
                  <span className="composer-quote-subtitle-text">{subtitle}</span>
                </span>
                <span className="composer-quote-line composer-quote-line-hint">
                  <IconMessageCircle size={12} className="composer-quote-hint-icon" />
                  <span className="composer-quote-subtitle-text">
                    {hasComment ? t('composer.quote.editHint') : t('composer.quote.addHint')}
                  </span>
                </span>
              </span>
            </button>
            <button
              type="button"
              className="composer-quote-remove"
              aria-label={t('composer.quote.removeAria', { quote: preview })}
              onClick={() => onQuoteRemove(quote.key)}
            >
              <IconX size={12} />
            </button>
          </div>
        )
      })}
    </div>
  )
})
