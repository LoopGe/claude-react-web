// Pure status row for the retired divider family's non-turn members
// (system/error, rate-limit events, permission denials): a tone pill + an
// ellipsis-truncated message whose full text rides the hover hint. No
// actions — these frames are not turn footers and carry no turn anchor.

import type { ReactNode } from 'react'
import { HoverHint } from '../HoverHint'

const TONE_CLASS: Record<'ok' | 'warn' | 'danger', string> = {
  ok: 'pill turn-tail-ok',
  warn: 'pill turn-tail-warn',
  danger: 'pill turn-tail-danger',
}

export function StatusRow({
  tone,
  mark,
  text,
  hoverText,
  ariaLabel,
}: {
  tone: 'ok' | 'warn' | 'danger'
  mark: string
  text?: string
  /** Full text for the hover card when it differs from the visible copy
   *  (rate-limit canned guidance vs the raw SDK body, API-error resend hint
   *  vs the raw disconnect text). Defaults to `text`. */
  hoverText?: string
  ariaLabel: string
}): ReactNode {
  return (
    <div className="turn-tail" aria-label={ariaLabel}>
      <span className={TONE_CLASS[tone]}>{mark}</span>
      {text && (
        <HoverHint label={hoverText ?? text} side="top">
          <span className="turn-tail-text">{text}</span>
        </HoverHint>
      )}
    </div>
  )
}