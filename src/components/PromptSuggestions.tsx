// Predicted next-message candidates above the composer.
//
// One turn-end fork returns up to three alternatives; the first is already the
// composer's placeholder (and Tab fill), so this strip renders only for a real
// batch. AnimatedCollapse owns the open/close and row-count height, so the
// strip grows upward out of the composer instead of jumping the card; each
// chip adds its own staggered rise (chat.css `.prompt-suggestion-enter`).
import { memo } from 'react'
import type { CSSProperties } from 'react'
import { AnimatedCollapse } from './AnimatedCollapse'
import { useT } from '../i18n/useT'

export interface PromptSuggestionsProps {
  /** Batch from the same fork, best first. */
  suggestions: readonly string[]
  /** False while the draft is non-empty or the editor is unusable: a chip
   *  writes a whole message, so it must never overwrite typed text. */
  visible: boolean
  /** Fill the composer with the chosen suggestion (never sends). */
  onPick: (suggestion: string) => void
}

function PromptSuggestionsInner({ suggestions, visible, onPick }: PromptSuggestionsProps) {
  const t = useT('chat')
  // A single candidate is the placeholder's job; the strip is the batch surface.
  const open = visible && suggestions.length > 1
  return (
    <AnimatedCollapse
      open={open}
      appear
      animateResize
      // Stay mounted at height 0 when closed: reopening then tweens from the
      // pinned 0. With unmountOnExit the body comes back at its natural
      // height, so AnimatedCollapse's open branch reads from === to and snaps.
      unmountOnExit={false}
      // State class for the CSS un-dock counter-rule: while the strip is open
      // it is the dock's first visible surface, so a collapsed TaskList /
      // MonitorBar must release the dock-fold tuck (see messages.css).
      className={`prompt-suggestions${open ? ' prompt-suggestions-open' : ''}`}
      contentClassName="prompt-suggestions-content"
    >
      <div
        className="prompt-suggestions-row"
        role="group"
        aria-label={t('composer.suggestions.aria')}
        // The body stays mounted at height 0 to keep the reopen tween; the
        // collapse only marks it after a close, so an initial closed mount
        // needs this row to take itself out of the a11y tree.
        aria-hidden={open ? undefined : true}
      >
        {suggestions.map((suggestion, index) => (
          <button
            key={suggestion}
            type="button"
            // Removing the class while closed lets the same chips replay the
            // staggered rise on the next open instead of animating invisibly
            // once at mount.
            className={`prompt-suggestion-chip${open ? ' prompt-suggestion-enter' : ''}`}
            style={{ ['--suggestion-index' as string]: index } as CSSProperties}
            title={suggestion}
            tabIndex={open ? 0 : -1}
            onClick={() => onPick(suggestion)}
          >
            <span className="prompt-suggestion-chip-text">{suggestion}</span>
          </button>
        ))}
      </div>
    </AnimatedCollapse>
  )
}

export const PromptSuggestions = memo(PromptSuggestionsInner)