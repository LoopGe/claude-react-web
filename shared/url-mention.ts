// Typed-only URL references: `@url:https://example.com/docs`.
//
// This is the phase-3 payload's token grammar (spec §11). Unlike the session
// token (`@[Label](claude-session:…)`) a URL is human-readable, so the
// serialization IS the token text — no base64, no label indirection. The
// composer keeps it as plain text (there is no chip to edit), and the server
// resolves it at send time. Validation lives here, once, so the client's
// "don't chipify this" rule and the server's resolver agree on what a valid
// reference is.
//
// Browser/node safe: no DOM, no node builtins.

/** Prefix every typed URL reference starts with. */
export const URL_MENTION_PREFIX = '@url:'
/** Same ceiling the server's web policy uses (server/providers/native/tools/web.ts). */
export const URL_MENTION_MAX_LENGTH = 2048
/** Label ceiling: enough to identify a page, not enough to wrap the menu row. */
const LABEL_MAX_CHARS = 80

export interface UrlMention {
  /** Canonical absolute URL (what the resolver fetches). */
  url: string
  /** Display form: host + path, no scheme/credentials/query. */
  label: string
  /** Exact serialization in the draft: `@url:<url>`. */
  text: string
}

/**
 * Parse `@url:<url>` into its facts. Returns null for anything that is not a
 * valid HTTP(S) reference: unknown scheme, credentials, a relative path, or a
 * URL over the length ceiling. Callers treat null as literal text.
 */
export function parseUrlMention(token: string): UrlMention | null {
  if (!token.startsWith(URL_MENTION_PREFIX)) return null
  const raw = token.slice(URL_MENTION_PREFIX.length)
  if (raw === '' || raw.length > URL_MENTION_MAX_LENGTH) return null
  if (/\s/u.test(raw)) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  if (!url.hostname) return null
  if (url.href.length > URL_MENTION_MAX_LENGTH) return null
  return { url: url.href, label: labelOf(url), text: token }
}

/** Host + path, so two pages on the same site stay distinguishable. */
function labelOf(url: URL): string {
  const path = url.pathname === '/' ? '' : url.pathname
  const label = `${url.hostname}${path}`
  return label.length <= LABEL_MAX_CHARS ? label : `${label.slice(0, LABEL_MAX_CHARS - 1)}…`
}

/** True when a whitespace-delimited word is a URL reference at all (valid or
 *  not). The client uses this to keep the typed form out of the file-mention
 *  chip grammar; the server uses it to decide there is nothing to resolve. */
export function isUrlMentionWord(word: string): boolean {
  return word.startsWith(URL_MENTION_PREFIX)
}

/** All valid URL references in a text, in document order (duplicates kept —
 *  the collector dedupes). */
export function findUrlMentions(
  text: string,
): Array<{ index: number; length: number; mention: UrlMention }> {
  const out: Array<{ index: number; length: number; mention: UrlMention }> = []
  // Word boundary: start of text or after whitespace. The token ends at the
  // next whitespace, so a URL never swallows the sentence after it.
  const pattern = /(?<!\S)@url:\S+/gu
  for (const match of text.matchAll(pattern)) {
    const mention = parseUrlMention(match[0])
    if (mention === null) continue
    out.push({ index: match.index, length: match[0].length, mention })
  }
  return out
}

/**
 * Deduped references for resolution, in first-mention order. Dedupe is by
 * canonical URL, so `http://x` and `http://x/` collapse to one fetch.
 */
export function collectUrlReferences(
  text: string,
  options: { limit?: number } = {},
): Array<{ url: string; label: string; index: number }> {
  const limit = options.limit ?? 3
  const seen = new Set<string>()
  const out: Array<{ url: string; label: string; index: number }> = []
  for (const mention of findUrlMentions(text)) {
    const { url, label } = mention.mention
    if (seen.has(url)) continue
    seen.add(url)
    out.push({ url, label, index: mention.index })
    if (out.length >= limit) break
  }
  return out
}
