// Blockquote runs, recognized by ONE grammar for both sides of the app.
//
// A quote run is a Markdown blockquote — one or more consecutive line-leading
// `^ {0,3}>` lines — and it is *inert* material: the composer inserts it as a
// `[Quote #N]` placeholder whose stored body is spliced back at send time, and
// the sent bubble renders it as quoted text, never as chips. The server must
// agree: a `@file#Lx-Ly`, `@url:`, `[Label](claude-session:…)` or `$skill` that
// appears INSIDE a quoted passage is prose the user quoted, not a reference the
// user asked for. Resolving it would inject a file the user never selected,
// fetch a URL they never asked for, or rewrite quoted words into an instruction.
//
// Browser-safe and dependency-free: the client uses these ranges to keep quote
// runs atomic while rendering, the server to keep mentions inside them literal.

/** One blockquote span in original UTF-16 text, excluding its trailing line break. */
export interface MessageQuoteRange {
  readonly start: number
  readonly end: number
}

/**
 * Remove one blockquote marker from each explicitly quoted line.
 * @param text - consecutive blockquote lines, with up to three leading spaces.
 * @returns excerpt text with original line endings normalized to `\n`. A
 * nested `>>` keeps its inner marker; only one `> ` (or `>\t`, or bare `>`)
 * is stripped per line.
 */
export function quoteTextOf(text: string): string {
  return text.replace(/\r\n?/gu, '\n').replace(/^ {0,3}>[ \t]?/gmu, '')
}

/**
 * Recognize consecutive explicitly marked Markdown blockquote lines.
 * @param text - complete original message text.
 * @returns ordered nonblank quote spans, as UTF-16 offsets into `text` (NOT
 * a normalized copy — CRLF pairs keep both code units). A run is one or more
 * consecutive line-leading `^ {0,3}>` lines; an inline `>` mid-line is
 * ordinary text, and a run whose decoded text is blank is excluded.
 */
export function messageQuoteRanges(text: string): readonly MessageQuoteRange[] {
  const ranges: MessageQuoteRange[] = []
  for (const match of text.matchAll(/^ {0,3}>[^\r\n]*(?:\r?\n {0,3}>[^\r\n]*)*/gmu)) {
    if (quoteTextOf(match[0]).trim() !== '') {
      ranges.push({ start: match.index, end: match.index + match[0].length })
    }
  }
  return ranges
}

/**
 * Whether a UTF-16 offset falls inside one of the quote spans.
 *
 * Spans are ordered and disjoint, so a token that starts in a quote can never
 * straddle the boundary: a mention token contains no line break, and a run
 * always covers the whole line it starts on.
 * @param ranges - `messageQuoteRanges` output, in document order.
 * @param index - offset to test.
 */
export function insideQuoteRun(ranges: readonly MessageQuoteRange[], index: number): boolean {
  for (const range of ranges) {
    if (index < range.start) return false
    if (index < range.end) return true
  }
  return false
}

/**
 * Blank out quoted passages while keeping every UTF-16 offset in place.
 *
 * Built for PRE-CHECKS, not for parsing: `@<prefix>` / `$` presence tests run
 * before any expensive work (a skills filesystem scan, a plugin subprocess),
 * and a message that only QUOTES such a token must not pay for it. Newlines
 * survive so line structure is unchanged; every other code unit inside a run
 * becomes a space, which can never complete a token grammar.
 * @param text - message text as the send path sees it.
 * @returns the same string length, with quote runs replaced by spaces.
 */
export function maskQuoteRuns(text: string): string {
  const ranges = messageQuoteRanges(text)
  if (ranges.length === 0) return text
  let masked = ''
  let cursor = 0
  for (const range of ranges) {
    masked += text.slice(cursor, range.start)
    for (let i = range.start; i < range.end; i++) {
      const code = text.charCodeAt(i)
      masked += code === 10 || code === 13 ? text[i] : ' '
    }
    cursor = range.end
  }
  return masked + text.slice(cursor)
}
