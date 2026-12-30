/**
 * Text a message actually ships with.
 *
 * Both the immediate send and the scheduled-send path build their payload from
 * this one place, so the two can't drift — and, more importantly, so the
 * placeholder expansion can't be applied in one path and forgotten in the
 * other. A placeholder that reaches the model unexpanded is worse than
 * useless: it tells the model nothing and hides the text the user pasted.
 * (Quote cards are composed on top of this by `composePromptModelText`.)
 */

/**
 * Expand the composer's paste placeholder references (`[Pasted text #N …]`).
 *
 * Returns `text` (what the user typed, expanded — the shell and slash-command
 * branches match against this) and `full` (what gets sent).
 *
 * The composer text is trimmed BEFORE expansion so the stored paste bodies
 * keep their own leading/trailing whitespace. Paste placeholders are inline
 * opaque labels, so the trim naturally stops at their boundaries and never
 * reaches the stored content. (Quote cards are composed separately by
 * `composePromptModelText` in `src/utils/prompt-comments.ts`.)
 *
 * No alias rewriting happens here: the old `/summarize` → `/compact` rewrite
 * died with the app-side compact flow (now /handoff — see local-commands.ts).
 * A stray `/summarize` reaching the model is benign (the model answers
 * in-band), and the composer stays honest about what will actually be sent.
 */
export function composeOutgoing(
  input: string,
  expand: (text: string) => string,
): { text: string; full: string } {
  const out = expand(input.trim())
  return { text: out, full: out }
}
