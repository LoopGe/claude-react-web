/** Dock cards for user prompts awaiting model intake — the composer-row
 *  counterpart of the transcript's queued bubble. The store partition
 *  (SessionStore.mergePlaceholders) excludes sentMidTurn placeholders (a
 *  mid-turn send's pre-ack optimistic, or a server-queued prompt) from the
 *  render pair and hands them here in send order; materialization or
 *  withdrawal drops the placeholder from intent, so a card disappears exactly
 *  when its bubble lands in (or leaves) the transcript. Each acked card
 *  carries a per-message × (single-message withdrawal); a still-sending card
 *  has no server uuid to address yet, and Stop's cancelQueued affordance
 *  remains the whole-set fallback. */
import { memo } from 'react'
import type { TranscriptItem } from '../session-store/types'
import type { SdkMessage } from '../types'
import { useT } from '../i18n/useT'
import { useOverlayScrollbar } from '../hooks/useOverlayScrollbar'
import { IconClock, IconImage, IconPaperclip, IconX } from './icons/ToolIcons'

/** Raw text preview + attachment counts for a queued prompt. Deliberately NO
 *  markdown stripping (extractMessagePlainText's remark parse is the search
 *  SSOT's cost, not a chip preview's) — the card clamps the raw text to two
 *  lines, same register as the scheduled-send chips. */
export function queuedPreviewOf(msg: SdkMessage): { text: string; images: number; files: number } {
  const content = msg.message?.content
  if (typeof content === 'string') return { text: content, images: 0, files: 0 }
  if (!Array.isArray(content)) return { text: '', images: 0, files: 0 }
  const texts: string[] = []
  let images = 0
  let files = 0
  for (const block of content as Array<{ type?: string; text?: string }>) {
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
    else if (block.type === 'image') images++
    else if (block.type === 'file') files++
  }
  return { text: texts.join('\n'), images, files }
}

export const QueuedMessages = memo(function QueuedMessages({ items, onCancel }: {
  items: TranscriptItem[]
  /** Withdraw ONE acked-queued prompt by server uuid. Sending cards (no server
   *  uuid yet) do not render the ×. */
  onCancel?: (uuid: string) => void
}) {
  const t = useT('chat')
  const setListOs = useOverlayScrollbar({ autoHide: 'leave' })
  if (items.length === 0) return null
  return (
    <div
      className="queued-messages"
      ref={setListOs}
      role="status"
      aria-label={t.plural('queued.count', items.length)}
    >
      {items.map((item) => {
        const { text, images, files } = queuedPreviewOf(item.msg)
        // Attachment-only prompts get a summary label instead of an empty card;
        // the summary already names the attachments, so badges are omitted.
        const summary = text === ''
          ? ([
                images > 0 ? t.plural('queued.images', images) : null,
                files > 0 ? t.plural('queued.files', files) : null,
              ]
              .filter(Boolean).join(' · ') || t('queued.message'))
          : null
        return (
          <div className="queued-msg" key={item.id} title={text || summary || undefined}>
            <IconClock size={12} aria-hidden />
            <span className="queued-msg-text">{summary ?? text}</span>
            {summary === null && images > 0 && (
              <span className="queued-msg-badge"><IconImage size={12} aria-hidden />{images}</span>
            )}
            {summary === null && files > 0 && (
              <span className="queued-msg-badge"><IconPaperclip size={12} aria-hidden />{files}</span>
            )}
            <span className="queued-msg-status">{item.sending ? t('queued.sending') : t('queued.queued')}</span>
            {!item.sending && onCancel && (
              <button
                type="button"
                className="queued-msg-cancel"
                title={t('queued.cancel')}
                aria-label={t('queued.cancel')}
                onClick={() => onCancel(item.id)}
              >
                <IconX size={12} />
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
})
