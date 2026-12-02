/** One cross-session reference in a sent user message: inert, like the composer
 *  chip it round-trips from. The tooltip carries the canonical token so a reader
 *  can see which session id the model actually received; the visible text is
 *  `@label` only (display ≠ serialization). */
export function UserSessionChip({ text, label }: { text: string; label: string }) {
  return (
    <span className="chip-inline msg-mention-chip session-mention-chip" title={text}>
      {`@${label}`}
    </span>
  )
}
