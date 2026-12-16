import { useOverlayScrollbar } from '../../hooks/useOverlayScrollbar'
import { useT } from '../../i18n/useT'
import { ToolTile } from '../ToolCard'
import { IconChevronDown, IconQuote } from '../icons/ToolIcons'

/** Provenance card for a user message that carried mention context. The
 *  injected `[mention-context …]` prefix is shown here — collapsed, never as
 *  prose — so the bubble reads as what the human typed (spec §7.1). The
 *  summary counts payload references and action directives separately: a
 *  message may have either, both, or only actions. */
export function MentionContextCard({ context }: { context: string }) {
  const t = useT('transcript')
  const setBodyOs = useOverlayScrollbar({ autoHide: 'leave' })
  const header = /^\[mention-context[^\]]*refs=(\d+)[^\]]*kept=(\d+)[^\]]*bytes=(\d+)(?:\s+actions=(\d+))?/.exec(context)
  const refs = header ? Number(header[1]) : null
  const actions = header?.[4] ? Number(header[4]) : 0
  const bytes = header ? Number(header[3]) : null
  const summary = [
    refs === null ? 'Mention context' : refs > 0 ? `Referenced ${refs} item${refs === 1 ? '' : 's'}` : null,
    actions > 0 ? `Ran with ${actions} action${actions === 1 ? '' : 's'}` : null,
    bytes === null ? null : `${Math.max(1, Math.round(bytes / 1024))} KB`,
  ].filter(Boolean).join(' · ')

  return (
    <details className="mention-context-card file-card tool-card" data-text-interaction-exclude="">
      <summary className="file-card-main mention-context-card-summary">
        <span className="tool-card-icon" aria-hidden>
          <ToolTile tone="neutral"><IconQuote /></ToolTile>
        </span>
        <span className="file-card-text">
          <span className="file-card-name mention-context-card-title">{t('mention.contextTitle')}</span>
          <span className="file-card-sub">{summary}</span>
        </span>
        <span className="tool-card-actions">
          <span className="mention-context-card-chevron" aria-hidden>
            <IconChevronDown size={14} />
          </span>
        </span>
      </summary>
      <pre className="mention-context-card-body" ref={setBodyOs}>{context}</pre>
    </details>
  )
}
