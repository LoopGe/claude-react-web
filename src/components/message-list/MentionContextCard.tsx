/** Provenance card for a user message that cited other sessions. The injected
 *  `[mention-context …]` prefix is shown here — collapsed, never as prose — so
 *  the bubble reads as what the human typed (spec §7.1). */
export function MentionContextCard({ context }: { context: string }) {
  const header = /^\[mention-context[^\]]*refs=(\d+)[^\]]*kept=(\d+)[^\]]*bytes=(\d+)/.exec(context)
  const refs = header ? Number(header[1]) : null
  const bytes = header ? Number(header[3]) : null
  const summary = [
    refs === null ? 'Referenced session context' : `Referenced ${refs} session${refs === 1 ? '' : 's'}`,
    bytes === null ? null : `${Math.max(1, Math.round(bytes / 1024))} KB`,
  ].filter(Boolean).join(' · ')

  return (
    <details className="mention-context-card" data-text-interaction-exclude="">
      <summary className="mention-context-card-summary">{summary}</summary>
      <pre className="mention-context-card-body">{context}</pre>
    </details>
  )
}
