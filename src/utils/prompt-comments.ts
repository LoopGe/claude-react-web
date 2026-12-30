// Client-side projection of a composer draft into structured prompt-comment
// metadata (`metadata.comments` + display `body`).
//
// The draft string stays the single source of truth for the composer: quote
// chips are `[Quote #N]` placeholders whose runs + comments live in the side
// map (`PastedTextMap`). At send time we produce TWO views of the same draft:
//   - the model-facing text (`expandPastedTextRefs`): `> …` runs + comments +
//     user prose, unchanged from the pre-metadata behavior;
//   - the structured metadata: one QuoteComment per referenced quote entry (in
//     document order) plus the human display body (the draft without the quote
//     placeholders). The transcript renders these as comment cards instead of
//     parsing the wire text.

import { expandPastedTextRefs, parseQuoteReferences, type PastedTextMap } from './pastedText'
import { quoteTextOf } from './quote-text'
import {
  PROMPT_COMMENTS_MAX,
  type PromptCommentMetadata,
  type QuoteComment,
} from '../../shared/prompt-comments'

/** One QuoteComment per resolvable quote reference, in document order. A chip
 *  referenced twice yields two entries (matching the two expanded quote
 *  blocks); unresolvable labels are ignored (they ship verbatim as text). */
export function collectQuoteComments(input: string, map: PastedTextMap): QuoteComment[] {
  const out: QuoteComment[] = []
  for (const ref of parseQuoteReferences(input)) {
    if (out.length >= PROMPT_COMMENTS_MAX) break
    const entry = map[ref.id]
    if (entry === undefined || (entry.kind ?? 'paste') !== 'quote') continue
    const text = quoteTextOf(entry.content)
    if (text.trim() === '') continue
    const comment = entry.comment?.trim() ?? ''
    out.push({
      type: 'quote',
      text,
      ...(comment !== '' ? { comment } : {}),
    })
  }
  return out
}

/** Remove resolvable `[Quote #N]` labels from the draft, swallowing the
 *  separating space / line break they leave behind. Unresolvable labels stay
 *  verbatim (same rule as expansion). */
function stripQuoteLabels(input: string, map: PastedTextMap): string {
  const refs = parseQuoteReferences(input).filter((ref) => {
    const entry = map[ref.id]
    return entry !== undefined && (entry.kind ?? 'paste') === 'quote' && quoteTextOf(entry.content).trim() !== ''
  })
  if (refs.length === 0) return input
  let out = ''
  let cursor = 0
  for (const ref of refs) {
    if (ref.index < cursor) continue
    let end = ref.index + ref.match.length
    // Neighbours come from the ORIGINAL input: `out` may not yet hold the
    // preceding slice when this ref is processed.
    const prevChar = ref.index > 0 ? input[ref.index - 1]! : ''
    const nextChar = input[end] ?? ''
    // Label sitting between spaces: swallow the trailing space so
    // "hello [Quote #1] world" becomes "hello world", not a double gap.
    if ((prevChar === ' ' || prevChar === '\t') && (nextChar === ' ' || nextChar === '\t')) {
      end += 1
    } else if ((prevChar === '' || prevChar === '\n') && nextChar === '\n') {
      // Label alone on its own line: drop that line's break too.
      end += 1
    }
    out += input.slice(cursor, ref.index)
    cursor = end
  }
  out += input.slice(cursor)
  return out
}

function normalizeBody(text: string): string {
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Human-facing display body: the draft minus resolvable quote labels, with
 *  collapsed-paste placeholders expanded back to their text. Returns '' for a
 *  quote-only draft (an explicit empty body that keeps the entry alive after
 *  its cards are deleted). */
export function composePromptBody(input: string, map: PastedTextMap): string {
  return normalizeBody(expandPastedTextRefs(stripQuoteLabels(input, map), map))
}

/** Build the metadata for one outgoing draft, or undefined when the draft
 *  references no quotes (ordinary sends stay on the legacy text path). */
export function buildPromptMetadata(
  input: string,
  map: PastedTextMap,
): PromptCommentMetadata | undefined {
  const comments = collectQuoteComments(input, map)
  if (comments.length === 0) return undefined
  return { body: composePromptBody(input, map), comments }
}
