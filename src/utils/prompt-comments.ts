// Client-side prompt-comment helpers: compose the model-facing text and the
// structured metadata for one outgoing draft.
//
// Quotes live as pending cards, NOT as tokens inside the draft string (the
// opencode composer model): the composer row holds `PendingQuote` cards above
// the editor, the draft text is the user's prose (+ paste/mention placeholders).
// At send time we produce TWO views of the same draft:
//   - the model-facing text (`composePromptModelText`): every quote block
//     (`> …`, then its comment after a blank line) FIRST, then a blank line and
//     the user's prose — opencode's `model_text` layout;
//   - the structured metadata (`buildPromptMetadata`): one QuoteComment per
//     card (in card order) plus the display body (the prose).

import {
  parseQuoteReferences,
  type PastedRef,
  type PastedTextMap,
  type PastedText,
} from './pastedText'
import { formatQuoteText, quoteTextOf } from './quote-text'
import {
  PROMPT_COMMENTS_MAX,
  type PromptCommentMetadata,
  type QuoteComment,
} from '../../shared/prompt-comments'

/** One pending quote card in the composer (above-editor strip). `key` is
 *  local-only (React key / popover target); `text` is the plain quoted text. */
export interface PendingQuote {
  key: number
  text: string
  comment?: string
}

/** Model-facing text for one outgoing draft: quote blocks (`> …` + blank line
 *  + comment, joined by a blank line) FIRST, then a blank line and the user's
 *  prose. With no quotes the prose passes through unchanged. */
export function composePromptModelText(
  bodyExpanded: string,
  quotes: readonly PendingQuote[],
): string {
  const blocks: string[] = []
  for (const quote of quotes) {
    const text = quote.text.trim()
    if (text === '') continue
    const run = formatQuoteText(text)
    const comment = quote.comment?.trim() ?? ''
    blocks.push(comment === '' ? run : `${run}\n\n${comment}`)
  }
  // The prose is appended verbatim when it has content: expanded paste bodies
  // keep their own leading/trailing whitespace (only whitespace-only prose is
  // treated as absent, e.g. a quote-only draft).
  if (bodyExpanded.trim() !== '') blocks.push(bodyExpanded)
  return blocks.join('\n\n')
}

/** Structured metadata for one outgoing draft, or undefined when there are no
 *  usable quote cards (ordinary sends stay on the text-only path). */
export function buildPromptMetadata(
  bodyExpanded: string,
  quotes: readonly PendingQuote[],
): PromptCommentMetadata | undefined {
  const comments: QuoteComment[] = []
  for (const quote of quotes) {
    if (comments.length >= PROMPT_COMMENTS_MAX) break
    const text = quote.text.trim()
    if (text === '') continue
    const comment = quote.comment?.trim() ?? ''
    comments.push({
      type: 'quote',
      text,
      ...(comment !== '' ? { comment } : {}),
    })
  }
  if (comments.length === 0) return undefined
  return { body: bodyExpanded.trim(), comments }
}

/** True when `ref` resolves to a quote entry in the legacy side map. */
function isLegacyQuoteEntry(entry: PastedText | undefined): entry is PastedText {
  return entry !== undefined && (entry.kind ?? 'paste') === 'quote'
}

/** Remove the migrated `[Quote #N]` labels from a LEGACY draft text, swallowing
 *  the separating space / line break they leave behind. Labels that did NOT
 *  become cards (unresolvable, or past the per-message cap) stay verbatim. */
function stripLegacyQuoteLabels(input: string, refs: readonly PastedRef[]): string {
  if (refs.length === 0) return input
  let out = ''
  let cursor = 0
  for (const ref of refs) {
    if (ref.index < cursor) continue
    let end = ref.index + ref.match.length
    const prevChar = ref.index > 0 ? input[ref.index - 1]! : ''
    const nextChar = input[end] ?? ''
    if ((prevChar === ' ' || prevChar === '\t') && (nextChar === ' ' || nextChar === '\t')) {
      end += 1
    } else if ((prevChar === '' || prevChar === '\n') && nextChar === '\n') {
      end += 1
    }
    out += input.slice(cursor, ref.index)
    cursor = end
  }
  out += input.slice(cursor)
  return out
}

/**
 * Migrate a legacy draft (quote placeholders in the text + `kind:'quote'`
 * entries in the pasted-text side map) to the card model:
 *   - `quotes`: one PendingQuote per resolvable quote reference in document
 *     order (`text = quoteTextOf(content)`, comment carried over);
 *   - `text`: the draft with those labels removed;
 *   - `texts`: the side map with the quote entries dropped (paste entries kept).
 * Unresolvable labels stay verbatim as plain text.
 */
export function migrateLegacyQuoteDraft(
  input: string,
  texts: PastedTextMap,
  limit: number = PROMPT_COMMENTS_MAX,
): {
  text: string
  texts: PastedTextMap
  quotes: Array<{ text: string; comment?: string }>
  /** True when the draft changed (labels migrated and/or legacy quote entries
   *  dropped) and the cleaned shape should be written back. */
  changed: boolean
} {
  const quotes: Array<{ text: string; comment?: string }> = []
  const migratedRefs: PastedRef[] = []
  for (const ref of parseQuoteReferences(input)) {
    if (quotes.length >= limit) break
    const entry = texts[ref.id]
    if (!isLegacyQuoteEntry(entry)) continue
    const text = quoteTextOf(entry.content)
    if (text.trim() === '') continue
    const comment = entry.comment?.trim() ?? ''
    quotes.push({ text, ...(comment !== '' ? { comment } : {}) })
    migratedRefs.push(ref)
  }
  const cleanedText = stripLegacyQuoteLabels(input, migratedRefs)
  const cleanedTexts: PastedTextMap = {}
  let hadQuoteEntry = false
  for (const [key, entry] of Object.entries(texts)) {
    if (isLegacyQuoteEntry(entry)) {
      hadQuoteEntry = true
      continue
    }
    cleanedTexts[Number(key)] = entry
  }
  return {
    text: cleanedText,
    texts: cleanedTexts,
    quotes,
    changed: migratedRefs.length > 0 || hadQuoteEntry,
  }
}
