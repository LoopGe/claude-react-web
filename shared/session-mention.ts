// Cross-session mention grammar: `@[Label](claude-session:<payload>)`.
//
// Why a token and not a structured request field: the composer string is the
// single source of truth in this app (draft persistence, history recall, undo,
// schedules, copy/paste and replay all carry TEXT). The server parses the token
// out of the text at send time, so nothing else has to be persisted or kept in
// sync. See docs/superpowers/specs/2026-12-02-mention-architecture-design.md.
//
// Payload = base64url(JSON.stringify(sessionId)) — the label is display-only
// (titles drift), the payload is identity. A JSON-string payload means the
// encoder never has to escape the id, and the decoder is a plain JSON.parse.
// Labels are percent-escaped for `%`, `[`, `]` only: spaces and punctuation
// stay readable for the model, and the token still cannot be forged into a
// nested bracket form.
//
// Browser-safe and dependency-free on purpose (the client tokenizer and the
// server resolver share this file).

/** The scheme component of a session reference URI. */
export const SESSION_MENTION_SCHEME = 'claude-session'

/** Global scanner. Sticky/global regexes carry lastIndex — always `matchAll`. */
export const SESSION_MENTION_PATTERN_G = new RegExp(
  `@\\[([^\\]\\r\\n]*)\\]\\(${SESSION_MENTION_SCHEME}:([A-Za-z0-9_-]+)\\)`,
  'g',
)

/** Marker pair the server wraps around injected reference material. A user
 *  message is `<prefix>\n\n<their text>` in ONE text block (one SDK turn). */
export const MENTION_CONTEXT_OPEN = '[mention-context'
export const MENTION_CONTEXT_CLOSE = '[/mention-context]'

export interface SessionMention {
  id: string
  label: string
  /** Exact serialization, as it appears in the draft. */
  text: string
}

const LABEL_ESCAPES: Record<string, string> = {
  '%': '%25',
  '[': '%5B',
  ']': '%5D',
}

const LABEL_UNESCAPES = /%(25|5B|5D)/g

/** Escape the three characters that would otherwise break the token grammar. */
export function escapeSessionLabel(label: string): string {
  return label.replace(/[%[\]]/g, (ch) => LABEL_ESCAPES[ch] ?? ch)
}

/** Inverse of {@link escapeSessionLabel} — only the escapes it emits. */
export function unescapeSessionLabel(label: string): string {
  return label.replace(LABEL_UNESCAPES, (_, code: string) =>
    code === '25' ? '%' : code === '5B' ? '[' : ']',
  )
}

function encodePayload(id: string): string {
  const json = JSON.stringify(id)
  let binary = ''
  for (const byte of new TextEncoder().encode(json)) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodePayload(payload: string): string | null {
  try {
    const padded = payload.replace(/-/g, '+').replace(/_/g, '/')
    const withPadding = padded + '='.repeat((4 - (padded.length % 4)) % 4)
    const binary = atob(withPadding)
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0))
    const json = new TextDecoder().decode(bytes)
    const parsed: unknown = JSON.parse(json)
    return typeof parsed === 'string' && parsed.length > 0 ? parsed : null
  } catch {
    return null
  }
}

/** Serialize one reference as the canonical draft token. */
export function formatSessionMention(ref: { id: string; label: string }): string {
  if (ref.id === '') throw new Error('session mention id is empty')
  return `@[${escapeSessionLabel(ref.label)}](${SESSION_MENTION_SCHEME}:${encodePayload(ref.id)})`
}

/** Parse ONE token. Returns null for anything that is not a well-formed
 *  session reference (a malformed token stays literal prose, never an error). */
export function parseSessionMention(token: string): SessionMention | null {
  const m = new RegExp(
    `^@\\[([^\\]\\r\\n]*)\\]\\(${SESSION_MENTION_SCHEME}:([A-Za-z0-9_-]+)\\)$`,
  ).exec(token)
  if (m === null) return null
  const id = decodePayload(m[2]!)
  if (id === null) return null
  return { id, label: unescapeSessionLabel(m[1]!), text: token }
}

/** Every session token in `text`, in document order, with its exact span. */
export function findSessionMentions(
  text: string,
): Array<SessionMention & { index: number; length: number }> {
  const out: Array<SessionMention & { index: number; length: number }> = []
  for (const match of text.matchAll(SESSION_MENTION_PATTERN_G)) {
    const id = decodePayload(match[2]!)
    if (id === null) continue
    out.push({
      id,
      label: unescapeSessionLabel(match[1]!),
      text: match[0],
      index: match.index ?? 0,
      length: match[0].length,
    })
  }
  return out
}

/** Deduplicated references in first-mention order, capped at `limit`.
 *  `excludeId` drops a self-reference (a session citing itself is a no-op).
 *  `index` lets the send route order sessions and URLs together when it
 *  enforces ONE per-message reference cap (spec §6). */
export function collectSessionReferences(
  text: string,
  options: { limit?: number; excludeId?: string } = {},
): Array<{ id: string; label: string; index: number }> {
  const limit = options.limit ?? 3
  const seen = new Set<string>()
  const out: Array<{ id: string; label: string; index: number }> = []
  for (const mention of findSessionMentions(text)) {
    if (mention.id === options.excludeId) continue
    if (seen.has(mention.id)) continue
    seen.add(mention.id)
    out.push({ id: mention.id, label: mention.label, index: mention.index })
    if (out.length >= limit) break
  }
  return out
}

/** True when the text already starts with an injected context block. */
export function hasMentionContext(text: string): boolean {
  return text.startsWith(MENTION_CONTEXT_OPEN)
}

/**
 * Split `<prefix>\n\n<body>` into its parts. Anything that does not start with
 * the marker is returned as body with no context — a message the user typed
 * themselves is never re-interpreted.
 */
export function splitMentionContext(text: string): { context: string | null; body: string } {
  if (!hasMentionContext(text)) return { context: null, body: text }
  const close = text.indexOf(MENTION_CONTEXT_CLOSE)
  if (close < 0) return { context: null, body: text }
  const end = close + MENTION_CONTEXT_CLOSE.length
  let body = text.slice(end)
  // The composer prefixes exactly one blank line; strip it, not arbitrary
  // whitespace, so a body that starts with indentation keeps it.
  if (body.startsWith('\r\n')) body = body.slice(2)
  else if (body.startsWith('\n')) body = body.slice(1)
  if (body.startsWith('\r\n')) body = body.slice(2)
  else if (body.startsWith('\n')) body = body.slice(1)
  return { context: text.slice(0, end), body }
}
