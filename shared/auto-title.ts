/** Shape contract for LLM-generated session titles.
 *
 *  A title is one short line of prose. Auto-generation asks a model to title a
 *  session from the first user message, and a strong-instruction-following
 *  agentic model can ANSWER that message instead of naming it: a native
 *  session whose first request read 「…你调用我试下」 got back a freshly-authored
 *  AskUserQuestion tool-call JSON as its "title", which persisted verbatim and
 *  showed up in the sidebar. Both enforcement points (the native provider's
 *  durable session/title append and the manager's SessionMeta write) share
 *  this one predicate, so the log and the metadata can never disagree about
 *  what counts as a title.
 *
 *  The native title call adds one layer in front: it requires the answer in a
 *  `<title>…</title>` envelope (`extractEnvelopedTitle`), because a prose
 *  refusal of the request can pass every shape rule above. */

/** Upper bound for an accepted auto-generated title, in characters. Ordinary
 *  generated titles run ~10–60 chars even in CJK (where each char carries a
 *  whole word); the bound only catches runaway output, so it errs generous —
 *  anything past it is far outside "a concise title" either way. */
export const AUTO_TITLE_MAX_CHARS = 120

/** The native title call's output contract: THE WHOLE response is one
 *  `<title>…</title>` line. A well-formed REFUSAL or answer is
 *  indistinguishable from a title by the prose shape rules alone (observed:
 *  a session titled itself 「我无法直接访问你提供的链接…」 — the model answered
 *  the first message instead of naming it). The envelope makes "the model
 *  followed the title protocol" machine-checkable: no envelope means no
 *  title.
 *
 *  Anchored to the whole response on purpose: the prompt itself contains
 *  `<title>` examples, so scanning for the first tag anywhere would accept a
 *  model that refuses while quoting one of them — or a page excerpt
 *  containing `<title>HTML title</title>`. Anything outside the envelope is
 *  a non-title response. */
const TITLE_ENVELOPE = /^<title>([\s\S]*?)<\/title>$/

/** Images forwarded to one title call. One image is enough to name the topic;
 *  a message may legally carry up to 20, and sending all of them would bill
 *  vision tokens for no naming gain. */
export const AUTO_TITLE_MAX_IMAGES = 1

/** Normalize a generated-title response into a storable title, or '' when the
 *  response is not title-shaped (empty, multi-line, overlong, or a JSON
 *  document — the observed failure mode). '' means "leave the session
 *  untitled", matching the pre-existing empty-response handling. */
export function sanitizeGeneratedTitle(raw: unknown): string {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  // A title renders on one line; a model that emitted prose AND a body did
  // not produce a title. (Inner \n or \r — trailing ones are already trimmed.)
  if (/[\n\r]/.test(text)) return ''
  if (text.length > AUTO_TITLE_MAX_CHARS) return ''
  // JSON-parseable bracket-delimited payloads are structured output, not a
  // title — but only when they PARSE: a real title may open with a bracket
  // (「[WIP] checkout flow」), and prose that merely starts with one stays.
  if (text[0] === '{' || text[0] === '[') {
    try {
      JSON.parse(text)
      return ''
    } catch {
      // not valid JSON — fall through, keep the text
    }
  }
  return text
}

/** Extract and shape-check the title from the native title call's envelope.
 *  The response must BE the envelope (surrounding whitespace aside) — any
 *  preamble, explanation, or answer makes it a non-title response. The
 *  CONTENTS must still pass the shared shape predicate: a multi-line,
 *  overlong, or JSON body is not a title. No envelope → '' (session stays
 *  untitled), which is the containment the prose predicate cannot provide. */
export function extractEnvelopedTitle(raw: string): string {
  const match = TITLE_ENVELOPE.exec(raw.trim())
  if (!match) return ''
  // Two envelopes would let the anchored match swallow `One</title><title>Two`
  // as the body — ambiguous output, not a title.
  if (/<\/?title>/i.test(match[1])) return ''
  return sanitizeGeneratedTitle(match[1])
}
