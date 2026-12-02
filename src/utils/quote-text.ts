/** Pure blockquote text utilities: format a selection as a Markdown quote,
 *  decode one quote marker per line, and locate inert spans in message text.
 *  No DOM — used at quote insertion, chip-excerpt display, and sent-message
 *  rendering (the composer draft itself carries `[Quote #N]` placeholders).
 *
 *  Range recognition and marker decoding live in `shared/quote-run.ts` because
 *  the send path needs the same grammar: the server must treat mentions inside
 *  a quoted passage or a fenced code block as literal prose, and the composer
 *  must not chip a token there. One definition, two readers. */

export { messageInertRegions, messageQuoteRanges, quoteTextOf } from '../../shared/quote-run'
export type { MessageInertRegion } from '../../shared/quote-run'

/**
 * Project selected visible text as an ordinary Markdown blockquote.
 * @param text - selected visible text without quote markers.
 * @returns one `> `-prefixed line per input line; CRLF and lone CR normalize
 * to `\n` first, so an empty line becomes a bare `> ` marker line.
 */
export function formatQuoteText(text: string): string {
  return text.replace(/\r\n?/gu, '\n').split('\n').map((line) => `> ${line}`).join('\n')
}
