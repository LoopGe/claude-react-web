// Blockquote runs and fenced code blocks, recognized by ONE grammar for both
// sides of the app.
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
// A fenced code block (` ``` ` / `~~~`, three or more, closed by the same char)
// is inert for the same reason one level down: a pasted snippet is material to
// talk ABOUT, so a `@path` or `$skill` inside it must not resolve either. The
// fence is also what makes a `>` line inside code NOT a quote — a shell snippet
// full of `>` redirects or diff markers would otherwise be read as a quote run
// and silently lose every reference on those lines.
//
// Browser-safe and dependency-free: the client uses these ranges to keep inert
// material atomic while rendering and to keep hand-typed tokens literal, the
// server to keep mentions inside them literal.

/** One span in original UTF-16 text, excluding its trailing line break. */
export interface MessageQuoteRange {
  readonly start: number
  readonly end: number
}

/** What made a span inert: a blockquote run, or a fenced code block. */
export type InertRegionKind = 'quote' | 'fence'

/** An inert span plus its kind, so renderers can draw a quote differently from
 *  a code block while both stay opaque to token parsing. */
export interface MessageInertRegion extends MessageQuoteRange {
  readonly kind: InertRegionKind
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

/** An opening fence: up to three spaces, three or more backticks or tildes, then
 *  an info string. A backtick fence whose info string contains a backtick is
 *  rejected by the caller (CommonMark: inline code `` `x` `` must not open a
 *  block). */
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/u

/** A run of consecutive line-leading `^ {0,3}>` lines. Matched whole so a run's
 *  end offset is its last line's end. */
const QUOTE_RUN_RE = /^ {0,3}>[^\r\n]*(?:\r?\n {0,3}>[^\r\n]*)*/gmu

/**
 * Recognize fenced code blocks.
 * @param text - complete original message text.
 * @returns ordered non-overlapping spans, each covering its opening through its
 * closing fence line (trailing line break excluded), as UTF-16 offsets into
 * `text`. An UNCLOSED fence runs to the end of the message — the same reading
 * the model gets, where everything after the opener is code.
 */
export function messageFenceRanges(text: string): readonly MessageQuoteRange[] {
  const ranges: MessageQuoteRange[] = []
  let open: { readonly char: string; readonly length: number; readonly start: number } | null = null
  let offset = 0
  while (offset <= text.length) {
    const newline = text.indexOf('\n', offset)
    const lineEnd = newline < 0 ? text.length : newline
    const line = text.slice(offset, lineEnd)
    // A CRLF pair keeps its `\r` in the offsets; the grammar tests a CR-free line.
    const body = line.endsWith('\r') ? line.slice(0, -1) : line
    if (open === null) {
      const match = FENCE_OPEN_RE.exec(body)
      if (match !== null) {
        const char = match[1]![0]!
        if (!(char === '`' && match[2]!.includes('`'))) {
          open = { char, length: match[1]!.length, start: offset }
        }
      }
    } else if (closesFence(body, open.char, open.length)) {
      ranges.push({ start: open.start, end: lineEnd })
      open = null
    }
    if (newline < 0) break
    offset = newline + 1
  }
  // An unclosed fence is still code all the way down.
  if (open !== null) ranges.push({ start: open.start, end: text.length })
  return ranges
}

/** Whether a line closes a fence of `char` opened with `length` markers: up to
 *  three spaces, that char at least `length` times, then only spaces/tabs. */
function closesFence(line: string, char: string, length: number): boolean {
  let i = 0
  while (i < 3 && line[i] === ' ') i++
  let run = 0
  while (line[i + run] === char) run++
  if (run < length) return false
  return line.slice(i + run).trim() === ''
}

/**
 * Recognize consecutive explicitly marked Markdown blockquote lines that are
 * NOT inside a fenced code block.
 * @param text - complete original message text.
 * @returns ordered nonblank quote spans, as UTF-16 offsets into `text` (NOT
 * a normalized copy — CRLF pairs keep both code units). A run is one or more
 * consecutive line-leading `^ {0,3}>` lines; an inline `>` mid-line is
 * ordinary text, and a run whose decoded text is blank is excluded. A run that
 * starts inside a fence is code, not a quote, so it is dropped here.
 */
export function messageQuoteRanges(text: string): readonly MessageQuoteRange[] {
  return quoteRangesOf(text, messageFenceRanges(text))
}

/**
 * The inert spans of a message: quote runs plus fenced code blocks, ordered and
 * disjoint.
 *
 * This is the range list every CONSUMER should use — the send path's masks and
 * the composer's chip gate — so "quoted" and "code" can never disagree about
 * which tokens are prose. `messageQuoteRanges` stays the narrower list for the
 * one question that is about quoting specifically (is this line a blockquote?).
 * @param text - complete original message text.
 */
export function messageInertRegions(text: string): readonly MessageInertRegion[] {
  const fences = messageFenceRanges(text)
  const regions: MessageInertRegion[] = []
  for (const fence of fences) regions.push({ ...fence, kind: 'fence' })
  for (const quote of quoteRangesOf(text, fences)) regions.push({ ...quote, kind: 'quote' })
  // A quote run can never START inside a fence, so the two lists do not overlap;
  // ordering them by start is all the merge needs.
  return regions.sort((a, b) => a.start - b.start)
}

/** Quote runs for `text`, skipping any run that begins inside one of `fences`.
 *  Line-aligned spans make the start offset sufficient: a run's lines are
 *  consecutive `>` lines, and a fence's closing line is never one, so a run that
 *  starts outside a fence never enters one. */
function quoteRangesOf(text: string, fences: readonly MessageQuoteRange[]): readonly MessageQuoteRange[] {
  const ranges: MessageQuoteRange[] = []
  for (const match of text.matchAll(QUOTE_RUN_RE)) {
    const start = match.index
    if (insideInertRegion(fences, start)) continue
    if (quoteTextOf(match[0]).trim() !== '') ranges.push({ start, end: start + match[0].length })
  }
  return ranges
}

/**
 * Whether a UTF-16 offset falls inside one of the ordered, disjoint spans.
 *
 * A token that starts in an inert span can never straddle its boundary: a
 * mention token contains no line break, and a span always covers the whole line
 * it starts on. The start offset is therefore enough to decide.
 * @param ranges - `messageInertRegions` / `messageQuoteRanges` output, in
 * document order.
 * @param index - offset to test.
 */
export function insideInertRegion(ranges: readonly MessageQuoteRange[], index: number): boolean {
  for (const range of ranges) {
    if (index < range.start) return false
    if (index < range.end) return true
  }
  return false
}

/**
 * Blank out inert spans (quotes and fenced code) while keeping every UTF-16
 * offset in place.
 *
 * Built for PRE-CHECKS, not for parsing: `@<prefix>` / `$` presence tests run
 * before any expensive work (a skills filesystem scan, a plugin subprocess),
 * and a message that only QUOTES or only PASTES such a token must not pay for
 * it. Newlines survive so line structure is unchanged; every other code unit
 * inside a span becomes a space, which can never complete a token grammar.
 * @param text - message text as the send path sees it.
 * @returns the same string length, with inert spans replaced by spaces.
 */
export function maskInertRegions(text: string): string {
  const ranges = messageInertRegions(text)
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
